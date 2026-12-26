/**
 * FINDING SOMEONE by their id, without saying whom. If we asked the relay for
 * one person it would see that right after it a first message leaves, and know
 * for whom. So we ask for a whole crowd, a hundred people or more whose ids
 * begin alike (by a hash), and take the one we want out of it. As long as there
 * are few people in all, the crowd is everybody. See people.go in the server.
 *
 * What we get is locked with a key made from each id: of all the others we learn
 * nothing. Everything a first message needs stands in it: their key and the
 * proof that it is theirs (keylog.js), their prekeys, and where they are woken.
 * That they have signed too: if the relay could write in there what it likes, it
 * could send everybody's wake-up to a gate it works with, under a name that
 * tells whom it is for.
 *
 *   The relay sees that somebody looks for one of so many. Not who asks.
 *
 * It says itself how big a crowd is, signed and the same for everyone. It could
 * say a small one. So we take no less than what the key log allows, which
 * holds everyone and is signed by a witness, and never again one that small. (A
 * relay that fills the crowd with people who do not exist is not noticed.)
 */
import { sha256 } from '@noble/hashes/sha256';
import { b64, unb64 } from '../utils/helpers';
import { ls } from './storage';
import { call } from './vault';
import { bigBytes, relayKeys } from './mix';
import { verifySignature } from './crypto';

const LEAST = 128, BITS = 16;    // as in people.go
const LABEL = 'offline-people-v1';
const TAG = 8, KEM = 1184, HASH = 32;
const GOOD_MS = 60000;           // the key and the proof are asked for one after the other

const utf8 = (s) => new TextEncoder().encode(s);
const text = (b) => { let s = ''; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return s; };
const fail = (why) => Object.assign(new Error(why), { code: 'network' });

const last = new Map(); // id -> { at, p }

/** What somebody signs about where strangers wake them. */
export const wayMessage = (id, gate, wid, ts) => ['offline-way-v1', id, gate, wid, ts].join('|');
function signedWay(p, id) {
  try { return Number.isInteger(p.wt) && verifySignature(p.k, wayMessage(id, p.g, p.w, p.wt), p.wq); } catch (e) { return false; }
}

/** How many bits of the hash we say. */
function howMany(keys) {
  const log = ls('log'), all = log && log.size > 0 ? log.size : 0;
  const most = ls('crowdMost');
  return Math.max(0, Math.min(Number(keys.crowd) || 0, BITS, Math.floor(Math.log2(Math.max(1, all / LEAST))), most === null || most === undefined ? BITS : most));
}

/** The first n bits of the hash, and nothing after them. */
export function beginning(tag, n) {
  const all = (tag[0] << 8) | tag[1];
  return (n ? (all >> (BITS - n)) << (BITS - n) : 0).toString(16).padStart(4, '0');
}

async function ask(id) {
  const tag = sha256(utf8('offline-people-tag|' + id)).slice(0, TAG);
  let n = howMany(await relayKeys());
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const r = await bigBytes('GET', '/people?p=' + beginning(tag, n) + '&n=' + n, {});
    if (r.status === 409 && n > 0) { n -= 1; continue; } // there are fewer people now
    if (r.status !== 200 || !r.data) throw fail('no answer');
    return read(id, tag, n, new Uint8Array(unb64(r.data)));
  }
}

function read(id, tag, n, all) {
  const end = all.indexOf(10), about = JSON.parse(text(all.subarray(0, end)));
  const { size, heads, grow } = about, many = (all.length - end - 1) / size;
  if (!(size > TAG + KEM) || !Number.isInteger(many) || !Array.isArray(heads) || !Array.isArray(grow)) throw fail('a false answer');
  if (n > 0 && many < LEAST / 2) ls('crowdMost', n - 1);
  for (let at = end + 1; at < all.length; at += size) {
    if (!tag.every((x, i) => all[at + i] === x)) continue;
    const key = b64(sha256(utf8('offline-people-key|' + id)));
    const plain = new Uint8Array(unb64(call('box.open', { key, data: b64(all.subarray(at + TAG, at + size)), aad: LABEL }).data));
    const len = plain[0] * 256 + plain[1], p = JSON.parse(text(plain.subarray(2, 2 + len)));
    let o = 2 + len;
    const path = [];
    for (let k = plain[o++]; k > 0; k--, o += HASH) path.push(b64(plain.subarray(o, o + HASH)));
    const info = {
      user_id: id, identity_key: p.k,
      ...(p.s ? { spk_id: p.sn, spk: p.s, kem_id: p.kn, kem: b64(plain.subarray(o, o + KEM)), keys_ts: p.t, keys_sig: p.q } : {}),
      ...(p.g && p.w && signedWay(p, id) ? { gate: p.g, wid: p.w, way_ts: p.wt } : { gate: 0, wid: '' }),
    };
    return { info, proof: heads[p.h] ? { index: p.i, path, ...heads[p.h] } : null, day: heads[0], grow: p.h > 0 ? grow : null };
  }
  return { info: null };
}

/**
 * { info, proof, day, grow }: what stands there about them (info: null when
 * there is no such person), the proof out of the key log, the head of the day
 * and how the one of the proof grew out of it. Throws 'network'. fresh: not
 * what we found a moment ago.
 */
export function findPerson(id, fresh = true) {
  const x = last.get(id);
  if (x && !fresh && Date.now() - x.at < GOOD_MS) return x.p;
  const one = { at: Date.now(), p: ask(id) };
  last.set(id, one);
  one.p.then(() => setTimeout(() => { if (last.get(id) === one) last.delete(id); }, GOOD_MS), () => { if (last.get(id) === one) last.delete(id); });
  return one.p;
}

export function reset() { last.clear(); }
