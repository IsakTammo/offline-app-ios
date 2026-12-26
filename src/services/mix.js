/**
 * Everything the app sends goes through here: one connection to our gate
 * (gates.js), which passes it on to the relay.
 *
 *   The gate sees our IP address, when we have the app open, and packets of
 *   two sizes. It can't open them: they are locked to the relay's key. The
 *   people we write to keep to other gates.
 *   The relay sees what is asked for. Not by whom, and it is not told when we
 *   have the app open. Hardly anything has an id on it: see pairLine.js.
 *
 * Nothing waits here and nothing is sent for show. What goes up is a cell for
 * each request, of 8 KB when something goes along, else of 1 KB, or several.
 * Each gets an answer: of 7 KB when it was there to fetch something, found or
 * not, else a short one. What comes down by itself is the board (board.js): the
 * same for everyone.
 *
 * What has our own id on it goes another way, to our SIDE GATE (gates.js): once a
 * day a few cells, and when something from an older app lies at the relay with
 * our id on it we sign in there to fetch it, in frames of the same size
 * (websocket.js), and out again. That connection is there only for so long.
 */
import { NativeModules } from 'react-native';
import { b64, unb64 } from '../utils/helpers';
import { ls } from './storage';
import { call } from './vault';
import { at } from './servers';
import { home, side as sideGate, silent, standIn } from './gates';
import { heard, learn } from './gateList';

const CELL = 1, FRAME = 2, HERE = 4, MARKS = 5, ASK = 6, LIST = 8; // kind of packet
const HEAD = 6, FRAME_LEN = 8192, HERE_LEN = 1024;
export const MIXED = 0, NOW = 1, REGISTER = 2; // class of cell
const NO_RELAY = 1, SLOW = 2, NEW_KEYS = 3; // what the gate answers

const AT_ONCE = 24, AT_ONCE_LATE = 16;    // cells on their way at the same time, and of what is not in a hurry
const SILENT_MS = 6000;                   // no answer to anything for this long: a dead connection
const SILENT_CALL_MS = 2200;              // the same, for a call
const SLOW_MS = 26000;                    // the same, for what the relay answers when there is something
const PING_MS = 25000, PONG_MS = 5000;    // when nothing else goes by
const BIG_FROM = 100 * 1024;              // longer requests go in one big piece instead
const CONNECT_MS = 8000;
const OTHER_MS = 2500;                    // not a word from our gate: its stand-in at the same time
const SIGN_IN_MS = 6000;                  // signing in takes less than a second
const TRIES = 3;                          // our gate does not answer: its stand-in, for now
const NONE = 5;                           // so often: we ask whether there are others
const HOME_AGAIN_MS = 3 * 60 * 1000;      // and is it back?

const fail = (message, code) => Object.assign(new Error(message), { code });
const nowS = () => Math.floor(Date.now() / 1000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ============ THE RELAY'S KEYS ============

// What we speak. The relay signs what it speaks (level) and what it still takes
// (min). It goes up when something that protects people is added.
const LEVEL = 5;
let onTooOld = null;
export function onAppTooOld(fn) { onTooOld = fn; if (tooOld) fn(); }
let tooOld = false;

let clock = 0; // seconds our clock is behind the relay's
let keys = null; // { id, x25519, mlkem768, ticket, from, until }
let asking = null;

function checkKeys(list) {
  if (!list || typeof list.body !== 'string') return null;
  if (!call('ed.verify', { pub: at.relayKey, msg: 'offline-relay-keys-v1\n' + list.body, sig: list.sig }).ok) return null;
  const k = JSON.parse(list.body);
  if (!(k.id && k.x25519 && k.mlkem768 && k.until)) return null;
  // Once we have seen a relay with all of today's protection, one with less
  // is refused: it could only be there to take some of it away.
  const level = Number(k.level) || 0;
  const seen = Number(ls('relayLevel')) || 0;
  if (level < Math.max(LEVEL, seen)) return null;
  if (level > seen) ls('relayLevel', level);
  if ((Number(k.min) || 0) > LEVEL) {
    tooOld = true;
    if (onTooOld) onTooOld();
    return null;
  }
  heard(Number(k.list) || 0);
  return k;
}

/** The relay's keys of this week, signed by it. The gate only passes them on. */
export async function relayKeys(renew = false) {
  if (!keys) {
    try { keys = checkKeys(ls('mixKeys')); } catch (e) { keys = null; }
  }
  if (keys && !renew && nowS() + clock < keys.until) return keys;
  if (!asking) {
    asking = (async () => {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), CONNECT_MS);
      try {
        const list = await (await fetch(mix.gate().http + '/keys', { signal: ctrl.signal, headers: { 'Cache-Control': 'no-store' } })).json();
        const k = checkKeys(list);
        if (!k) throw fail('the relay did not sign these keys', 'keys');
        if (keys && k.from < keys.from) throw fail('old keys', 'keys');
        keys = k;
        ls('mixKeys', list);
      } finally { clearTimeout(t); }
      return keys;
    })().finally(() => { asking = null; });
  }
  // Last week's still work for two days.
  if (keys && !renew && nowS() + clock < keys.until + 86400) { asking.catch(() => {}); return keys; }
  return asking;
}

export const relayTime = () => nowS() + clock;

// ============ THE CONNECTION ============

function hereFrame(what) {
  const s = new TextEncoder().encode(JSON.stringify(what));
  const b = new Uint8Array(HEAD + Math.max(HERE_LEN, s.length + 1));
  b[0] = HERE;
  b.set(s, HEAD);
  return b;
}

class Mix {
  /** side: only for what has our id on it, and closed when there is nothing more. */
  constructor(side = false) {
    this.side = side;
    this.us = null;      // of the side gate: what it is told about us (wake.js)
    this.on = null;      // see start
    this.ws = null;
    this.up = false;
    this.active = false; // the app is on the screen
    this.paused = false; // open, but not in front: the app switcher, Control Centre
    this.session = null; // { hello(challenge) -> auth message, onText, onUp, onRefused }
    this.tun = null;     // { no, state: 'hello' | 'auth' | 'up' }
    this.away = null;    // the gate that stands in for ours, while ours does not answer
    this.second = null;  // { ws, gate }: which we try at the same time
    this.jobs = [];
    this.waits = new Map(); // number of a packet -> what to do with the answer
    this.no = Math.floor(Math.random() * 1e9);
    this.tries = 0;
    this.lastIn = 0;
    this.stats = { real: 0, frames: 0, opens: 0, closes: 0, up: 0, down: 0 }; // up, down: bytes
  }

  /**
   * From now on we want to be connected.
   * on: { up(), down(), here(): what to tell the gate about us, marks(what,
   * bytes): the board, ask(call): is what came for us on the screen? }
   */
  start(on) {
    this.on = on;
    if (this.up) this.greet(); else this.open();
  }
  greet() {
    this.here(this.on.here(true));
    this.on.up();
  }
  stop() { this.on = null; this.session = null; this.shut(); }
  wanted() { return !!this.on || !!this.session || this.untold || this.jobs.length > 0 || this.waits.size > 0; }
  mine() { return this.side ? sideGate() : home(); }
  /** The gate we are at, or will be. */
  gate() { return this.away || this.mine(); }
  /** What our side gate knows about us is not true any more. */
  tell() {
    if (this.up && !this.away) { this.here(this.us()); return; }
    this.untold = true;
    if (!this.ws && !this.retryTimer) this.open();
  }

  // ---- open and close ----

  async open() {
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.opening) return;
    this.opening = true;
    this.openedAt = Date.now();
    const mine = this.openNo = (this.openNo || 0) + 1;
    this.choose();
    try {
      await relayKeys(this.newKeys);
      this.newKeys = false;
    } catch (e) {
      if (mine !== this.openNo) return;
      this.opening = false;
      this.again();
      return;
    }
    if (mine !== this.openNo) return;
    this.opening = false;
    this.drop();
    if (!this.wanted()) return;
    try { this.ws = this.dial(this.gate()); } catch (e) { this.again(); return; }
    // Not a word: that machine is off, or we have no network, or a bad one.
    this.slowTimer = setTimeout(() => {
      const gate = this.away ? null : standIn(this.side);
      try { if (gate) this.second = { ws: this.dial(gate), gate }; } catch (e) {}
      this.slowTimer = setTimeout(() => { this.tries = Math.max(this.tries, TRIES - 1); this.lost(); }, CONNECT_MS - OTHER_MS);
    }, OTHER_MS);
  }
  dial(gate) {
    const ws = new WebSocket(gate.link);
    ws.binaryType = 'arraybuffer';
    // The second one stays if it is up first, or if the first one gives up.
    const isSecond = () => !!this.second && this.second.ws === ws;
    const gone = (ev) => {
      if (isSecond()) this.second = null;
      else if (this.ws === ws && this.second) this.takeSecond();
      else if (this.ws === ws) this.lost(ev);
    };
    ws.onopen = () => { if (isSecond()) this.takeSecond(); if (this.ws === ws) this.take(); };
    ws.onmessage = (ev) => { if (this.ws === ws) this.got(ev.data); };
    ws.onclose = gone;
    ws.onerror = () => { if (!this.up || isSecond()) gone(); }; // it could not even begin
    return ws;
  }
  takeSecond() {
    this.hangUp(this.ws);
    this.ws = this.second.ws;
    this.away = this.second.gate;
    this.awayAt = Date.now();
    this.second = null;
  }
  hangUp(ws) {
    ws.onopen = ws.onmessage = ws.onclose = null;
    ws.onerror = () => {};
    try { ws.close(); } catch (e) {}
  }

  /**
   * Ours, unless it does not answer: then the one that stands in for it, never
   * any other (gates.js). There we are nobody: it is not told how to wake us.
   * What is sent to us we see there all the same.
   */
  choose() {
    if (this.tries >= NONE) { silent(this.side, true); learn(); } // are these gates still there?
    if (this.tries < TRIES || at.gates.length < 2) { if (!this.tries) this.away = null; return; }
    // Every other time ours again: more likely it was the network.
    this.away = this.tries % 2 ? standIn(this.side) : null;
    this.awayAt = Date.now();
  }

  take() {
    clearTimeout(this.slowTimer);
    if (this.second) { this.hangUp(this.second.ws); this.second = null; }
    this.up = true;
    this.tries = 0;
    silent(this.side, false);
    this.lastIn = Date.now();
    this.pinged = 0;
    this.stats.opens += 1;
    if (this.session) this.openTunnel();
    clearInterval(this.watch);
    this.watch = setInterval(() => this.look(), 1000);
    if (this.on) this.greet();
    if (this.us && !this.away) { this.here(this.us()); this.untold = false; }
    this.run();
  }

  lost(ev) {
    if (ev && ev.code === 4003) this.newKeys = true;
    this.drop();
    if (this.wanted()) this.again(ev && ev.code === 4003);
  }

  /** Forget this connection. What had no answer yet goes again over the next one. */
  drop() {
    clearTimeout(this.slowTimer);
    clearInterval(this.watch);
    if (this.ws) { this.stats.closes += 1; this.hangUp(this.ws); }
    if (this.second) this.hangUp(this.second.ws);
    this.ws = this.second = null;
    const was = this.up;
    this.up = false;
    this.dropTunnel();
    const jobs = new Set([...this.waits.values()].map((w) => w.job).filter((j) => !j.over));
    this.waits.clear();
    for (const j of jobs) this.redo(j);
    if (was && this.on) this.on.down();
  }

  again(soon = false) {
    if (this.retryTimer) return;
    this.tries += 1;
    const ms = soon ? 100 : Math.min(250 * 2 ** this.tries, 8000);
    this.retryTimer = setTimeout(() => { this.retryTimer = null; if (this.wanted()) this.open(); }, ms * (0.5 + Math.random() / 2));
  }

  shut() {
    this.openNo = (this.openNo || 0) + 1;
    this.opening = false;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.drop();
    if (this.wanted()) this.open();
  }
  /** At once, whatever state the old one is in. */
  reopen() { this.tries = 0; this.shut(); }
  /**
   * We go to another gate. This one has to know, or it thinks that we only lost
   * the connection, and waits for us before it wakes us for those who have not
   * heard yet.
   */
  move() { this.here({ o: 'bg' }); this.reopen(); }
  /** We have another network since then (ms): what is older hangs. */
  moved(since) { if (this.wanted() && (this.openedAt || 0) <= since) this.reopen(); }

  // Once a second: is there still someone at the other end?
  look() {
    const t = Date.now();
    this.expire();
    if (!this.up) return;
    for (const w of this.waits.values()) {
      const most = w.job.slow ? SLOW_MS : w.job.cls === NOW ? SILENT_CALL_MS : SILENT_MS;
      if (t - w.at > most && t - this.lastIn > most) { this.reopen(); return; }
    }
    if (this.pinged && t - this.pinged > PONG_MS) { this.reopen(); return; }
    if (!this.pinged && t - this.lastIn > PING_MS) this.ping();
    if (this.tun && this.tun.state !== 'up' && this.tun.state !== 'refused' && t - this.tun.at > SIGN_IN_MS) { this.reopen(); return; }
    if (this.away && t - this.awayAt > HOME_AGAIN_MS && !this.waits.size) {
      this.awayAt = t;
      fetch(this.mine().http + '/health').then((r) => { if (r.ok && this.away) this.reopen(); }).catch(() => {});
    }
    if (!this.wanted()) this.drop();
  }

  // ---- packets ----

  send(b) { this.stats.up += b.length; this.ws.send(b); }
  /** "Are you there?" */
  ping() {
    if (!this.up || this.pinged) return;
    this.pinged = Date.now();
    try { this.send(new Uint8Array([7])); } catch (e) {}
  }

  packet(kind, cls, no, body) {
    const inside = new Uint8Array(unb64(body)), b = new Uint8Array(HEAD + inside.length);
    b[0] = kind;
    b[1] = cls;
    b[2] = no >>> 24; b[3] = no >>> 16; b[4] = no >>> 8; b[5] = no;
    b.set(inside, HEAD);
    this.send(b);
  }

  /** What only our gate has to know: see mid/here.go in the server's source. */
  here(what) {
    if (!this.up || !what) return;
    try { this.send(hereFrame(what)); } catch (e) {}
  }

  /** A word to a gate that is not ours any more. */
  tellGate(gate, what) {
    return new Promise((done, failed) => {
      const ws = new WebSocket(gate.link);
      ws.binaryType = 'arraybuffer';
      const over = (ok) => { clearTimeout(t); ws.onopen = ws.onclose = ws.onerror = ws.onmessage = null; try { ws.close(); } catch (e) {} if (ok) done(); else failed(new Error('it does not answer')); };
      const t = setTimeout(() => over(false), CONNECT_MS);
      ws.onerror = () => {};
      ws.onclose = () => over(false);
      ws.onopen = () => { ws.send(hereFrame(what)); ws.send(new Uint8Array([7])); };
      ws.onmessage = () => over(true); // it has read both
    });
  }

  got(data) {
    const b = new Uint8Array(data);
    this.lastIn = Date.now();
    this.pinged = 0;
    this.stats.down += b.length;
    if (b[0] === MARKS && b.length > HEAD) { if (this.on) this.on.marks(String.fromCharCode(b[1]), b.subarray(HEAD)); return; }
    if (b[0] === LIST && b.length === HEAD + 4) { heard(((b[6] << 24) | (b[7] << 16) | (b[8] << 8) | b[9]) >>> 0); return; }
    if (b[0] === FRAME && b.length === HEAD + FRAME_LEN) { this.gotFrame(b64(b.subarray(HEAD))); return; }
    const no = ((b[2] << 24) | (b[3] << 16) | (b[4] << 8) | b[5]) >>> 0;
    if (b[0] === ASK) {
      if (this.on) Promise.resolve(this.on.ask(b[1] === 1)).then((ok) => { if (ok !== null) this.here({ saw: no, ok }); }).catch(() => {});
      return;
    }
    if (b[0] !== CELL || b.length < HEAD) return;
    const w = this.waits.get(no);
    if (!w) return;
    this.waits.delete(no);
    this.answered(w, b[1], b[1] === 0 ? b64(b.subarray(HEAD)) : null);
    this.run();
  }

  // ---- the signed-in connection ----

  /** Fetch what lies at the relay with our id on it. */
  signIn(session) {
    if (this.session) return;
    this.session = session;
    if (this.up) this.openTunnel(); else if (!this.ws && !this.retryTimer) this.open();
  }
  /** That was all. The relay need not know how long we have the app open. */
  signOut() {
    this.session = null;
    if (!this.tun) return;
    try { this.send(new Uint8Array([FRAME])); } catch (e) {}
    this.dropTunnel();
  }
  dropTunnel() {
    if (!this.tun) return;
    const { no } = this.tun;
    this.tun = null;
    try { call('tun.close', { no }); } catch (e) {}
  }
  get signedIn() { return !!(this.up && this.tun && this.tun.state === 'up'); }

  openTunnel() {
    if (!keys || this.tun) return;
    try {
      const h = call('tun.hello', { keys });
      this.tun = { no: h.no, state: 'hello', at: Date.now() };
      this.packet(FRAME, 0, 0, h.frame);
      this.stats.frames += 1;
    } catch (e) { this.drop(); this.again(); }
  }

  gotFrame(frame) {
    const t = this.tun;
    if (!t || !this.session) return;
    try {
      if (t.state === 'hello') {
        const c = JSON.parse(call('tun.welcome', { no: t.no, frame }).text);
        t.state = 'auth';
        this.write(this.session.hello(c));
        return;
      }
      for (const s of call('tun.read', { no: t.no, frame }).texts) {
        let msg = null;
        try { msg = JSON.parse(s); } catch (e) { continue; }
        if (t.state === 'auth') {
          if (msg.type === 'auth_failed') { t.state = 'refused'; this.session.onRefused(msg.why); return; }
          if (msg.type !== 'auth_ok') continue;
          t.state = 'up';
          this.session.onUp();
        } else if (msg.type !== 'pong') this.session.onText(msg);
        if (this.tun !== t) return;
      }
    } catch (e) {
      // Not from the relay, or a frame went missing: start over.
      this.reopen();
    }
  }

  /** Something for the relay itself. */
  write(obj) {
    if (!this.up || !this.tun || this.tun.state === 'hello') return false;
    try {
      call('tun.write', { no: this.tun.no, lane: 1, text: JSON.stringify(obj) });
      for (let left = 1; left > 0;) {
        const f = call('tun.frame', { no: this.tun.no, lane: 1 });
        this.packet(FRAME, 0, 0, f.frame);
        this.stats.frames += 1;
        ({ left } = f);
      }
    } catch (e) { this.reopen(); return false; }
    return true;
  }

  // ---- on the screen or not ----

  /** fg: on the screen. in: open, but it can be closed from there. bg: left. */
  whereWeAre() { return !this.active ? 'bg' : this.paused ? 'in' : 'fg'; }
  setActive(on, paused = false) {
    const was = this.whereWeAre();
    this.active = !!on;
    this.paused = this.active && paused;
    if (this.whereWeAre() !== was) this.here({ o: this.whereWeAre() });
    this.run();
  }
  setPaused(on) { if (this.active) this.setActive(true, !!on); }

  // ---- requests ----

  run() {
    if (!this.up) return;
    this.expire();
    let on = 0;
    for (const w of this.waits.values()) if (w.job.cls === MIXED && !w.job.slow) on += 1;
    for (;;) {
      const j = this.nextJob(on);
      if (!j) return;
      if (j.cls === MIXED && !j.slow) on += 1;
      this.sendJob(j);
      if (!this.up) return;
    }
  }

  // Calls and new ids don't wait for others. For the rest: not so many at once
  // that the next message has to wait behind them in the line.
  nextJob(on) {
    let best = null;
    for (const j of this.jobs) {
      if (j.held || (j.cells && !j.cells.length)) continue; // all sent
      if (j.cls === MIXED && on >= (j.prio >= 1 ? AT_ONCE_LATE : AT_ONCE)) continue;
      const first = j.cls === MIXED ? j.prio : -1;
      if (!best || first < best.first) best = { j, first };
    }
    return best && best.j;
  }

  expire() {
    const t = Date.now();
    for (const j of [...this.jobs]) {
      if (t > j.until || (j.wanted && !j.sent && !j.wanted())) this.end(j, fail(t > j.until ? 'no answer' : 'not wanted', 'network'));
    }
  }

  sendJob(j) {
    try {
      if (!j.cells) {
        j.h = [];
        j.pieces = [];
        const r = call('cell.request', { keys, request: j.request, ...(j.data ? { data: b64(j.data) } : {}), time: relayTime() });
        j.h.push(r.no);
        j.cells = r.cells.map((cell, i) => ({ cell, no: r.no, i, piece: 0 }));
      }
    } catch (e) { this.end(j, e); return; }
    const c = j.cells.shift();
    j.sent = true;
    this.stats.real += 1;
    this.no = (this.no + 1) >>> 0;
    this.waits.set(this.no, { at: Date.now(), job: j, c, round: j.round });
    // If this fails the connection closes, and it goes over the next one.
    try { this.packet(CELL, j.cls, this.no, c.cell); } catch (e) {}
  }

  /** From the start, with a new number: the relay takes each only once. */
  redo(j) {
    j.redone = (j.redone || 0) + 1;
    if (j.redone > 5) { this.end(j, fail('the relay does not answer', 'network')); return; }
    this.free(j);
    j.round += 1;
    j.cells = null;
    this.run();
  }

  free(j) { for (const no of j.h || []) { try { call('cell.done', { no }); } catch (e) {} } j.h = []; }

  end(j, error, result) {
    if (j.over) return;
    j.over = true;
    this.jobs = this.jobs.filter((x) => x !== j);
    this.free(j);
    if (error) j.reject(error); else j.resolve(result);
  }

  renew() { if (!this.renewing) this.renewing = relayKeys(true).catch(() => {}).then(() => { this.renewing = null; }); return this.renewing; }

  answered({ job: j, c, round }, status, reply) {
    if (j.over || j.round !== round) return;
    if (status === SLOW) { this.end(j, null, { status: 429, text: '' }); return; }
    if (status === NEW_KEYS) {
      j.held = true;
      this.renew().then(() => { j.held = false; if (!j.over) this.redo(j); });
      return;
    }
    if (status !== 0) { this.end(j, fail(status === NO_RELAY ? 'the relay is away' : 'no connection', 'network')); return; }
    let a;
    try { a = call('cell.answer', { no: c.no, i: c.i, reply, raw: !!j.raw }); } catch (e) { this.end(j, fail('a false answer', 'network')); return; }
    if (c.piece) {
      if (a.status !== 200) { this.end(j, fail('the answer is gone', 'network')); return; }
      j.pieces[c.piece] = a.data || a.text;
    } else {
      if (a.status === 100) return; // a part of a long one
      if (a.status === 425) { clock = Number(a.text) - nowS() || 0; this.redo(j); return; }
      if (a.status === 0) { this.end(j, fail('refused', 'network')); return; }
      j.status = a.status;
      j.pieces = [a.data || a.text];
      j.want = Math.max(1, a.pieces);
      for (let p = 1; p < j.want; p++) {
        const m = call('cell.more', { keys, no: c.no, piece: p, time: relayTime() });
        j.h.push(m.no);
        j.cells.push({ cell: m.cells[0], no: m.no, i: 0, piece: p });
      }
    }
    if (j.pieces.filter((x) => x !== undefined).length < j.want) { j.prio = Math.min(j.prio, 0); return; }
    this.end(j, null, j.raw && j.status === 200 ? { status: 200, data: joinBytes(j.pieces) } : { status: j.status, text: join(j.pieces) });
  }

  /**
   * One request to the relay, that does not say who asks. Resolves
   * { status, text }, or throws with code 'network'.
   *   cls    MIXED, NOW (calls) or REGISTER
   *   prio   0 messages and what someone waits for, 1 receipts, 2 the rest
   *   wait   how long it is worth waiting for, in ms
   *   wanted asked before it leaves: is it still needed?
   *   slow   the relay answers when there is something, up to 20 s later
   *   data   more of the body, as bytes; raw: the answer is bytes ({ data })
   */
  request(method, path, body, { cls = MIXED, prio = 0, wait = 20000, wanted = null, slow = false, data = null, raw = false } = {}) {
    const request = method + ' ' + path + '\n' + (body === undefined || body === null ? '' : typeof body === 'string' ? body : JSON.stringify(body));
    if (request.length > BIG_FROM) return big(method, path, {}, request.slice(request.indexOf('\n') + 1));
    return new Promise((resolve, reject) => {
      this.jobs.push({ request, data, raw, cls, prio, until: Date.now() + wait, wanted, slow, resolve, reject, round: 0, cells: null });
      if (this.up) this.run(); else if (!this.ws && !this.retryTimer) this.open();
      else if (this.retryTimer && (prio === 0 || cls !== MIXED) && Date.now() - (this.hurried || 0) > 1000) {
        // Someone waits: not when it is our turn again, but now.
        this.hurried = Date.now();
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
        this.open();
      }
      this.keepLooking();
    });
  }

  // While there is no connection nobody else counts the time.
  keepLooking() {
    if (this.looking) return;
    this.looking = setInterval(() => {
      this.expire();
      if (!this.jobs.length) { clearInterval(this.looking); this.looking = null; }
    }, 1000);
  }
}

// Pieces are cut in bytes, not in letters. Everything the relay answers is
// plain ASCII, so that is the same thing.
const join = (pieces) => pieces.join('');
function joinBytes(pieces) {
  const all = pieces.map((x) => new Uint8Array(unb64(x)));
  const out = new Uint8Array(all.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const x of all) { out.set(x, o); o += x.length; }
  return out;
}

// ============ BIG THINGS ============

/**
 * Photos, parts of videos and long messages: one request over HTTPS each,
 * locked in the same way, filled up a little (mediaParts.js). Our gate sees that
 * something big goes by. Text in, text out (Swift does files, see
 * MediaStore).
 */
export async function big(method, path, headers, text) {
  const r = await sealed(method, path, headers, (args) => (NativeModules && NativeModules.MediaStore
    ? NativeModules.MediaStore.sendBig({ ...args, text }) : bigInJs(args, new TextEncoder().encode(text))));
  return { status: r.status, text: r.text };
}
/** The same with bytes, as base64, both ways: { status, data }. */
export const bigBytes = (method, path, headers, data = '') => sealed(method, path, headers, (args) => NativeModules.MediaStore.sendBig({ ...args, data, raw: 'yes' }));

/**
 * What a big request needs apart from its data: `send` is given { url, keys,
 * request, time } and resolves { status, text, outer } (outer: the middle
 * server's own answer, not the relay's).
 */
export async function sealed(method, path, headers, send) {
  const go = async (renew) => send({
    url: mix.gate().http + '/big', keys: await relayKeys(renew), time: relayTime(),
    request: [method + ' ' + path, ...Object.keys(headers).map((h) => h + ': ' + headers[h])].join('\n'),
  });
  let r = await go(false);
  if (r.status === 425 && !r.outer) { clock = Number(r.data ? String.fromCharCode(...new Uint8Array(unb64(r.data))) : r.text) - nowS() || 0; r = await go(false); }
  if (r.status === 409 && r.outer) r = await go(true);
  return r;
}

/** Only for tests: what MediaStore.swift does. */
export async function bigInJs({ url, keys: k, request, time }, bytes) {
  const h = call('big.head', { keys: k, request, time });
  const body = bytes && bytes.length ? new Uint8Array(unb64(call('big.body', { no: h.no, data: b64(bytes) }).data)) : undefined;
  let res, back;
  try { res = await fetch(url, { method: 'POST', headers: { 'X-Head': h.head }, body }); back = await res.arrayBuffer(); } catch (e) { throw fail('no answer', 'network'); }
  if (res.status !== 200) return { status: res.status, text: '', outer: true };
  const a = call('big.answer', { no: h.no, data: b64(new Uint8Array(back)) });
  const bytesOut = new Uint8Array(unb64(a.data));
  return { status: a.status, bytes: bytesOut, text: new TextDecoder().decode(bytesOut) };
}

const mix = new Mix();
export default mix;
/** For what has our own id on it. */
export const side = new Mix(true);

// ============ FOR THE REST OF THE APP ============

/** JSON in, JSON out. Throws unless the relay says yes. own: it has our id on it. */
export async function ask(method, path, body, { own = false, ...opts } = {}) {
  const r = await (own ? side : mix).request(method, path, body, opts);
  if (r.status !== 200 && r.status !== 204) throw Object.assign(new Error(path.split('?')[0].replace(/\/[^/]{20,}$/, '') + ' -> ' + r.status), { status: r.status });
  return r.text ? JSON.parse(r.text) : {};
}

export function resetMix() {
  keys = null;
  clock = 0;
}
export { sleep };
