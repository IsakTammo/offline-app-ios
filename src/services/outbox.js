/**
 * Outbox: messages that the recipient has not confirmed yet.
 *
 * The only proof of delivery is the recipient's "delivered"/"read" receipt.
 * Every message is kept here (encrypted at rest by MMKV, plaintext payload
 * only on this device: the same data the chat history already holds) until
 * that receipt arrives.
 *
 * What has not reached the relay is tried again when we are connected, and on
 * a timer. What has lies there for a month, on the line to that person
 * (pairLine.js): they find it when they open the app, and it goes again only
 * when they are here and still do not confirm it. The recipient de-duplicates
 * by message id and answers each copy with a receipt, so a resend never shows
 * twice.
 *
 * Group messages are here too, one entry per member. The text or photo is
 * stored once, not per member.
 */
import { ls } from './storage';
import board from './board';

const KEY = 'outbox';
const GKEY = 'outboxGroup'; // { [messageId]: { gid, payload, old: what members with an older app get } }
const MAX_AGE_MS = 3 * 24 * 3600 * 1000;
const MAX_TRIES = 40;
const MAX_PAYLOAD = 3000000;
const BASE_GAP_MS = 15000;
const MAX_GAP_MS = 10 * 60 * 1000;
// A live packet from the contact may trigger a resend this soon after the last.
const ACTIVITY_GAP_MS = 8000;
const LINED_GAP_MS = 25000, LINED_TRIES = 4; // they are here, and it is on their line
const CATCH_UP_MS = 8000;                    // so long do they get to find it when they open the app
const cameAt = new Map();                    // id -> when they did
const LOST_MS = [24 * 3600 * 1000, 36 * 3600 * 1000]; // no answer for so long: perhaps they have a new phone

let items = null;
let bodies = null;

function load() {
  if (!items) {
    const v = ls(KEY);
    items = Array.isArray(v) ? v : [];
  }
  return items;
}

function save() {
  try { ls(KEY, items); } catch (e) {}
}

function loadBodies() {
  if (!bodies) {
    const v = ls(GKEY);
    bodies = v && typeof v === 'object' ? v : {};
  }
  return bodies;
}

/** Drop group payloads that no member is waiting for any more. */
function sweepBodies() {
  const b = loadBodies();
  const used = new Set(items.filter((i) => i.gid).map((i) => i.id));
  const gone = Object.keys(b).filter((id) => !used.has(id));
  if (!gone.length) return;
  for (const id of gone) delete b[id];
  try { ls(GKEY, b); } catch (e) {}
}

function setItems(next) {
  if (next.length === load().length) return;
  items = next;
  save();
  sweepBodies();
}

function prune() {
  const now = Date.now();
  items = load().filter((i) => i && now - i.at < MAX_AGE_MS && (i.tries || 0) < MAX_TRIES);
  sweepBodies();
}

function gapFor(tries) {
  return Math.min(BASE_GAP_MS * Math.pow(2, Math.max(0, tries)), MAX_GAP_MS);
}

export function addPending(to, id, payload) {
  if (!to || !id || typeof payload !== 'string' || payload.length > MAX_PAYLOAD) return;
  load();
  items = items.filter((i) => !(i.to === to && i.id === id));
  const now = Date.now();
  items.push({ to, id, payload, at: now, last: now, tries: 0, sent: false });
  board.expect(to, id);
  prune();
  save();
}

/** One group message (or group change) to several members. old: these have an older app. */
export function addGroup(gid, id, payload, tos, old = false) {
  if (!gid || !id || typeof payload !== 'string' || payload.length > MAX_PAYLOAD || !tos.length) return;
  load();
  const b = loadBodies()[id];
  if (old) bodies[id] = { gid, payload: b ? b.payload : payload, old: payload };
  else bodies[id] = { gid, payload, ...(b && b.old ? { old: b.old } : {}) };
  try { ls(GKEY, bodies); } catch (e) {}
  const now = Date.now();
  items = items.filter((i) => !(i.id === id && tos.includes(i.to)));
  for (const to of tos) { items.push({ to, id, gid, at: now, last: now, tries: 0, sent: false }); board.expect(to, id); }
  prune();
  save();
}

/** After a start: we still want to know when these arrive. */
export const expectAll = () => load().forEach((i) => board.expect(i.to, i.id));

export function groupPayload(id, old = false) {
  const b = loadBodies()[id];
  return b ? (old && b.old) || b.payload : null;
}
/** What one person (or anyone) still has to get under this id, or null. */
export function payloadFor(to, id) {
  const it = load().find((i) => i.id === id && (!to || i.to === to));
  return it ? (it.gid ? groupPayload(id) : it.payload) : null;
}

/** The relay has the first copy (until then no copy may be "live only"). */
export function markSent(to, id) {
  const it = load().find((i) => i.to === to && i.id === id);
  if (it && !it.sent) { it.sent = true; it.last = Date.now(); save(); }
}

// Confirmed (or deleted) since the app started, so that a copy still waiting
// for the internet, or for a phone nearby, does not leave after all.
let acked = [];
export const wasAcked = (to, id) => acked.includes(to + '|' + id) || acked.includes('|' + id);

/** On its way as one for the whole group: no copy to them for so long. */
export function hold(id, tos, ms) {
  for (const i of load()) if (i.id === id && tos.has(i.to)) i.last = Date.now() + ms - ACTIVITY_GAP_MS;
}
/** That one did not get there. */
export function freed(id, tos) { for (const i of load()) if (i.id === id && tos.has(i.to)) i.last = 0; }
/** The relay has it, and they will find it (pairLine.js, groupLine.js). */
export function lined(id, tos) {
  for (const i of load()) if (i.id === id && tos.has(i.to)) { i.lined = true; i.last = Date.now(); }
  save();
}
// How often somebody has changed phone. What was on its way to the old one says
// nothing about the new one.
const phones = new Map();
export const phoneNo = (to) => phones.get(to) || 0;
/** They have a new phone, which does not know our line: all of it goes again. */
export function newPhone(to) {
  let some = false;
  phones.set(to, phoneNo(to) + 1);
  for (const i of load()) if (i.to === to) { i.lined = false; i.sent = false; i.passed = 0; i.last = 0; i.at = Date.now(); board.expect(to, i.id); some = true; }
  if (some) save();
  return some;
}
/** Who has not answered for more than a day. Each of them once a day. */
export function silent() {
  const now = Date.now(), who = new Set();
  for (const i of load()) {
    if (!i.lined) continue;
    if (!i.check) i.check = i.at + LOST_MS[0] + (LOST_MS[1] - LOST_MS[0]) * Math.random();
    if (now > i.check) { i.check = now + LOST_MS[0]; who.add(i.to); }
  }
  if (who.size) save();
  return [...who];
}
/** Has not left this phone yet, for someone in the group. */
export const unsent = (id) => load().some((i) => i.id === id && i.sent === false && !i.lined);
/** Is there anything they have not confirmed? */
export const waits = (to) => load().some((i) => i.to === to);
/** Who still has not confirmed it. */
export const waitsFor = (id) => load().filter((i) => i.id === id).map((i) => i.to);

/** How many people this message still has to reach. */
export const waitingFor = (id) => load().filter((i) => i.id === id).length;

/** When we wrote it. */
export const writtenAt = (to, id) => (load().find((i) => i.to === to && i.id === id) || {}).at;

const ackSeen = new Set();
/** Told of every receipt (groupLine.js, pairLine.js). */
export const onAck = (f) => { ackSeen.add(f); };

export function ack(to, id) {
  if (!id) return;
  if (to) for (const f of ackSeen) f(to, id);
  acked = [...acked.slice(-999), (to || '') + '|' + id];
  // They have what we wrote after it, and not this one: it got lost.
  const it = to && load().find((i) => i.id === id && i.to === to);
  if (it) for (const i of items) if (i.to === to && i.lined && !i.passed && i.at < it.at) i.passed = Date.now();
  setItems(load().filter((i) => !(i.id === id && (!to || i.to === to))));
}

export function isGroupEntry(to, id) {
  return load().some((i) => i.gid && i.id === id && i.to === to);
}

/** Forget 1:1 messages to someone. Group copies are kept. */
export function forget(to) {
  setItems(load().filter((i) => i.gid || i.to !== to));
}

/** Forget what waits for one member of a group, or for the whole group. */
export function forgetGroup(gid, to) {
  setItems(load().filter((i) => !(i.gid === gid && (!to || i.to === to))));
}

/** Forget entries whose id starts with prefix (an older reaction to the same message). */
export function forgetPrefix(prefix) {
  setItems(load().filter((i) => !String(i.id).startsWith(prefix)));
}

/** After a wipe: nothing in memory may come back. */
export function reset() { items = []; bodies = {}; acked = []; }

/**
 * Entries to resend now. `opts.to` limits to one contact; `opts.activity`
 * means that contact was just seen live (short gap); `opts.reconnect` means
 * our socket just came back (everything that has waited a little).
 */
/** They have opened the app. */
export const here = (id) => { cameAt.set(id, Date.now()); };

export function due(opts = {}) {
  prune();
  const now = Date.now();
  return load().filter((i) => {
    if (opts.to && i.to !== opts.to) return false;
    const since = now - (i.last || 0);
    if (i.lined) {
      const here = board.alive(i.to) && now - (cameAt.get(i.to) || 0) >= CATCH_UP_MS;
      return (here || (i.passed && now - i.passed >= LINED_GAP_MS)) && since >= LINED_GAP_MS && (i.tries || 0) < LINED_TRIES;
    }
    if (opts.activity || opts.reconnect) return since >= ACTIVITY_GAP_MS;
    return since >= gapFor(i.tries || 0);
  });
}

export function markTried(entry, left = true) {
  const it = load().find((i) => i.to === entry.to && i.id === entry.id);
  if (!it) return;
  it.last = Date.now();
  it.tries = (it.tries || 0) + 1;
  it.passed = 0;
  if (left) it.sent = true;
  save();
}

export function pendingCount() {
  return load().length;
}

export default {
  addPending, onAck, writtenAt, here, hold, freed, lined, newPhone, phoneNo, waits, silent, waitsFor, addGroup, expectAll, groupPayload, payloadFor, markSent, ack, wasAcked, unsent, waitingFor, isGroupEntry, forget, forgetGroup, forgetPrefix, reset, due, markTried, pendingCount,
};
