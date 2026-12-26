/**
 * The public key log: which id has which identity key.
 *
 * Without it, whoever runs the relay could hand out a key of their own for
 * somebody we look up, and sit in the middle. With it, every key stands in a
 * list that can only grow (a Merkle tree as in Certificate Transparency, see
 * keytree/ in the server). An id gets a key once and never another, so:
 *
 *   - A witness, which is not the relay, reads the whole list. It signs the
 *     newest head only if no id stands there twice and nothing has changed.
 *     Its key is part of the app (servers.js).
 *   - Before we write to someone new we need proof that their id and key stand
 *     in a list that a witness has signed. It comes with the key (lookup.js).
 *   - We keep the head of the day. A newer one must contain it.
 *   - The head travels inside our encrypted messages. If the relay shows two
 *     people two different lists, their phones find out.
 *   - We look up our own id too: nobody else can know if that key is wrong.
 *
 * The relay must not know us again by how far we have read. So everybody keeps
 * to the same head, the first of each day. Any other one that we get to see is
 * compared with the next of those (`open`).
 *
 * And it must not see that we ask about someone the moment they write to us.
 * So whoever writes to someone for the first time sends the proof along
 * (cards.js).
 *
 * The list holds hashes only. An id is random, so nobody can tell from it
 * which ids exist, and made-up entries hide how many there are.
 *
 * What it can't do: stop the owner of the relay AND every witness together
 * from making a false list. They would have to show it to everybody, for
 * good. The safety number, and links and QR codes (which carry a fingerprint
 * of the key), need no server at all.
 */
import { sha256 } from '@noble/hashes/sha256';
import { b64, unb64 } from '../utils/helpers';
import { ls } from './storage';
import mix, { relayTime, side } from './mix';
import { findPerson } from './lookup';
import { call } from './vault';
import { at } from './servers';
import { blog } from '../bootlog';

const ORIGIN = 'offlineapp.org/keylog';
const OLD_S = 3 * 86400;             // a head this old: somebody hides the newer ones
const SILENT_S = 7 * 86400;
const GOSSIP_MS = 6 * 3600 * 1000;   // look at one head from each person this often
const MOST_OPEN = 30;
const DAY_AGAIN_MS = 10 * 60 * 1000; // today's is not there yet

const utf8 = (s) => new TextEncoder().encode(s);
const bytes = (s) => new Uint8Array(unb64(s));
function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const node = (l, r) => sha256(concat(new Uint8Array([1]), l, r));
const fail = (why, code) => Object.assign(new Error(why), { code });

// ============ PROOFS (RFC 9162, 2.1.3.2 and 2.1.4.2) ============
// Sizes stay below 2^53, so no bit operators here.

const odd = (n) => n % 2 === 1;
const half = (n) => Math.floor(n / 2);

/** Is `leaf` entry number i of the n entries under `root`? */
export function provesEntry(leaf, i, n, path, root) {
  if (!(i >= 0 && i < n)) return false;
  let fn = i, sn = n - 1, r = leaf;
  for (const p of path) {
    if (sn === 0) return false;
    if (odd(fn) || fn === sn) {
      r = node(p, r);
      while (!odd(fn) && fn !== 0) { fn = half(fn); sn = half(sn); }
    } else r = node(r, p);
    fn = half(fn);
    sn = half(sn);
  }
  return sn === 0 && same(r, root);
}

/** Are the m entries under rm the first of the n under rn? */
export function provesGrowth(m, n, path, rm, rn) {
  if (m > n || m < 1) return false;
  if (m === n) return path.length === 0 && same(rm, rn);
  let x = m;
  while (!odd(x)) x = half(x);
  const p = x === 1 ? [rm, ...path] : path; // a power of two
  if (!p.length) return false;
  let fn = m - 1, sn = n - 1;
  while (odd(fn)) { fn = half(fn); sn = half(sn); }
  let fr = p[0], sr = p[0];
  for (const c of p.slice(1)) {
    if (sn === 0) return false;
    if (odd(fn) || fn === sn) {
      fr = node(c, fr);
      sr = node(c, sr);
      while (!odd(fn) && fn !== 0) { fn = half(fn); sn = half(sn); }
    } else sr = node(sr, c);
    fn = half(fn);
    sn = half(sn);
  }
  return sn === 0 && same(fr, rm) && same(sr, rn);
}

export function leafOf(id, pubB64) {
  const who = sha256(utf8('offline-log-id|' + id));
  const key = sha256(concat(utf8('offline-log-key|'), bytes(pubB64)));
  return sha256(concat(new Uint8Array([0]), who, key));
}

// ============ HEADS ============

const textOf = (h) => [ORIGIN, h.size, h.root, h.time, ''].join('\n');

function parseHead(text) {
  const l = String(text).split('\n');
  const h = { size: Number(l[1]), root: l[2], time: Number(l[3]) };
  return Number.isSafeInteger(h.size) && h.size > 0 && Number.isSafeInteger(h.time) && bytes(h.root).length === 32 && textOf(h) === text ? h : null;
}

const signedByRelay = (h, sig) => call('ed.verify', { pub: at.relayKey, msg: 'offline-log-v1\n' + textOf(h), sig }).ok;
const signedByWitness = (text, co) => at.witnesses.filter((w) => co && typeof co[w] === 'string'
  && call('ed.verify', { pub: w, msg: 'offline-witness-v1\n' + text, sig: co[w] }).ok).length >= Math.max(1, at.witnessesNeeded || 1);

let onAlarm = null;
export function onLogAlarm(fn) { onAlarm = fn; if (alarm()) fn(alarm()); }
/** Set for good once the relay is caught with two different logs. */
export const alarm = () => ls('logAlarm') || null;

/** The proof: two heads the relay has signed that can't both be true. */
function caught(a, b) {
  if (!alarm()) {
    ls('logAlarm', { at: Math.floor(Date.now() / 1000), a, b });
    blog('[keylog] two different logs');
  }
  if (onAlarm) onAlarm(alarm());
  return fail('the key log has been changed', 'bad');
}

async function askGrowth(m, n) {
  const r = await mix.request('GET', '/log/grow?from=' + m + '&to=' + n, null, { prio: 2, wait: 60000 });
  if (r.status !== 200) throw fail('no answer from the log', 'network');
  return JSON.parse(r.text).grow.map(bytes);
}

/**
 * Does h agree with the last head we trust? `grow` is the proof when h is
 * newer. Throws 'bad' when not. The newer of the two is kept.
 */
async function follow(h, grow, keep = true) {
  const last = ls('log');
  if (last && last.size === h.size && last.root === h.root) {
    if (keep && h.time > last.time) ls('log', h);
    return;
  }
  if (last) {
    const [a, b] = last.size <= h.size ? [last, h] : [h, last];
    let good = a.size === b.size ? false : provesGrowth(a.size, b.size, a === last && grow ? grow : await askGrowth(a.size, b.size), bytes(a.root), bytes(b.root));
    // Another request may have moved us on meanwhile: ask for exactly these two.
    if (!good && a.size !== b.size) good = provesGrowth(a.size, b.size, await askGrowth(a.size, b.size), bytes(a.root), bytes(b.root));
    if (!good) throw caught(last, h);
  }
  if (!keep) { if (!last || last.size !== h.size) later(h); return; }
  const now = ls('log');
  if (!now || now.size < h.size) ls('log', h);
}

// Heads that we have seen and not compared with ours yet: [{ h, since }].
const open = () => { const o = ls('logOpen'); return Array.isArray(o) ? o : o ? [o] : []; };
function later(h) {
  if (!open().some((o) => o.h.root === h.root)) ls('logOpen', [...open(), { h, since: Math.floor(Date.now() / 1000) }].slice(-MOST_OPEN));
}

function signed(p) {
  const h = parseHead(p.head);
  if (!h || !signedByRelay(h, p.sig) || !signedByWitness(p.head, p.co)) return null;
  h.sig = p.sig;
  return h;
}
const tooOld = (h) => Math.floor(Date.now() / 1000) - h.time > OLD_S && relayTime() - h.time > OLD_S;

const dayOf = (t) => Math.floor(t / 86400);
let day = null;
/** The head of the day. Resolves the last one we have, or null. */
export function today() {
  const last = ls('log');
  if (last && dayOf(last.time) >= dayOf(relayTime())) return Promise.resolve(last);
  if (!day) {
    const p = (async () => {
      try {
        const r = await mix.request('GET', '/log/day?since=' + (last ? last.size : 0), null, { wait: 20000 });
        const x = r.status === 200 ? JSON.parse(r.text) : null, h = x && signed(x);
        if (h && !tooOld(h)) await follow(h, last ? x.grow.map(bytes) : null);
      } catch (e) {}
      return ls('log');
    })();
    day = p;
    p.then(() => setTimeout(() => { if (day === p) day = null; }, DAY_AGAIN_MS));
  }
  return day;
}

// ============ PEOPLE ============

const fp = (pubB64) => b64(sha256(bytes(pubB64)).slice(0, 12));

/** Has the key of this id been proven to stand in the log? It can't change after that. */
export const isProven = (id, pubB64) => (ls('logOk') || {})[id] === fp(pubB64);
function proven(id, pubB64) {
  const all = ls('logOk') || {};
  all[id] = fp(pubB64);
  ls('logOk', all);
}

const asking = {};

/**
 * 'ok'      this id has this key, in a log a witness has signed
 * 'bad'     it does not: do not use the key
 * 'missing' the relay says the id is not in the log: do not use the key either
 * 'later'   could not find out now (no network, no witness)
 */
export function checkKey(id, pubB64, opts) {
  if (isProven(id, pubB64)) return Promise.resolve('ok');
  const k = id + '|' + pubB64;
  if (!asking[k]) asking[k] = prove(id, pubB64, opts).finally(() => { delete asking[k]; });
  return asking[k];
}

/** Our own: { status, p: the proof, grow }. */
async function ownProof(id, last, { prio = 0, wait = 20000, cls } = {}) {
  const r = await side.request('GET', '/log/proof?id=' + encodeURIComponent(id) + '&since=' + (last ? last.size : 0), null, { prio, wait, cls });
  const p = r.status === 200 ? JSON.parse(r.text) : null;
  return { status: r.status, p, grow: p && last ? p.grow : null };
}
/** Somebody else's. The relay does not hear whose. */
async function theirProof(id, last) {
  const { info, proof, day, grow } = await findPerson(id, false);
  if (!info) return { status: 404 };
  return { status: proof ? 200 : 503, p: proof, grow: grow && last && day.head === textOf(last) ? grow : null };
}

const looksGood = (p) => !!p && Number.isSafeInteger(p.index) && Array.isArray(p.path) && p.path.length < 60 && p.path.every((x) => typeof x === 'string' && x.length === 44)
  && typeof p.head === 'string' && p.head.length < 300 && typeof p.sig === 'string' && !!p.co && typeof p.co === 'object';
const stands = (id, pubB64, p, h) => provesEntry(leafOf(id, pubB64), p.index, h.size, p.path.map(bytes), bytes(h.root));

async function prove(id, pubB64, opts) {
  try {
    // Whoever has no head at all is new here: first that of the day, as everyone.
    const last = ls('log') || await today();
    const { status, p, grow } = await (id === ls('myId') ? ownProof : theirProof)(id, last, opts);
    if (status === 404) return 'missing';
    if (status !== 200) return 'later';
    const h = looksGood(p) && signed(p);
    if (!h || tooOld(h)) return 'later';
    if (!stands(id, pubB64, p, h)) return 'bad';
    // Is it the head of the day? Else someone who is new here today.
    await follow(h, grow ? grow.map(bytes) : null, false);
    noteProof(id, p);
    proven(id, pubB64);
    return 'ok';
  } catch (e) {
    return e.code === 'bad' ? 'bad' : 'later';
  }
}

// The proof itself, for others who have to know that person (cards.js).
const PROOFS = 'proof:';
function noteProof(id, { index, path, head, sig, co }) {
  const w = at.witnesses.filter((x) => co[x]);
  ls(PROOFS + id, { index, path, head, sig, co: Object.fromEntries(w.map((x) => [x, co[x]])) });
  const ids = ls('proofIds') || [];
  if (!ids.includes(id)) ls('proofIds', [...ids, id]);
}
export const proofOf = (id) => ls(PROOFS + id) || null;
/** The same, but asks if we have none. Null: there is no good one. */
export async function proofFor(id, pubB64) {
  return proofOf(id) || (await prove(id, pubB64, { wait: 20000 }) === 'ok' ? proofOf(id) : null);
}
export function sweepProofs(keep) {
  const ids = ls('proofIds') || [], left = ids.filter(keep);
  if (left.length === ids.length) return;
  for (const id of ids) if (!left.includes(id)) ls(PROOFS + id, null);
  ls('proofIds', left);
}

/**
 * The same as checkKey with a proof that somebody gave us. The relay is not
 * asked, so it does not get to know that we care. 'later': no good to us, a
 * witness we do not know, or none at all.
 */
export function checkProof(id, pubB64, p) {
  if (isProven(id, pubB64)) return 'ok';
  try {
    const h = looksGood(p) && signed(p);
    if (!h) return 'later';
    if (!stands(id, pubB64, p, h)) return 'bad';
    const last = ls('log');
    if (last && last.size === h.size && last.root !== h.root) { caught(last, h); return 'bad'; }
    noteProof(id, p);
    proven(id, pubB64);
    return 'ok';
  } catch (e) { return 'later'; }
}

/**
 * Our own entry, and that the log still holds what it held before. 'bad':
 * someone shows others a wrong key for us. 'silent': no proof for a week.
 */
export async function checkSelf(id, pubB64) {
  const all = ls('logOk') || {};
  delete all[id];
  ls('logOk', all);
  await today();
  const r = await checkKey(id, pubB64, { prio: 1, wait: 60000 });
  const now = Math.floor(Date.now() / 1000);
  if (r === 'ok' || !ls('logSeen')) ls('logSeen', now);
  if (r === 'later' && now - ls('logSeen') > SILENT_S) return 'silent';
  const last = ls('log');
  // One that is newer than the head of the day has to wait for the next.
  // eslint-disable-next-line no-await-in-loop
  for (const o of open()) if (last && o.h.size <= last.size) await compare(o.h);
  if (alarm()) return 'bad';
  return open().some((o) => now - o.since > SILENT_S) ? 'silent' : r;
}

// ============ WHAT OTHERS SEE ============

/** The head of the day, for the envelope of our messages. Always equally long. */
export function headForOthers() {
  const h = ls('log');
  return h && h.sig ? [String(h.size).padStart(10, '0'), h.root, h.time, h.sig].join('.') : '';
}

const lookedAt = {};

/** Someone's newest head, out of a message from them. The relay's signature on it is what counts. */
export async function headFromOthers(id, field) {
  if (!field || alarm()) return;
  const [size, root, time, sig] = field.split('.');
  const h = { size: Number(size), root, time: Number(time), sig };
  const last = await today();
  if (!last || (last.size === h.size && last.root === h.root)) return;
  if (h.size !== last.size && Date.now() - (lookedAt[id] || 0) < GOSSIP_MS) return;
  if (!signedByRelay(h, sig)) return;
  lookedAt[id] = Date.now();
  if (!await compare(h)) delete lookedAt[id];
}

/**
 * Can this head and ours both be true? The relay has to show it. When it does
 * not answer we remember the head and ask again (checkSelf): a relay that has
 * two logs would rather stay silent.
 */
async function compare(h) {
  const last = ls('log');
  if (!last) return true;
  const [a, b] = last.size <= h.size ? [last, h] : [h, last];
  try {
    if (a.root !== b.root && (a.size === b.size || !provesGrowth(a.size, b.size, await askGrowth(a.size, b.size), bytes(a.root), bytes(b.root)))) caught(last, h);
  } catch (e) { later(h); return false; }
  const left = open().filter((o) => o.h.root !== h.root);
  if (left.length !== open().length) ls('logOpen', left);
  return true;
}

/** Wipe: nothing of the old identity's log. */
export function resetLog() { for (const id of Object.keys(lookedAt)) delete lookedAt[id]; day = null; sweepProofs(() => false); }
