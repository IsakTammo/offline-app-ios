/**
 * Long messages: long texts, voice messages, news about a big group.
 *
 * A message has one of a few sizes when it leaves the phone. One that does not
 * fit goes like a photo (mediaParts.js), locked with a key of its own. The
 * message itself then only says where it is, and leaves at the same time. In a
 * group it is put there once, and every member gets the key.
 *
 * Whoever gets it confirms it when all of it has come. Until then the sender
 * keeps it in the outbox, and can put it there once more.
 */
import { sha256 } from '@noble/hashes/sha256';
import { ls } from './storage';
import { b64, unb64 } from '../utils/helpers';
import { newMediaKey, randomHex } from './crypto';
import { getBytes, goodFile, padFor, partNames, putBytes, tellDone } from './mediaParts';
import outbox from './outbox';
import { blog } from '../bootlog';

const ONE = 1020;                 // bytes that fit in a message of the usual size (BUCKETS in cryptoCore.js)
const MOST = 2300000;
const MOST_STRANGER = 400000;
const WAITING = 60;               // so many can be on their way to us, and from one person:
const WAITING_ONE = 20;
const MAX_ASKS = 4;
const ASK_AGAIN_MS = 60000;
const NEW_MS = 10 * 60000;         // perhaps it is still on its way there
const WEEK = 7 * 86400000;
const BYTES = ['audio', 'image']; // go as they are, not as text

let how = null; // { deliver(from, pub, message), tell(who, what), known(from) }
export function configureLong(h) { how = h; }

const utf8 = (s) => new TextEncoder().encode(s);
function size(s) {
  let n = 0;
  for (let i = 0; i < s.length && n <= ONE; i++) {
    const c = s.charCodeAt(i);
    n += c < 128 ? 1 : c < 2048 ? 2 : c >= 0xd800 && c < 0xe000 ? 2 : 3;
  }
  return n;
}
export const isLong = (payload) => payload.length > ONE || size(payload) > ONE;

function toBytes(payload) {
  let o = null;
  try { o = JSON.parse(payload); } catch (e) {}
  const k = o && BYTES.find((x) => typeof o[x] === 'string' && o[x].length > 1000);
  if (k) {
    const { [k]: data, ...rest } = o;
    const raw = unb64(data);
    if (b64(raw) === data) {
      const head = utf8(JSON.stringify({ ...rest, raw: k }));
      const out = new Uint8Array(head.length + 1 + raw.length);
      out.set(head);
      out.set(raw, head.length + 1);
      return out;
    }
  }
  return utf8(payload);
}
function fromBytes(bytes) {
  const end = bytes.indexOf(0);
  const text = (b) => decodeURIComponent(Array.from(b, (x) => (x < 128 && x !== 37 ? String.fromCharCode(x) : '%' + x.toString(16).padStart(2, '0'))).join(''));
  if (end < 0) return JSON.parse(text(bytes));
  const { raw, ...rest } = JSON.parse(text(bytes.slice(0, end)));
  return BYTES.includes(raw) ? { ...rest, [raw]: b64(bytes.slice(end + 1)) } : rest;
}

// ---- ours ----

const out = () => ls('longOut') || {}; // message -> { vid, key, size, of, done }
const going = new Map();               // vid -> who asked meanwhile
const ofWhat = (payload) => b64(sha256(utf8(payload)).slice(0, 12));

function keep(id, p) {
  const o = out();
  for (const x of Object.keys(o)) if (x !== id && !outbox.waitingFor(x)) delete o[x];
  if (p) o[id] = { ...o[id], ...p }; else delete o[id];
  ls('longOut', o);
}

/** What a long message looks like to those who get it. The rest goes with carry(). */
export function headFor(id, payload, group = false) {
  let f = out()[id];
  const of = ofWhat(payload);
  if (!f || f.of !== of) { // an invitation keeps its id when the group changes
    f = { vid: randomHex(10), key: newMediaKey(), size: toBytes(payload).length, of, done: false };
    keep(id, f);
  }
  return JSON.stringify({ type: 'long', id, vid: f.vid, key: f.key, size: f.size, ts: Math.floor(Date.now() / 1000), ...(group ? { g: 1 } : {}) });
}

const put = (id, f, payload, going) => putBytes({ ...f, pad: padFor(f.size) }, toBytes(payload), { copies: outbox.waitingFor(id), going: () => going() && outbox.waitingFor(id) > 0 });
/** Puts it there, unless it is, or is on its way. It has to be in the outbox. */
export async function carry(id, payload) {
  const f = out()[id];
  if (!f || f.done || going.has(f.vid)) return;
  const asked = new Set();
  going.set(f.vid, asked);
  const still = () => (out()[id] || {}).vid === f.vid;
  try {
    await put(id, f, payload, still);
    if (still()) keep(id, { done: true });
    for (const who of asked) how.tell(who, { vid: f.vid, ready: true });
  } catch (e) {
    if (e.code !== 'stopped') blog('[long] not there yet: ' + (e.code || e.message)); // the outbox comes back
  } finally {
    going.delete(f.vid);
  }
}

/** Somebody misses a long message of ours. False when it is not one of these. */
export function onMissing(from, vid) {
  const id = Object.keys(out()).find((x) => out()[x].vid === vid);
  if (!id) return false;
  if (going.has(vid)) { going.get(vid).add(from); return true; }
  const payload = outbox.payloadFor(from, id);
  if (!payload) return true;
  const f = out()[id];
  if (f.of !== ofWhat(payload)) return true; // a newer one is on its way
  if (!f.done) { carry(id, payload); if (going.has(vid)) going.get(vid).add(from); return true; }
  put(id, f, payload, () => true)
    .then(() => how.tell(from, { vid, ready: true }), () => {});
  return true;
}

// ---- to us ----

const wait = () => ls('longIn') || {}; // vid -> { id, from, pub, key, size, pad, at, asks }
const busy = new Set();
const timers = {};
function change(vid, p) {
  const w = wait();
  if (p) { if (w[vid]) w[vid] = { ...w[vid], ...p }; } else delete w[vid];
  ls('longIn', w);
}

/** A message that says a long one is coming. */
export function onLong(from, pub, d) {
  const f = goodFile(d, how.known(from) ? MOST : MOST_STRANGER);
  if (!f || typeof d.id !== 'string') return;
  const w = wait();
  const old = w[f.vid];
  if (old) { if (old.from === from) { change(f.vid, { asks: 0 }); fetch(f.vid); } return; }
  const list = Object.values(w);
  if (list.length >= WAITING || list.filter((x) => x.from === from).length >= WAITING_ONE) return; // comes again, from the outbox
  w[f.vid] = { ...f, id: d.id, from, pub, at: Date.now(), sent: (Number(d.ts) || 0) * 1000, asks: 0 };
  ls('longIn', w);
  fetch(f.vid);
}

async function fetch(vid) {
  const f = wait()[vid];
  if (!f || busy.has(vid)) return;
  busy.add(vid);
  clearTimeout(timers[vid]);
  try {
    let message = null;
    try {
      message = fromBytes(await getBytes(f, { going: () => !!wait()[vid], wait: !!f.asks || Date.now() - f.sent < NEW_MS }));
      if (!message || message.id !== f.id) message = null;
    } catch (e) {
      if (['gone', 'stopped', 'network'].includes(e.code)) throw e;
      blog('[long] could not open it: ' + (e && e.message));
    }
    change(vid, null);
    tellDone(partNames(f));
    if (message) how.deliver(f.from, f.pub, message);
  } catch (e) {
    if (e.code !== 'gone' || !wait()[vid]) return; // else at the next start
    if (f.asks >= MAX_ASKS) return;
    change(vid, { asks: f.asks + 1 });
    how.tell(f.from, { vid, store: true, missing: [e.at] });
    timers[vid] = setTimeout(() => fetch(vid), ASK_AGAIN_MS);
  } finally {
    busy.delete(vid);
  }
}

/** They have put there what was missing. False when we do not wait for it. */
export function onReady(from, vid) {
  const f = wait()[vid];
  if (!f || f.from !== from) return false;
  fetch(vid);
  return true;
}
/** They have the app open: whatever of theirs we still miss. */
export function onHere(id) {
  const w = wait();
  for (const vid of Object.keys(w)) if (w[vid].from === id && w[vid].asks && !busy.has(vid)) { change(vid, { asks: 1 }); fetch(vid); }
}

/** At the start of the app: go on with what was not finished. */
export function resumeLong() {
  const w = wait();
  for (const vid of Object.keys(w)) if (Date.now() - w[vid].at > WEEK) delete w[vid]; else w[vid].asks = 0;
  ls('longIn', w);
  for (const vid of Object.keys(w)) fetch(vid);
  const o = out();
  for (const id of Object.keys(o)) {
    const payload = outbox.payloadFor(null, id);
    if (!payload) keep(id, null); else if (!o[id].done) carry(id, payload);
  }
}

export function reset() {
  for (const vid of Object.keys(timers)) clearTimeout(timers[vid]);
  going.clear();
  busy.clear();
}
