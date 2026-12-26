/**
 * Tickets: the right to send one message (or one part of a photo) to someone
 * whose delivery key we don't have, without saying who we are.
 *
 * We make a random number, hide it, and the relay signs it without seeing it
 * (blind RSA, RFC 9474, SHA-384 with a 48 byte salt). We take the hiding away
 * and have a signed number the relay has never seen: it can tell the ticket is
 * good, not who got it. Every id gets a limited number a day, so nobody can
 * flood strangers.
 *
 * They are fetched ahead of time, so that using one does not follow right
 * after asking for one.
 */
import { sha256 } from '@noble/hashes/sha256';
import { sha384 } from '@noble/hashes/sha512';
import { b64, unb64 } from '../utils/helpers';
import { ls } from './storage';
import { NOW, ask, relayKeys, relayTime, sleep } from './mix';
import { signWithIdentity, randomBytes } from './crypto';

const AT_ONCE = 20;
const FEW = 12;

const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const toInt = (b) => BigInt('0x' + hex(b));
function toBytes(n, len) {
  const h = n.toString(16).padStart(len * 2, '0');
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}
function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

function powE(x, n) {
  let r = x;
  for (let i = 0; i < 16; i++) r = (r * r) % n;
  return (r * x) % n; // 65537 = 2^16 + 1
}
export function inverse(a, n) {
  let [r0, r1, s0, s1] = [n, a % n, BigInt(0), BigInt(1)];
  while (r1) {
    const q = r0 / r1;
    [r0, r1] = [r1, r0 - q * r1];
    [s0, s1] = [s1, s0 - q * s1];
  }
  if (r0 !== BigInt(1)) throw new Error('no inverse');
  return s0 < 0 ? s0 + n : s0;
}

function mgf(seed, len) {
  const out = [];
  for (let i = 0; i * 48 < len; i++) out.push(sha384(concat(seed, new Uint8Array([0, 0, 0, i]))));
  return concat(...out).slice(0, len);
}

/** EMSA-PSS for a 2048 bit key. */
export function pssEncode(number, salt) {
  const h = sha384(concat(new Uint8Array(8), sha384(number), salt));
  const db = new Uint8Array(256 - 48 - 1);
  db[db.length - salt.length - 1] = 1;
  db.set(salt, db.length - salt.length);
  const mask = mgf(h, db.length);
  for (let i = 0; i < db.length; i++) db[i] ^= mask[i];
  db[0] &= 0x7f;
  return concat(db, h, new Uint8Array([0xbc]));
}
function pssGood(number, em) {
  if (em[255] !== 0xbc || em[0] & 0x80) return false;
  const h = em.slice(207, 255);
  const db = em.slice(0, 207);
  const mask = mgf(h, 207);
  for (let i = 0; i < 207; i++) db[i] ^= mask[i];
  db[0] &= 0x7f;
  for (let i = 0; i < 158; i++) if (db[i]) return false;
  if (db[158] !== 1) return false;
  return hex(sha384(concat(new Uint8Array(8), sha384(number), db.slice(159)))) === hex(h);
}

let fetching = null;

async function fetchTickets(myId, call) {
  const keys = await relayKeys();
  const n = toInt(unb64(keys.ticket));
  const made = [];
  for (let i = 0; i < AT_ONCE; i++) {
    const number = randomBytes(32);
    const m = toInt(pssEncode(number, randomBytes(48)));
    const r = toInt(randomBytes(264)) % n; // 64 bits more than needed: evenly spread
    made.push({ number, r, blinded: toBytes((m * powE(r, n)) % n, 256) });
    // eslint-disable-next-line no-await-in-loop
    if (i % 4 === 3) await sleep(0); // let the screen breathe
  }
  const ts = relayTime();
  const all = hex(sha256(concat(...made.map((x) => x.blinded))));
  const res = await ask('POST', '/tickets', {
    user_id: myId, key_id: keys.id, blinded: made.map((x) => b64(x.blinded)), ts,
    sig: signWithIdentity(['offline-tickets-v1', myId, keys.id, all, ts].join('|')),
  }, { own: true, ...(call ? { cls: NOW, wait: 8000 } : { prio: 1, wait: 60000 }) });
  // One inverse for all of them, the expensive part.
  const before = [BigInt(1)];
  for (const x of made) before.push((before[before.length - 1] * x.r) % n);
  let inv = inverse(before[made.length], n);
  const id = new Uint8Array([(keys.id >>> 24) & 255, (keys.id >>> 16) & 255, (keys.id >>> 8) & 255, keys.id & 255]);
  const good = [];
  for (let i = made.length - 1; i >= 0; i--) {
    const rInv = (inv * before[i]) % n;
    inv = (inv * made[i].r) % n;
    const s = (toInt(unb64(res.signed[i])) * rInv) % n;
    if (pssGood(made[i].number, toBytes(powE(s, n), 256))) good.push(b64(concat(id, made[i].number, toBytes(s, 256))));
    // eslint-disable-next-line no-await-in-loop
    if (i % 4 === 0) await sleep(0);
  }
  const have = stock();
  ls('tickets', { id: keys.id, until: keys.until, list: [...have, ...good] });
}

function stock() {
  const t = ls('tickets');
  // Good for as long as the relay keeps the key: a day past its week.
  return t && Array.isArray(t.list) && relayTime() < t.until + 86400 ? t.list : [];
}

export const ticketsLeft = () => stock().length;
export const outOfTickets = () => !stock().length;

/**
 * Keep some ready. Our id stands on this request. So it comes once a day
 * (daily.js) and not after we have used one, only when there is none left.
 */
export function stockTickets(myId, call = false) {
  const t = ls('tickets');
  if (stock().length >= FEW && relayTime() < t.until) return Promise.resolve();
  if (!fetching) fetching = fetchTickets(myId, call).finally(() => { fetching = null; });
  return fetching;
}

let refused = 0;
/** Did the relay take it? Refused twice in a row: it has other keys now, and none of ours is good. */
export function ticketWas(good) {
  refused = good ? 0 : refused + 1;
  if (refused < 2) return;
  refused = 0;
  ls('tickets', null);
}

/** One ticket, or throws. call: someone waits for it to ring. */
export async function takeTicket(myId, call = false) {
  // To a new group many are needed at once, and each time only so many come:
  // whoever got none waits for the next ones.
  // eslint-disable-next-line no-await-in-loop
  for (let i = 0; !stock().length && i < 8; i++) await stockTickets(myId, call);
  const list = stock();
  const one = list.shift();
  if (!one) throw Object.assign(new Error('no ticket'), { code: 'ticket' });
  ls('tickets', { ...ls('tickets'), list });
  return one;
}

