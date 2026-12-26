/**
 * Our connection to the relay, by way of our gate (mix.js).
 *
 * What people write to us we find on the board (board.js) and fetch without
 * saying who we are (pairLine.js, groupLine.js). For that nobody has to know
 * that we are here.
 *
 * Only what comes with our id on it, the first message of someone new or
 * anything from an older app, lies at the relay in our name. A mark on the
 * board, made with a key that only the relay and we have, says when there is
 * something. Then we sign in, fetch it, and sign out again. We do that once a
 * day in any case. Inside the connection to the gate, locked to the relay:
 *
 *   relay:   { type: 'challenge', nonce }
 *   app:     { type: 'auth', user_id, session, sig }   sig = our identity key
 *            over offline-ws-v1|<id>|<nonce>
 *   relay:   { type: 'auth_ok' }, { type: 'inbox', n }: the number of the next
 *            mark, then { id, to_id, ciphertext, ... } and { type: 'all' }
 *   app:     { type: 'ack', id } once a packet is handled
 */
import { hmac } from '@noble/hashes/hmac';
import { sha256 } from '@noble/hashes/sha256';
import { signWithIdentity, generateSessionId } from './crypto';
import { b64, unb64 } from '../utils/helpers';
import { ls } from './storage';
import mix, { side } from './mix';
import { whenMoved } from './mediaParts';
import board from './board';
import pairLine from './pairLine';
import groupLine from './groupLine';
import { hereWe, onTold, tellHome, tellRelay } from './wake';

// Suspended longer than this: don't trust the old connection.
const AWAY_MS = 2500;
const DAY_MS = [20 * 3600 * 1000, 28 * 3600 * 1000]; // signed in at least so often
const OUT_MS = 400, OUT_MOST_MS = 15000;             // after the last one is handled, or if one never is
const MARKS = 3;                                     // marks we look out for
const SHOW_MS = 1500, CAME_MS = 700;                 // see _shows

class RelayConnection {
  constructor() {
    this._connected = false;
    this._myId = null;
    this._openAt = 0;
    this._bgAt = 0;
    this._fg = null;
    this._open = new Set(); // what we have not handled yet
    this._all = false;
    this._marks = [];
    this._stay = false;
    this._cameAt = 0;

    // Set by useAppBoot.
    this.onMessage = null; // (packet) => void
    this.onConnectionChange = null; // (connected) => void
    this.onActivity = null; // (fromId) => void
    this.onRefused = null; // () => void: the relay does not know our id
  }

  get isConnected() { return this._connected; }
  /** For Settings, Connection: counts only. */
  get stats() { return { opens: mix.stats.opens, closes: mix.stats.closes, lastIn: mix.lastIn }; }

  connect(myId) {
    if (myId) this._myId = myId;
    if (!this._myId) return;
    onTold(() => { this._watch(); this._now(); });
    tellRelay(this._myId);
    this._watch();
    this._follow();
    mix.start({
      up: () => { this._openAt = Date.now(); board.connected(); this._set(true); pairLine.connected(); groupLine.connected(); this._now(); },
      down: () => this._set(false),
      here: () => ({ ...hereWe(), o: mix.whereWeAre(), ...board.from() }),
      marks: (what, bytes) => { try { board.show(what, bytes); } catch (e) {} },
      ask: (call) => this._shows(call),
    });
  }

  /**
   * Our gate asks: something came for us, do we show it ourselves? Yes, once it
   * is on the screen. Not if we leave right before that.
   */
  async _shows(call) {
    const asked = Date.now();
    while (mix.whereWeAre() === 'fg') {
      if (call || Date.now() > asked + SHOW_MS) return true;
      // The one before it does not count: this one may not be here yet.
      if (this._cameAt > asked - CAME_MS) { this._cameAt = 0; return true; }
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 50));
    }
    return false;
  }
  /** A message came, and it was shown if we are on the screen. */
  came() { this._cameAt = Date.now(); }

  /** From Wi-Fi to mobile, or the network is back: at once, not when we notice that nobody answers. */
  async _follow() {
    if (this._following) return;
    this._following = true;
    for (let no = -1; ;) {
      let now = null;
      // eslint-disable-next-line no-await-in-loop
      try { now = await whenMoved(no); } catch (e) { return; }
      if (no >= 0) { mix.moved(now.at); side.moved(now.at); }
      no = now.no;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 1000)); // it can go to and fro
    }
  }

  disconnect() {
    this._out();
    mix.stop();
    side.stop();
    this._set(false);
  }

  _set(on) {
    if (this._connected === on) return;
    this._connected = on;
    if (this.onConnectionChange) { try { this.onConnectionChange(on); } catch (e) {} }
  }

  // ---- what lies there with our id on it ----

  _watch() {
    for (const m of this._marks) board.offMark(m);
    const box = ls('inbox');
    if (!box) { this._marks = []; return; }
    const key = new Uint8Array(unb64(box.key));
    this._marks = [...Array(MARKS).keys()].map((i) => b64(hmac(sha256, key, new TextEncoder().encode('inbox|' + (box.n + i))).slice(0, 8)));
    for (const m of this._marks) board.onMark(m, () => { this._due(); this.signIn(); });
  }
  /**
   * Something lies there. It is written down until we have all of it: the app
   * can be closed right now. And if we are signed in just then, it may have come
   * a moment too late to be shown to us: then we sign in once more.
   */
  _due() { ls('signInAt', 0); if (side.session) this._more = true; }
  /** Is it time? */
  _now() {
    if (!mix.up || !ls('wakebox')) return;
    if (this._stay || Date.now() > (Number(ls('signInAt')) || 0)) this.signIn();
  }
  signIn() {
    if (!this._myId || side.session) return;
    this._all = false;
    this._more = false;
    this._open.clear();
    side.signIn({
      hello: (c) => ({
        type: 'auth', user_id: this._myId, session: 'js-' + generateSessionId(),
        sig: signWithIdentity('offline-ws-v1|' + this._myId + '|' + c.nonce),
      }),
      onUp: () => { this._all = false; this._open.clear(); },
      onText: (msg) => {
        if (msg.type === 'inbox') {
          this._more = false; // whatever had a mark by now comes with this
          const box = ls('inbox');
          if (box && Number.isInteger(msg.n) && msg.n >= 0) { ls('inbox', { ...box, n: msg.n }); this._watch(); }
          return;
        }
        if (msg.type === 'all') {
          this._all = true;
          clearTimeout(this._late);
          if (!this._stay) this._late = setTimeout(() => this._out(), OUT_MOST_MS);
          this._done();
          return;
        }
        if (typeof msg.ciphertext !== 'string') return;
        if (msg.id) this._open.add(msg.id);
        if (this.onMessage) { try { this.onMessage(msg); } catch (e) {} }
      },
      onRefused: (why) => { side.signOut(); if (this.onRefused) this.onRefused(why); },
    });
  }
  /** Someone with an older app writes to our id right now: stay signed in. */
  stay(on) {
    if (this._stay === on) return;
    this._stay = on;
    if (on) this.signIn(); else this._done();
  }
  _done() {
    if (!this._all || this._open.size) return;
    if (!this._more) ls('signInAt', Math.round(Date.now() + DAY_MS[0] + (DAY_MS[1] - DAY_MS[0]) * Math.random()));
    if (this._stay) return;
    clearTimeout(this._late);
    this._late = setTimeout(() => { const more = this._more; this._out(); if (more) this._now(); }, OUT_MS);
  }
  _out() {
    clearTimeout(this._late);
    this._all = false;
    side.signOut();
  }

  /** The relay can drop its copy: we have handled this one. */
  ack(id) {
    if (typeof id !== 'string' || !this._open.has(id)) return;
    if (side.signedIn) side.write({ type: 'ack', id });
    this._open.delete(id);
    this._done();
  }

  // ---- on the screen or not ----

  /**
   * The app is visible again, or (force) woken for a call. iOS may have frozen
   * us long enough for the connection to be dead while it still looks open.
   */
  resume(force = false) {
    if (!this._myId) return;
    if (force) {
      if (this._connected && Date.now() - this._openAt < 3000) return; // brand new
      if (!mix.up && Date.now() - (mix.openedAt || 0) < 1500) return; // on its way
      mix.reopen();
      return;
    }
    const away = this._bgAt ? Date.now() - this._bgAt : 0;
    this._bgAt = 0;
    if (!this._connected || (away > AWAY_MS && Date.now() - mix.lastIn > AWAY_MS)) mix.reopen();
  }

  /** On the screen, or not. */
  sendPresence(foreground) {
    this._fg = !!foreground;
    if (!foreground && !this._bgAt) this._bgAt = Date.now();
    if (!foreground) board.leaving();
    mix.setActive(this._fg);
    if (!foreground) tellHome();
  }

  /** The app switcher or Control Centre is in front of the app. */
  notInFront() { if (this._fg) mix.setPaused(true); }
}

const ws = new RelayConnection();
export default ws;
