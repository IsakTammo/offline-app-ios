/**
 * Nearby: messages without internet, over Bluetooth (ios NearbyModule.swift).
 *
 * Settings, Connection, "Bluetooth messages". Off until someone turns it on,
 * and it runs only while the app is open. Every message that leaves is then
 * also handed to the Offline phones in reach, in the same sealed envelope the
 * relay gets (SEALED2). They pass it on to others, up to seven hops, and carry
 * it for a while to phones they meet. Only the right phone can open it, so the
 * others learn nothing, not even who it is for. Anything that arrives this way
 * goes through the same checks as a packet from the relay, and a copy that also
 * comes over the internet is dropped as already seen.
 *
 * Calls, videos and "typing" do not go this way. Two people must have written
 * to each other once with internet: that is when the phones got each other's
 * keys, and a key handed over by a stranger nearby could not be trusted.
 */
import { AppState, NativeEventEmitter, NativeModules } from 'react-native';
import outbox from './outbox';

const native = NativeModules.NearbyModule || null;
const emitter = native ? new NativeEventEmitter(native) : null;

const HOLD_MS = 3600 * 1000;       // a phone that turns up later still gets it
const HOLD_COUNT = 100;
const HOLD_CHARS = 8000000;
const MAX_CHARS = 1900000;         // NearbyModule.maxPacket is a little more
const MAX_ALL_COPIES = 4000000;    // a group message is one packet for each member
const BIG = 60000;                 // with internet, bigger ones wait for a reason to go this way

let on = false;
let state = 'stopped';
let phones = [];
let subs = [];
let handlers = {};
const held = new Map();            // 'to|id' -> { to, id, at, packet or null }

const awake = () => AppState.currentState !== 'background';

function apply() {
  if (!native) return;
  // Turned off (not just in the background): also drop what is carried for others.
  if (on && awake()) native.start(); else native.stop(!on);
}

function tidy() {
  const old = Date.now() - HOLD_MS;
  let chars = 0;
  // Newest first. What does not fit is remembered without its packet.
  for (const [key, h] of [...held].reverse()) {
    if (h.at < old || outbox.wasAcked(h.to, h.id)) { held.delete(key); continue; }
    if (h.packet) { chars += h.packet.length; if (chars > HOLD_CHARS) h.packet = null; }
  }
  for (const key of [...held.keys()].slice(0, Math.max(0, held.size - HOLD_COUNT))) held.get(key).packet = null;
}

function onState(e) {
  const before = phones;
  state = e.state;
  phones = e.phones || [];
  const fresh = phones.filter((p) => !before.includes(p));
  if (!fresh.length) return;
  tidy();
  for (const phone of fresh) for (const h of held.values()) if (h.packet) native.send(h.packet, phone);
  if (handlers.onPhone) handlers.onPhone();
}

function onPacket(e) {
  if (on && typeof e.packet === 'string' && handlers.onPacket) handlers.onPacket(e.packet);
}

/** `onPacket(ciphertext)` for what arrives, `onPhone()` when a new phone is in reach. */
export function start(h) {
  handlers = h;
  if (!emitter || subs.length) return;
  subs = [
    emitter.addListener('nearbyState', onState),
    emitter.addListener('nearbyPacket', onPacket),
    AppState.addEventListener('change', (s) => { if (s !== 'inactive') apply(); }),
  ];
}

export function setOn(value) {
  const next = !!value;
  if (next === on) return;
  on = next;
  if (!on) { held.clear(); phones = []; state = 'stopped'; }
  apply();
}

/**
 * A sealed packet on its way out. `mark` is { to, id } for a message (kept for
 * a phone that turns up within the hour), null for a receipt.
 */
export function offer(packet, mark, { online = false, again = false } = {}) {
  if (!on || !native) return;
  const copies = mark ? outbox.waitingFor(mark.id) || 1 : 1;
  const fits = packet.length <= MAX_CHARS && packet.length * copies <= MAX_ALL_COPIES;
  if (mark) {
    const key = mark.to + '|' + mark.id;
    held.delete(key);
    held.set(key, { ...mark, at: Date.now(), packet: fits ? packet : null });
    tidy();
  }
  if (fits && phones.length && !(online && !again && packet.length > BIG)) native.send(packet, '');
}

/** True when this message has been handed over already, or is being held for a phone. */
export const holds = (to, id) => held.has(to + '|' + id);
export const linked = () => on && phones.length > 0;
export const active = () => on && !!native;
export const supported = () => !!native;

/** The line under the switch in Settings. */
export function statusLine() {
  if (!on) return 'Reach people near you without internet. Phones in between pass it on. All need this on and the app open';
  if (state === 'denied') return 'Bluetooth is not allowed for Offline. Change it in iPhone Settings';
  if (state === 'off') return 'Bluetooth is turned off on this iPhone';
  if (state === 'unsupported') return 'This device has no Bluetooth';
  if (!phones.length) return 'On. Looking for Offline phones nearby';
  return 'On. ' + phones.length + (phones.length === 1 ? ' Offline phone nearby' : ' Offline phones nearby');
}

/** After a wipe: nothing in memory may come back. */
export function reset() { setOn(false); }

export default { start, setOn, offer, holds, linked, active, supported, statusLine, reset };
