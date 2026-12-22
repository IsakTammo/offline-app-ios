/**
 * WebSocket connection manager for Offline (React Native).
 *
 * React Native provides a built-in WebSocket with the same browser API.
 * This module ports the connectWebSocket logic from app-init.js with all
 * anti-traffic-analysis features intact:
 *   - keepalive ping/pong ({type:'ping',t} -> {type:'pong',t})
 *   - foreground/background presence ({type:'fg'|'bg'})
 *   - periodic session-id rotation (new socket, breaks long-lived linkage)
 *   - cover traffic: dummy sealed messages to random contacts
 *   - randomised send delay (timing de-correlation)
 *   - reconnect with capped backoff
 *
 * Wire protocol (verified against server/main.go handleWebSocket):
 *   connect: wss://offlineapp.org/ws?user_id=<id>&session=<sid>
 *   server:  { type:'challenge', nonce }   client: { type:'auth', sig }
 *            (sig = identity-key signature over offline-ws-v1|<id>|<nonce>;
 *            nothing is delivered or accepted before { type:'auth_ok' })
 *   send:    { to_id, ciphertext }   ciphertext is always a SEALED2 envelope
 *   recv:    { id, to_id, ciphertext, timestamp }  (who sent it is inside the envelope)
 *
 * NOTE: constants + constructor fields are recovered verbatim; the method
 * bodies below were truncated in the recovered transcript and are
 * reconstructed to match the server protocol and the consumer interface
 * (connect/disconnect/send/sendPresence/isConnected/readyState + onMessage/
 * onConnectionChange/getContacts/getMyKeys).
 */
import { generateSessionId, signWithIdentity, crypto } from './crypto';

// ============ CONSTANTS ============

const WS_BASE = 'wss://offlineapp.org/ws';

const PING_INTERVAL_MS = 10000;
const PONG_TIMEOUT_MS = 6000;
// After a resume, how long a probe ping may take before we drop the socket.
const RESUME_PROBE_MS = 3000;
// Suspended longer than this → don't trust the old socket at all.
const RESUME_REOPEN_AFTER_MS = 2500;
const SESSION_ROTATE_MS = 10 * 60 * 1000; // 10 minutes

const DUMMY_INTERVAL_MS = 30000;
const DUMMY_JITTER_MS = 10000;

const SEND_DELAY_MIN_MS = 30;
const SEND_DELAY_MAX_MS = 200;

const MAX_RECONNECT_DELAY_MS = 8000;

// While the app is visible we re-assert {type:'fg'} every few seconds: the relay
// forgets foreground presence after 12 s (server foregroundTTL) and would then
// send a VoIP push for an incoming call, popping CallKit over the in-app ring.
const FG_HEARTBEAT_MS = 5000;
// Presence beacon: while visible, send one cover-traffic packet to every
// contact every few minutes. To the relay it is ordinary cover traffic; to the
// contact it proves we were here recently ("online" = seen in the last 10 min).
const BEACON_INTERVAL_MS = 4 * 60 * 1000;
const BEACON_MAX_CONTACTS = 40;

function rand(min, max) { return min + Math.floor(Math.random() * (max - min + 1)); }

// ============ WebSocketService ============

class WebSocketService {
  constructor() {
    this._ws = null;
    this._connected = false;
    this._myId = null;
    this._sessionId = null;
    this._reconnectAttempts = 0;
    this._reconnectTimer = null;
    this._pingInterval = null;
    this._pingStart = 0;
    this._gotPong = false;
    this._lastPingMs = 0;
    this._sessionRotateTimer = null;
    this._dummyTimer = null;
    this._lastPresence = null;
    this._msgQueue = [];
    this._disconnecting = false;
    this._bgAt = 0;
    this.stats = { opens: 0, closes: 0, inPackets: 0, outPackets: 0, lastIn: 0, lastOut: 0, lastOpen: 0 };

    // Callbacks -- set by consumer
    this.onMessage = null; // (msg: object) => void
    this.onConnectionChange = null; // (connected: boolean, pingMs: number) => void
    this.onActivity = null; // (fromId: string) => void — any live packet from a contact
    this._fgTimer = null;
    this._beaconTimer = null;

    // For cover traffic -- set by consumer before connect()
    this.getContacts = null; // () => { [id]: { publicKey, ... } }
    this.getMyKeys = null; // () => { privateKey, ... }
  }

  // ---- public getters ----
  get isConnected() { return this._connected; }
  get readyState() { return this._ws ? this._ws.readyState : 3 /* CLOSED */; }

  // ---- lifecycle ----
  connect(myId) {
    if (myId) this._myId = myId;
    if (!this._myId) return;
    this._disconnecting = false;
    this._openSocket();
  }

  _openSocket() {
    this._cleanupSocket();
    if (this._connected) {
      // Sends from now until the new socket opens go to the queue.
      this._connected = false;
      this._notifyConnection();
    }
    this._sessionId = 'js-' + generateSessionId();
    this._openStartedAt = Date.now();
    const url = `${WS_BASE}?user_id=${encodeURIComponent(this._myId)}&session=${encodeURIComponent(this._sessionId)}`;
    let ws;
    try {
      ws = new WebSocket(url);
    } catch (e) {
      this._scheduleReconnect();
      return;
    }
    this._ws = ws;

    ws.onopen = () => {
      // Wait for the server's challenge: we are "connected" only once the
      // server knows the socket really belongs to this id.
      if (this._ws !== ws) return;
      this._authTimer = setTimeout(() => { if (this._ws === ws && !this._connected) this._openSocket(); }, 8000);
    };

    const onAuthed = () => {
      if (this._ws !== ws) return;
      if (this._authTimer) { clearTimeout(this._authTimer); this._authTimer = null; }
      this._connected = true;
      this.stats.opens += 1;
      this.stats.lastOpen = Date.now();
      this._reconnectAttempts = 0;
      this._flushQueue();
      this._startPing();
      this._startSessionRotation();
      this._startCoverTraffic();
      // re-assert last known presence
      if (this._lastPresence !== null) this.sendPresence(this._lastPresence);
      this._notifyConnection();
      if (this._lastPresence !== false) setTimeout(() => this._sendBeacon(), 1500);
    };

    ws.onmessage = (ev) => {
      let msg;
      try { msg = typeof ev.data === 'string' ? JSON.parse(ev.data) : ev.data; } catch (e) { return; }
      if (!msg || typeof msg !== 'object') return;
      this.stats.lastIn = Date.now();
      if (msg.type === 'challenge' && typeof msg.nonce === 'string') {
        try {
          const keys = this.getMyKeys ? this.getMyKeys() : null;
          if (!keys || !keys.privateKey) { ws.close(); return; }
          const sig = signWithIdentity('offline-ws-v1|' + this._myId + '|' + msg.nonce, keys.privateKey);
          ws.send(JSON.stringify({ type: 'auth', sig }));
        } catch (e) { try { ws.close(); } catch (_) {} }
        return;
      }
      if (msg.type === 'auth_ok') { onAuthed(); return; }
      if (!this._connected) return;
      if (msg.type === 'pong') {
        this._gotPong = true;
        this._lastPingMs = Date.now() - this._pingStart;
        this._notifyConnection();
        return;
      }
      // (Activity / "online" is recorded after the envelope is opened and
      // the sender proven — see useAppBoot — never from the server's word.)
      this.stats.inPackets += 1;
      if (this.onMessage) {
        try { this.onMessage(msg); } catch (e) { /* consumer error */ }
      }
    };

    ws.onerror = () => { /* onclose handles recovery */ };

    ws.onclose = () => {
      if (this._ws !== ws) return;
      if (this._authTimer) { clearTimeout(this._authTimer); this._authTimer = null; }
      this.stats.closes += 1;
      this._connected = false;
      this._notifyConnection();
      this._stopTimers();
      if (!this._disconnecting) this._scheduleReconnect();
    };
  }

  /**
   * The app is visible again. iOS may have frozen us long enough for the
   * relay (or the OS) to kill the socket while it still reads as OPEN here —
   * everything sent into it would vanish. Reopen at once after a real
   * suspension; after a short blip, probe with a ping and reopen if it fails.
   */
  resume(force = false) {
    if (!this._myId || this._disconnecting) return;
    if (force) {
      // Woken in the background for a call: reopen unless a socket opened
      // in the last couple of seconds (it is fresh, keep it).
      if (this._connected && Date.now() - (this.stats.lastOpen || 0) < 3000) return;
      // Already connecting — unless that attempt began before the phone slept:
      // a socket stuck in "connecting" can hang for many seconds (slow
      // lock-screen answers), so start a fresh one.
      if (this._ws && this._ws.readyState === 0 && Date.now() - (this._openStartedAt || 0) < 1500) return;
      if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
      this._reconnectAttempts = 0;
      this._openSocket();
      return;
    }
    const away = this._bgAt ? Date.now() - this._bgAt : 0;
    this._bgAt = 0;
    if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
    this._reconnectAttempts = 0;
    if (!this._connected || !this._ws || this._ws.readyState !== 1 || away > RESUME_REOPEN_AFTER_MS) {
      this._openSocket();
      return;
    }
    this._probe(RESUME_PROBE_MS);
  }

  _probe(timeoutMs) {
    const sock = this._ws;
    if (!sock || sock.readyState !== 1) return;
    this._gotPong = false;
    this._pingStart = Date.now();
    try { sock.send(JSON.stringify({ type: 'ping', t: this._pingStart })); } catch (e) {}
    setTimeout(() => {
      if (this._ws === sock && !this._gotPong && !this._disconnecting) this._openSocket();
    }, timeoutMs);
  }

  disconnect() {
    this._disconnecting = true;
    this._stopTimers();
    if (this._fgTimer) { clearInterval(this._fgTimer); this._fgTimer = null; }
    if (this._beaconTimer) { clearInterval(this._beaconTimer); this._beaconTimer = null; }
    if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
    this._cleanupSocket();
    this._msgQueue = [];
    this._connected = false;
    this._notifyConnection();
  }

  _cleanupSocket() {
    if (this._ws) {
      try { this._ws.onopen = this._ws.onmessage = this._ws.onerror = this._ws.onclose = null; } catch (e) {}
      try { this._ws.close(); } catch (e) {}
      this._ws = null;
    }
  }

  // ---- sending ----
  send(obj, now = false) {
    const payload = typeof obj === 'string' ? obj : JSON.stringify(obj);
    if (!this._connected || !this._ws || this._ws.readyState !== 1 /* OPEN */) {
      this._msgQueue.push(payload);
      return;
    }
    if (now) {
      try {
        this._ws.send(payload);
        this.stats.outPackets += 1;
        this.stats.lastOut = Date.now();
      } catch (e) { this._msgQueue.push(payload); }
      return;
    }
    // Randomised delay to de-correlate send timing (traffic analysis).
    const delay = rand(SEND_DELAY_MIN_MS, SEND_DELAY_MAX_MS);
    setTimeout(() => {
      try {
        if (this._ws && this._ws.readyState === 1) {
          this._ws.send(payload);
          this.stats.outPackets += 1;
          this.stats.lastOut = Date.now();
        } else this._msgQueue.push(payload);
      } catch (e) {
        this._msgQueue.push(payload);
      }
    }, delay);
  }

  /**
   * Tell the relay a packet has been handled, so it can drop its copy. Until
   * then the relay keeps it and sends it again on the next connection (a
   * socket that only looks alive can no longer swallow messages).
   */
  ack(id) {
    if (typeof id !== 'string' || !id || !this._connected || !this._ws || this._ws.readyState !== 1) return;
    try { this._ws.send(JSON.stringify({ type: 'ack', id })); } catch (e) {}
  }

  _flushQueue() {
    if (!this._msgQueue.length) return;
    const q = this._msgQueue.splice(0, this._msgQueue.length);
    for (const p of q) {
      try { this._ws.send(p); } catch (e) { this._msgQueue.push(p); }
    }
  }

  sendPresence(foreground) {
    const wasFg = this._lastPresence;
    this._lastPresence = !!foreground;
    if (!foreground && !this._bgAt) this._bgAt = Date.now();
    this._sendPresenceNow();
    if (foreground) {
      if (!this._fgTimer) this._fgTimer = setInterval(() => this._sendPresenceNow(), FG_HEARTBEAT_MS);
      if (!this._beaconTimer) this._beaconTimer = setInterval(() => this._sendBeacon(), BEACON_INTERVAL_MS);
      if (wasFg !== true) setTimeout(() => this._sendBeacon(), 800);
    } else {
      if (this._fgTimer) { clearInterval(this._fgTimer); this._fgTimer = null; }
      if (this._beaconTimer) { clearInterval(this._beaconTimer); this._beaconTimer = null; }
    }
  }

  _sendPresenceNow() {
    if (this._lastPresence === null) return;
    if (this._ws && this._ws.readyState === 1) {
      try { this._ws.send(JSON.stringify({ type: this._lastPresence ? 'fg' : 'bg' })); } catch (e) {}
    }
  }

  // Cover/beacon packets leave the same way real messages do (useAppBoot
  // sets coverSend to the sealed, anonymous path), so they look identical.
  async _coverOut(to) {
    if (this.coverSend) await this.coverSend(to);
  }

  async _sendBeacon() {
    try {
      if (!this._connected || !this.getContacts || this._lastPresence === false) return;
      const contacts = this.getContacts() || {};
      const ids = Object.keys(contacts)
        .filter((id) => !id.startsWith('g_') && contacts[id] && contacts[id].publicKey && !contacts[id].blocked)
        .slice(0, BEACON_MAX_CONTACTS);
      for (const to of ids) {
        await this._coverOut(to);
        await new Promise((r) => setTimeout(r, 0)); // let the screen breathe
      }
    } catch (e) { /* best-effort */ }
  }

  // ---- keepalive ----
  _startPing() {
    this._stopPing();
    this._pingInterval = setInterval(() => {
      const sock = this._ws;
      if (!sock || sock.readyState !== 1) return;
      this._gotPong = false;
      this._pingStart = Date.now();
      try { sock.send(JSON.stringify({ type: 'ping', t: this._pingStart })); } catch (e) {}
      setTimeout(() => {
        if (this._ws === sock && !this._gotPong && sock.readyState === 1 && !this._disconnecting) {
          // Dead link — open a fresh socket now. (close() on a dead TCP link
          // can take a long time to fire onclose.)
          this._openSocket();
        }
      }, PONG_TIMEOUT_MS);
    }, PING_INTERVAL_MS);
  }
  _stopPing() { if (this._pingInterval) { clearInterval(this._pingInterval); this._pingInterval = null; } }

  // ---- session rotation ----
  _startSessionRotation() {
    this._stopSessionRotation();
    this._sessionRotateTimer = setTimeout(() => {
      if (this._disconnecting) return;
      // Reopen under a fresh session id (server replaces same-session socket).
      this._openSocket();
    }, SESSION_ROTATE_MS);
  }
  _stopSessionRotation() { if (this._sessionRotateTimer) { clearTimeout(this._sessionRotateTimer); this._sessionRotateTimer = null; } }

  // ---- cover traffic ----
  _startCoverTraffic() {
    this._stopCoverTraffic();
    const schedule = () => {
      const delay = DUMMY_INTERVAL_MS + rand(0, DUMMY_JITTER_MS);
      this._dummyTimer = setTimeout(() => {
        this._sendDummy();
        schedule();
      }, delay);
    };
    schedule();
  }
  _stopCoverTraffic() { if (this._dummyTimer) { clearTimeout(this._dummyTimer); this._dummyTimer = null; } }

  async _sendDummy() {
    try {
      if (!this._connected || !this.getContacts) return;
      const contacts = this.getContacts() || {};
      const ids = Object.keys(contacts).filter((id) => contacts[id] && contacts[id].publicKey);
      if (ids.length === 0) return;
      const to = ids[rand(0, ids.length - 1)];
      // ephemeral: never queued for an offline contact (and never pushed).
      await this._coverOut(to);
    } catch (e) { /* cover traffic is best-effort */ }
  }

  // ---- reconnect ----
  _scheduleReconnect() {
    if (this._disconnecting || this._reconnectTimer) return;
    this._reconnectAttempts += 1;
    const base = Math.min(1000 * Math.pow(2, this._reconnectAttempts), MAX_RECONNECT_DELAY_MS);
    const delay = rand(Math.floor(base / 2), base); // jittered backoff
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (!this._disconnecting) this._openSocket();
    }, delay);
  }

  _stopTimers() {
    this._stopPing();
    this._stopSessionRotation();
    this._stopCoverTraffic();
  }

  _notifyConnection() {
    if (this.onConnectionChange) {
      try { this.onConnectionChange(this._connected, this._lastPingMs); } catch (e) {}
    }
  }
}

const ws = new WebSocketService();
export default ws;
export { WebSocketService };
