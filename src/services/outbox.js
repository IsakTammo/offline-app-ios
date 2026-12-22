/**
 * Outbox — 1:1 messages that the recipient has not confirmed yet.
 *
 * A packet handed to the socket can still be lost: our own socket may be a
 * zombie right after the app wakes up, or the recipient's socket may be a
 * zombie on the relay (it accepts bytes and nothing reaches the phone). The
 * relay has no acknowledgement, so the only proof of delivery is the
 * recipient's "delivered"/"read" receipt.
 *
 * Every message is kept here (encrypted at rest by MMKV, plaintext payload
 * only on this device — the same data the chat history already holds) until
 * that receipt arrives, and is re-encrypted and resent:
 *   - when our socket (re)connects,
 *   - as soon as any live packet from that contact shows they are online,
 *   - on a backoff timer otherwise.
 * The recipient de-duplicates by message id and answers each copy with a
 * receipt, so a resend never shows twice.
 *
 * Group messages are here too, one entry per member (each member gets their
 * own encrypted copy). The text or photo is stored once, not per member.
 */
import { ls } from './storage';

const KEY = 'outbox';
const GKEY = 'outboxGroup'; // { [messageId]: { gid, payload } }
const MAX_AGE_MS = 3 * 24 * 3600 * 1000;
const MAX_TRIES = 40;
const MAX_PAYLOAD = 1500000;
const BASE_GAP_MS = 15000;
const MAX_GAP_MS = 10 * 60 * 1000;
// A live packet from the contact may trigger a resend this soon after the last.
const ACTIVITY_GAP_MS = 8000;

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
  items.push({ to, id, payload, at: now, last: now, tries: 0 });
  prune();
  save();
}

/** One group message (or group change) to several members. */
export function addGroup(gid, id, payload, tos) {
  if (!gid || !id || typeof payload !== 'string' || payload.length > MAX_PAYLOAD || !tos.length) return;
  load();
  loadBodies()[id] = { gid, payload };
  try { ls(GKEY, bodies); } catch (e) {}
  const now = Date.now();
  items = items.filter((i) => !(i.id === id && tos.includes(i.to)));
  for (const to of tos) items.push({ to, id, gid, at: now, last: now, tries: 0, sent: false });
  prune();
  save();
}

export function groupPayload(id) {
  const b = loadBodies()[id];
  return b ? b.payload : null;
}

/** The first copy has left this phone (an unsent one must not go "live only"). */
export function markSent(to, id) {
  const it = load().find((i) => i.to === to && i.id === id);
  if (it && !it.sent) { it.sent = true; it.last = Date.now(); save(); }
}

export function ack(to, id) {
  if (!id) return;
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
export function reset() { items = []; bodies = {}; }

/**
 * Entries to resend now. `opts.to` limits to one contact; `opts.activity`
 * means that contact was just seen live (short gap); `opts.reconnect` means
 * our socket just came back (everything that has waited a little).
 */
export function due(opts = {}) {
  prune();
  const now = Date.now();
  return load().filter((i) => {
    if (opts.to && i.to !== opts.to) return false;
    const since = now - (i.last || 0);
    if (opts.activity || opts.reconnect) return since >= ACTIVITY_GAP_MS;
    return since >= gapFor(i.tries || 0);
  });
}

export function markTried(entry, left = true) {
  const it = load().find((i) => i.to === entry.to && i.id === entry.id);
  if (!it) return;
  it.last = Date.now();
  it.tries = (it.tries || 0) + 1;
  if (it.gid && left) it.sent = true;
  save();
}

export function pendingCount() {
  return load().length;
}

export default {
  addPending, addGroup, groupPayload, markSent, ack, isGroupEntry, forget, forgetGroup, forgetPrefix, reset, due, markTried, pendingCount,
};
