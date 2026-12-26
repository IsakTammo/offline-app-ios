/**
 * Stamps: the right to put one message or one piece of a picture on the relay
 * (drops.js), without a trace of who got it (server/stamps.go).
 *
 * We make random numbers, turn each into a point of the curve P-256 and
 * multiply it with a secret of our own. For one ticket the relay multiplies
 * 400 of them with its key of the day. We take our secrets away again. When a
 * stamp is used the relay sees that it is good, not when it was given out or
 * together with which others.
 *
 * It could try to know us again by using another key for us than for the rest.
 * But it does not know who asks, and among the numbers there is always one we
 * have had the answer to before: if that is another now, we use none of them.
 */
import { sha256 } from '@noble/hashes/sha256';
import { b64, unb64 } from '../utils/helpers';
import { ls } from './storage';
import mix, { relayTime } from './mix';
import { call } from './vault';
import { randomBytes } from './crypto';
import { inverse, takeTicket, ticketWas } from './tickets';

const AT_ONCE = 400;
const FEW = 120;               // fetch more when so few are left
const AGAIN_MS = [500, 1000, 2500, 5000];
const ORDER = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');
export const STAMP = 38;

const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const toInt = (b) => BigInt('0x' + hex(b));
const toBytes = (n) => Uint8Array.from(n.toString(16).padStart(64, '0').match(/../g), (x) => parseInt(x, 16));
function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
const today = () => Math.floor(relayTime() / 86400) & 0xffff;

let stock = null;   // [{ of, day, list: [b64 of number and proof], used }]
let fetching = null;
let failedAt = 0;
let failed = 0;      // times in a row
let myId = null;

function all() {
  if (!stock) stock = (ls('stamps') || []).map((s, i) => ({ ...s, used: Number((ls('stampsUsed') || [])[i]) || 0 }));
  const d = today();
  const good = stock.filter((s) => (s.day === d || s.day === d - 1) && s.used < s.list.length);
  if (good.length !== stock.length) { stock = good; keep(); }
  return stock;
}
// The list is long: only how far we are is written each time.
const keepUsed = () => ls('stampsUsed', stock.map((s) => s.used));
function keep() { ls('stamps', stock.map(({ of, day, list }) => ({ of, day, list }))); keepUsed(); }

export const stampsLeft = () => all().reduce((n, s) => n + s.list.length - s.used, 0);

/** One stamp, as bytes, or null. */
export function takeStamp() {
  const s = all()[0];
  let one = null;
  if (s) {
    one = concat(unb64(s.of), new Uint8Array(unb64(s.list[s.used])));
    s.used += 1;
    keepUsed(); // each time: one that is used twice tells the relay that both came from the same phone
  }
  stockStamps();
  return one;
}
let refused = 0;
/**
 * What the relay said about one (or several from one batch). Refused twice in a
 * row: it has other keys than when it gave them out, so none of them is good.
 */
export function stampWas(good, stamps) {
  refused = good ? 0 : refused + 1;
  if (refused < 2) return;
  refused = 0;
  const of = b64(stamps.slice(0, 6));
  stock = all().filter((s) => s.of !== of);
  keep();
  stockStamps();
}
/** So many at once, or null. */
export const takeStamps = (n) => {
  if (stampsLeft() < n) { stockStamps(); return null; }
  return concat(...[...Array(n)].map(takeStamp));
};

async function fetchStamps() {
  const test = ls('stampTest'); // { of, t, x }: a number we know the answer to
  const ts = [...Array(AT_ONCE)].map(() => randomBytes(16));
  const place = Math.floor(Math.random() * AT_ONCE);
  if (test) ts[place] = new Uint8Array(unb64(test.t));
  const rs = ts.map(() => toInt(randomBytes(40)) % (ORDER - BigInt(1)) + BigInt(1)); // 64 bits more than needed: evenly spread
  const ticket = new Uint8Array(unb64(await takeTicket(myId)));
  const points = call('stamp.points', { t: ts.map(b64), r: rs.map((r) => b64(toBytes(r))) }).x;
  const res = await mix.request('POST', '/stamps', null, { data: concat(ticket, ...points.map((x) => new Uint8Array(unb64(x)))), raw: true, wait: 30000 });
  if (res.status === 200 || res.status === 403) ticketWas(res.status === 200);
  if (res.status !== 200) throw new Error('stamps ' + res.status);
  const got = res.data;
  if (got.length !== 6 + 32 * AT_ONCE) throw new Error('bad stamps');
  // One inverse for all of them, the expensive part.
  const before = [BigInt(1)];
  for (const r of rs) before.push((before[before.length - 1] * r) % ORDER);
  let inv = inverse(before[rs.length], ORDER);
  const back = [];
  for (let i = rs.length - 1; i >= 0; i--) {
    back[i] = (inv * before[i]) % ORDER;
    inv = (inv * rs[i]) % ORDER;
  }
  const xs = call('stamp.times', { x: ts.map((_, i) => b64(got.slice(6 + 32 * i, 38 + 32 * i))), r: back.map((r) => b64(toBytes(r))) }).x;
  const of = b64(got.slice(0, 6));
  if (test && test.of === of && test.x !== xs[place]) throw new Error('the relay used another key for us');
  if (!test || test.of !== of) ls('stampTest', { of, t: b64(ts[place]), x: xs[place] });
  const list = [];
  ts.forEach((t, i) => {
    if (i === place) return; // never used as a stamp
    const proof = sha256(concat(new TextEncoder().encode('offline-stamp-v1|'), t, new Uint8Array(unb64(xs[i])))).slice(0, 16);
    list.push(b64(concat(t, proof)));
  });
  all();
  refused = 0;
  stock.push({ of, day: (got[4] << 8) | got[5], list, used: 0 });
  keep();
}

/** Keep some ready. id: once, when we have signed in. */
export function stockStamps(id) {
  if (id) myId = id;
  if (!myId || fetching || stampsLeft() >= FEW || (failed && Date.now() - failedAt < AGAIN_MS[Math.min(failed, AGAIN_MS.length) - 1])) return;
  fetching = fetchStamps().then(() => { failed = 0; }, () => { failedAt = Date.now(); failed += 1; }).then(() => { fetching = null; });
}

export function reset() { stock = null; failed = 0; myId = null; }
