/**
 * Photos, videos, voice messages and long texts by way of the relay's file
 * store (/media).
 *
 * A file is cut into parts of 2 MB. Each is encrypted with the file's own
 * random key and uploaded ONCE, however many people it goes to; every phone
 * fetches the parts, puts the file together and tells the relay it has them.
 * After the last one they are deleted (30 days at the most).
 *
 * What the relay sees: random names, sizes rounded up by at most an eighth, and
 * how many people will fetch them. Not the key, not what it is, not who sent it
 * or who it is for, and not from where: they are paid for with stamps
 * (stamps.go), and go by way of our gate. The gate sees that something big goes
 * by, and about how big.
 *
 * Whoever gets the message first can ask before the file is there: the relay
 * answers the moment it is.
 *
 * Encryption, network and files are native (ios/OfflineApp/MediaStore.swift).
 * What is small stays in memory (putBytes, getBytes).
 */
import { NativeModules } from 'react-native';
import { hmac } from '@noble/hashes/hmac';
import { sha256 } from '@noble/hashes/sha256';
import mix, { bigBytes, sealed } from './mix';
import { mediaOpen, mediaSeal } from './crypto';
import { ls } from './storage';
import { stampWas, takeStamps } from './stamps';
import { b64, unb64 } from '../utils/helpers';

export const PART = 2 * 1024 * 1024;
const PER_STAMP = 256 * 1024;        // media.go
const PAUSES = [0.5, 1, 2, 4, 8, 15, 30]; // seconds before trying a part again
const UP_AT_ONCE = 3, DOWN_AT_ONCE = 2, AT_ONCE = 4; // parts on their way: of one file, and of all that we fetch
const STAMP_MS = 150, NO_STAMPS_MS = 60000;
const BAD_STAMPS = 3;
const MOST_COPIES = 100;

const native = () => (NativeModules && NativeModules.MediaStore) || null;
export const canStore = () => !!native();

/** On Wi-Fi now? */
export const onWifi = async () => !!(await native().isWifi());
/** Resolves as soon as we are. */
export const whenWifi = () => native().whenWifi();
/** Resolves { no, at } as soon as we have another network than number no, since when (ms). -1: the one we have now. */
export const whenMoved = (no) => native().whenMoved(no);

/** The size the relay gets to see: 1 KB, or eight steps from each power of two to the next (wire/big.go). */
export function padFor(size) {
  const full = Math.floor((size - 1) / PART) * PART, last = size - full + 32 - 1024;
  if (last <= 0) return full + 992;
  const m = Math.max(last, 1024), step = 2 ** (32 - Math.clz32(m - 1) - 4);
  return full + Math.min(PART, 992 + Math.ceil(m / step) * step);
}
/** The same in older apps: a step of 5 %. */
export function paddedSize(size) {
  const step = 1.05 ** Math.ceil(Math.log(size) / Math.log(1.05));
  return Math.max(size, 65536, Math.ceil(step));
}
/** Is this a size and padding that paddedSize could have made? (from another phone) */
export function goodSizes(size, pad, max) {
  return Number.isInteger(size) && Number.isInteger(pad) && size > 0 && size <= max && pad >= size && pad <= Math.max(65536, size * 1.06 + 1);
}
export const partsOf = (pad) => Math.ceil(pad / PART);
const every = (file) => [...Array(partsOf(file.pad)).keys()];

const VID_RE = /^[a-z0-9]{8,32}$/;
const KEY_RE = /^[A-Za-z0-9+/]{43}=$/;
/** What another phone says about a file, checked: { vid, key, size, pad } or null. */
export function goodFile(f, most) {
  if (!f || !VID_RE.test(String(f.vid || '')) || !KEY_RE.test(String(f.key || ''))) return null;
  const size = Number(f.size);
  return Number.isInteger(size) && size > 0 && size <= most ? { vid: f.vid, key: f.key, size, pad: padFor(size) } : null;
}

const fail = (code, more) => Object.assign(new Error(code), { code, ...more });
const pause = (seconds) => new Promise((r) => setTimeout(r, seconds * 1000));

/** The name of a part: only someone with the file's key can work it out. */
function partName({ key, vid, pad }, i) {
  const tag = hmac(sha256, new Uint8Array(unb64(key)), new TextEncoder().encode('offline-media-name-v1|' + vid + '|' + i + '|' + partsOf(pad)));
  return Array.from(tag.slice(0, 16)).map((b) => b.toString(16).padStart(2, '0')).join('');
}
function partOf({ path, size, pad, vid, key }, i) {
  const offset = i * PART;
  return {
    path, key, offset, label: 'offline-media-v1|' + vid + '|' + i + '|' + partsOf(pad),
    length: Math.max(0, Math.min(PART, size - offset)),
    total: Math.min(PART, pad - offset),
  };
}

// Runs `once` (resolves an HTTP status) until there is an answer worth having.
async function answer(once, going, forever) {
  for (let i = 0; ; i++) {
    if (!going()) throw fail('stopped');
    try {
      // eslint-disable-next-line no-await-in-loop
      const status = await once();
      if (status !== 429 && (status < 500 || status === 507)) return status;
    } catch (e) {
      if (!e || e.code !== 'network') throw e;
    }
    if (i >= PAUSES.length && !forever) throw fail('network');
    // eslint-disable-next-line no-await-in-loop
    await pause(PAUSES[Math.min(i, PAUSES.length - 1)]);
  }
}

async function stampsFor(n, going) {
  const until = Date.now() + NO_STAMPS_MS;
  for (;;) {
    const s = takeStamps(n);
    if (s) return s;
    if (!going()) throw fail('stopped');
    if (Date.now() > until) throw fail('network');
    // eslint-disable-next-line no-await-in-loop
    await pause(STAMP_MS / 1000);
  }
}

/** put(part, headers) hands one over and resolves { status }. */
async function store(file, put, { copies = 1, parts = every(file), onPart = null, going = () => true }) {
  const left = [...parts], there = new Set();
  const worker = async () => {
    while (left.length) {
      const i = left.shift(), part = partOf(file, i);
      for (let bad = 0; ;) {
        // eslint-disable-next-line no-await-in-loop
        const status = await answer(async () => {
          const stamps = await stampsFor(Math.ceil(part.total / PER_STAMP), going);
          const { status: said } = await put(part, { 'X-Media-Id': partName(file, i), 'X-Media-Copies': String(Math.min(MOST_COPIES, Math.max(1, copies))), 'X-Media-Stamps': b64(stamps) });
          if (said === 200 || said === 403) stampWas(said === 200, stamps);
          return said;
        }, going);
        if (status === 200) break;
        if (status !== 403 || ++bad >= BAD_STAMPS) throw fail('store');
      }
      there.add(i);
      if (onPart) onPart(there.size, parts.length, parts.findIndex((x) => !there.has(x)));
    }
  };
  await Promise.all([...Array(Math.min(UP_AT_ONCE, left.length))].map(worker));
}

/**
 * Upload a sealed file: { path, size, pad, vid, key }. copies: how many will
 * fetch it, parts: which ones, onPart(how many are there, of how many), going:
 * false once the message is deleted. Throws with a code: 'store' (the relay has
 * no room or no such thing), 'network', 'file', 'stopped'.
 */
export const storeFile = (file, how) => store(file, (part, headers) => sealed('POST', '/media', headers, (args) => native().putPart({ ...part, ...args })), how);

/** The same with something in memory: bytes. */
export const putBytes = (file, bytes, how) => store(file, (part, headers) => {
  const plain = new Uint8Array(part.total);
  plain.set(bytes.subarray(part.offset, part.offset + part.length));
  return bigBytes('POST', '/media', headers, mediaSeal(file.key, b64(plain), part.label));
}, how);

let running = 0;
const line = [];
async function inTurn(job) {
  if (running >= AT_ONCE) await new Promise((r) => line.push(r));
  running++;
  try { return await job(); } finally {
    running--;
    const next = line.shift();
    if (next) next();
  }
}
const ask = (file, i, wait) => ['GET', '/media?id=' + partName(file, i) + (wait ? '&wait=1' : ''), {}];

/**
 * Fetch a file into file.path, from part `from`. Waits as long as it takes
 * for the network. `may` is asked before every part. wait: it is perhaps still
 * on its way there. onPart(so many of the first ones are there, of how many).
 * Throws with a code: 'gone' (not there, `at` = which part), 'held' (may not),
 * 'damaged', 'file', 'stopped'.
 */
export async function fetchFile(file, { from = 0, onPart, going, may, wait = false }) {
  const n = partsOf(file.pad), there = new Set();
  let next = from, first = from, bad = null;
  const worker = async () => {
    while (next < n && !bad) {
      const i = next++;
      try {
        // eslint-disable-next-line no-await-in-loop, no-loop-func
        const status = await answer(() => inTurn(async () => {
          if (!(await may())) throw fail('held');
          return (await sealed(...ask(file, i, wait), (args) => native().getPart({ ...partOf(file, i), ...args }))).status;
        }), () => !bad && going(), true);
        if (status !== 200) throw fail('gone');
      } catch (e) { bad = bad || e; return; }
      there.add(i);
      if (!there.has(first)) continue; // the one before it is still on its way
      while (there.has(first)) first++;
      onPart(first, n);
    }
  };
  await Promise.all([...Array(DOWN_AT_ONCE)].map(worker));
  if (bad) throw bad.code === 'gone' ? fail('gone', { at: first }) : bad;
}
/** Something small, into memory: bytes. */
export async function getBytes(file, { going = () => true, may = null, wait = false } = {}) {
  const out = new Uint8Array(file.size);
  await Promise.all(every(file).map(async (i) => {
    let data = null;
    const status = await answer(async () => {
      if (may && !(await may())) throw fail('held');
      const r = await bigBytes(...ask(file, i, wait));
      data = r.data;
      return r.status;
    }, going, true);
    if (status !== 200) throw fail('gone', { at: i });
    const part = partOf(file, i);
    let plain = null;
    try { plain = new Uint8Array(unb64(mediaOpen(file.key, data, part.label))); } catch (e) { throw fail('damaged'); }
    if (plain.length !== part.total) throw fail('damaged');
    out.set(plain.subarray(0, part.length), part.offset);
  }));
  return out;
}

/** The names of all parts, to tell the relay that we have them (see tellDone). */
export const partNames = (file) => every(file).map((i) => partName(file, i));

/**
 * A word that is the same whenever we say it about this file, and says nothing
 * else: asked twice, because there was no answer, we still count as one.
 */
function wordFor(name) {
  let own = ls('doneWord');
  if (!own) { own = b64(globalThis.crypto.getRandomValues(new Uint8Array(32))); ls('doneWord', own); }
  return b64(sha256(new TextEncoder().encode(own + '|' + name)).slice(0, 12)).replace(/[+/]/g, 'x');
}

/** "We have these": the relay deletes them after the last recipient. True when it heard us. */
export async function tellDone(names) {
  try {
    for (let i = 0; i < names.length; i += 64) {
      const some = names.slice(i, i + 64);
      const r = await mix.request('DELETE', '/media?id=' + some.join(',') + '&by=' + some.map(wordFor).join(','), null, { prio: 2 }); // eslint-disable-line no-await-in-loop
      if (r.status !== 200) return false;
    }
    return true;
  } catch (e) {
    return false;
  }
}
