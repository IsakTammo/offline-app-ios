/**
 * TO ONE PERSON, WITHOUT THEIR ID. If a packet had somebody's id on it, the relay
 * would see who gets one a moment after whom, and that says in time who writes to
 * whom. So nothing goes to anybody that way, not even the first message to
 * someone new (see HELLO). Only what goes to an older app has an id on it.
 *
 * Each of us has a line to each of the others. Whatever we send, a message, a
 * call or a word between the apps, is sealed as always, then once more so that
 * it looks like any other piece, and put on the relay (drops.js) at an address
 * that only the two of us can work out: it comes from the key we share for the
 * board, the name of the line and a number that goes up by one each time. In
 * the same packet goes a mark for the board (board.js) that only they know
 * again. They see it when they have the app open, or the next time they open
 * it, and fetch the piece without saying who they are.
 *
 *   The relay sees that a piece came and that somebody fetched it.
 *   If they do not have the app open their gate wakes them, see wake.js.
 *
 * Address, mark and the outer key hide the envelope, they do not protect it:
 * that is what the envelope is for.
 *
 * Every envelope says which line we write on and how far we are (gates.js), so
 * whoever gets one can find what is missing.
 */
import { hmac } from '@noble/hashes/hmac';
import { sha256 } from '@noble/hashes/sha256';
import { b64, unb64 } from '../utils/helpers';
import { ls } from './storage';
import { findHellos, knowMarks, makeHello, makeMarks, mediaOpen, mediaSeal, randomBytes } from './crypto';
import mix from './mix';
import board from './board';
import outbox from './outbox';
import { newLine, ourWay } from './gates';
import { canWake, toStranger, wake } from './wake';
import { PIECE, canDrop, dropGone, getNow, putNow } from './drops';

const AHEAD = 24;                      // numbers of someone that we look out for
const HEAD = 5, ROOM = PIECE - HEAD;   // size(2) part(1) parts(1) flags(1), then the envelope
const PARTS = 24;                      // of a very long one
const PUT_MS = 25000;                  // it does not get to the relay, and is no message from the outbox
const LATE_MS = 4000;                  // they said that they are here, and no answer: wake them after all
const LOST = 5, MISSING = 200;         // so often we ask for one that is not there, and so many at the most
const LOOK_MS = 60000;
const FOLLOW_MS = 12000;               // a call: look for what comes next without waiting for the board
const HINT_FAR = 600;                  // a call can be so much further on than we know
const CALL = 1;
const LABEL = 'offline-line-v2';
const INTRO = '!"#$%&*+';              // the ones we were introduced on: one for each group we are both in
const WAYS = ['<', '>', ...INTRO];     // their own line, the one for whoever has no key of ours, and those
const INTRO_AHEAD = 12, HOLES = 4, INTRO_MS = 3 * 86400 * 1000;
const STRANGER = '+';                  // the name of someone who said hello begins so, until we have read what they write
const STRANGERS = 200, STRANGER_MS = 30 * 86400 * 1000; // so many of those at the most, and for so long
const PLACE = ['a0', 'a1', 'k0', 'k1', 'k2', 'k3', 'm'];

let on = null;            // see configurePairLine
/*
 * g     the name of our line. A new phone has another one.
 * out   { [id]: number of the next one }
 * back  { [id]: [name of their line, number] }: to those who do not have our key yet
 * seen  { [id]: { g, t: when they said so, n: number of the next one, miss: [[number, tries]], b } }
 *       b: how the line is called that we answer on as long as they do not have our key
 * from  { [id]: { n, miss, b } }: from those who do not have our key yet
 * intro { [id]: { l: [{ s: secret, w: 1 when we know that they have it too, out: number of the next one, n, miss,
 *         h: 1 when it came with a hello }], t: since when we need them no more } }
 * hello { [id]: { s: secret, out: number of the next one, e: the hello, until it is on the board } }: to those who do not know us
 */
let state = null;
const looked = new Map(); // way id -> { g, from: a number, marks: of that and the next }: what we wait for
const busy = new Map();   // way|id|line|number: being fetched -> did its mark come meanwhile
const parts = new Map();  // way|id|line|number of the first -> parts of a long one
let waits = [];           // { to, id, line: [], timer }
let timer = null, saving = null;

const kept = () => {
  if (!state) {
    const v = ls('pairLine');
    state = { intro: {}, hello: {}, ...(v && v.g ? v : { g: newLine(), out: {}, back: {}, seen: {}, from: {} }) };
    if (!v || !v.g) ls('pairLine', state);
  }
  return state;
};
const save = () => { clearTimeout(saving); saving = null; if (state) ls('pairLine', state); };
const keep = () => { if (!saving) saving = setTimeout(save, 50); };

const text = (g, n, what) => ['line', g, n, what].join('|');
const back = (t) => 'back|' + t;
function join(marks) {
  const out = new Uint8Array(8 * marks.length);
  marks.forEach((m, i) => out.set(new Uint8Array(unb64(m)), 8 * i));
  return out;
}
/** Where it is, what it is locked with, and the mark. marks(texts): see below. */
function placeOf(marks, g, n) {
  const m = marks(PLACE.map((x) => text(g, n, x)));
  if (m.length !== PLACE.length) throw new Error('no key for the board');
  return { address: join(m.slice(0, 2)), key: b64(join(m.slice(2, 6))), mark: m[6] };
}

// ---- introduced ----

/*
 * In a group of people who do not know each other nobody has a key of the
 * others for the board. The secret that came with their cards (cards.js) does
 * until then. All the group knows it. So the others could see that these two
 * have begun to write to each other, and that is all: what goes there is sealed
 * as always, and it is only used for the first word.
 */
function introMarks(s, from, to, texts) {
  const k = new Uint8Array(unb64(s));
  return texts.map((t) => b64(hmac(sha256, k, new TextEncoder().encode('offline-intro-v1|' + from + '|' + to + '|' + t)).slice(0, 8)));
}
/**
 * s: the secret of a group that we are both in. We look for what they write
 * with each one we have, and write only when we know that they have it too:
 * it can have reached one of us and not the other.
 */
export function introduce(id, s, write) {
  const { intro } = kept();
  if (board.knows(id)) return;
  const i = intro[id] || (intro[id] = { l: [] });
  let k = i.l.findIndex((x) => x.s === s);
  const isNew = k < 0;
  if (isNew) {
    if (i.l.length >= INTRO.length) return;
    k = i.l.push({ s, w: 0, out: 0, n: 0, miss: [] }) - 1;
  }
  if (write) i.l[k].w = 1;
  save();
  if (isNew && on && on.may(id)) begin(INTRO[k], id);
}
/** What is there already? Were they faster, then the mark has gone by. */
async function begin(way, id) {
  const key = way + id, no = ++begins;
  if (id[0] === STRANGER) order.set(id, no);
  begun.set(key, no);
  try { await readAll(way, id); } finally { if (begun.get(key) === no) begun.delete(key); }
}
async function readAll(way, id) {
  lookOut(way, id);
  // Marks may take us further meanwhile.
  for (let k = 0, holes = 0; k < MISSING; k++) {
    const l = lineFrom(way, id);
    if (!l) return;
    // After a hello: their app may have died with the first ones still in it,
    // and the marks of those after that went by before we knew about them.
    if (await fetchOne(way, id, 'i', l.s.n + holes, { once: true })) holes = 0; // eslint-disable-line no-await-in-loop
    else if ((holes += 1) >= (l.s.h ? HOLES : 1)) return;
  }
}
/** Do we want anything from them? Of a stranger we only know that when we have read it. */
const may = (id) => id[0] === STRANGER || on.may(id);
const introTo = (id) => { const i = kept().intro[id]; return (i && i.l.find((x) => x.w)) || null; };
export const introduced = (id) => !!introTo(id);
/** No answer for days, and they have not got to know us yet: not that way any more. */
export function giveUp(id) {
  const st = kept();
  if (board.knows(id) || !(introTo(id) || st.hello[id])) return false;
  for (const x of st.intro[id] ? st.intro[id].l : []) x.w = 0;
  delete st.hello[id];
  save();
  return true;
}

// ---- hello ----

/*
 * To someone who does not know us, and nobody has introduced us. We have their
 * prekey (lookup.js). A HELLO goes on the board, among the marks that are kept:
 * a new public key, and together with that prekey it gives a secret that only
 * the two of us have (cryptoCore.js). With it there is a line for what we write
 * until they answer. Every phone tries every hello, and one of them finds that
 * it is for them. From then on it is an introduction like any other.
 *
 *   The relay sees that somebody says hello. Not who, and not to whom.
 *
 * Who it is from stands in the envelope and nowhere else. So the line has no
 * name of ours in it, and they keep it under a name that means nothing until
 * they have opened one.
 */
/** spk: their prekey. From now on there is a line to them. */
export function sayHello(id, spk) {
  if (!on || !spk || lineTo(id)) return;
  const { hello, s } = makeHello(spk);
  kept().hello[id] = { s, out: 0, e: hello };
  save();
}
const saying = new Map(); // id -> what we know is needed when it is there: { wake }
const met = new Map();    // who a stranger turned out to be: [way, id]. Something may be on its way still.
/** The hello itself, once. The notification goes with it: one ticket for both. */
function putHello(id, { kind = '', hint = '', silent = false } = {}) {
  const h = kept().hello[id];
  if (!h || !h.e) return;
  if (saying.has(id)) { if (!silent) saying.get(id).wake = true; return; }
  const me = { wake: false };
  saying.set(id, me);
  toStranger(id, { hello: h.e, kind, hint, silent }).catch(() => false).then((there) => {
    saying.delete(id);
    if (!there || state === null || kept().hello[id] !== h) return; // look() comes back to it
    h.e = null;
    save();
    if (me.wake && silent) wake([id]).catch(() => {});
  });
}
/** These stood on the board. Which are for us? */
function heardHellos(list) {
  if (!on) return;
  let found = [];
  try { found = findHellos(list); } catch (e) {}
  const { intro } = kept();
  for (const { s } of found) {
    if (Object.values(intro).some((i) => i.l.some((x) => x.s === s))) continue; // shown to us again
    const id = STRANGER + s.slice(0, 16), all = Object.keys(intro).filter((x) => x[0] === STRANGER);
    if (all.length >= STRANGERS) dropStranger(all.reduce((a, b) => (intro[a].at <= intro[b].at ? a : b)));
    intro[id] = { l: [{ s, w: 0, out: 0, n: 0, miss: [], h: 1 }], at: Date.now() };
    save();
    begin(INTRO[0], id);
  }
}
function dropStranger(id) { order.delete(id); delete kept().intro[id]; for (const way of INTRO) forget(way + id); keep(); }
/** We have opened what a stranger wrote, and know who it is. */
export function metStranger(via, id) {
  const { intro } = kept(), i = intro[via];
  if (!i || via[0] !== STRANGER) return;
  dropStranger(via);
  if (!on || !on.may(id)) return;
  const to = intro[id] || (intro[id] = { l: [] });
  if (to.l.length >= INTRO.length) { // the oldest goes: the others move up
    for (const way of INTRO) forget(way + id);
    to.l.splice(Math.max(0, to.l.findIndex((x) => x.h)), 1);
  }
  delete to.t;
  const s = i.l[0], way = INTRO[to.l.push(s) - 1];
  met.set(via, [way, id]);
  for (const [key, all] of [...parts]) if (key.startsWith([INTRO[0], via, ''].join('|'))) { parts.delete(key); parts.set([way, id, ...key.split('|').slice(2)].join('|'), all); }
  save();
  for (const [n] of s.miss) if (!busy.has([INTRO[0], via, 'i', n].join('|'))) fetchOne(way, id, 'i', n);
  begin(way, id);
}

// ---- to them ----

/** The line we write to them on: { g, back, marks }, or null when they would not find it. */
function lineTo(to) {
  if (board.knows(to)) return { g: kept().g, back: false, marks: (t) => makeMarks(to, t) };
  const s = kept().seen[to], i = introTo(to);
  if (s && s.g && s.b && board.reaches(to)) return { g: s.g + '.' + s.b, back: true, marks: (t) => knowMarks(to, t.map(back)) };
  if (i) return { g: 'i', intro: i, marks: (t) => introMarks(i.s, on.me(), to, t) };
  const h = kept().hello[to];
  return h ? { g: 'i', intro: h, hello: true, marks: (t) => introMarks(h.s, STRANGER, to, t) } : null;
}
/** Do they not know yet who we are? Then our card goes along (cards.js). */
export const strangerTo = (id) => { const l = lineTo(id); return !l || !!l.hello; };

/** The number of the first of so many. */
function turn(to, l, many) {
  const st = kept();
  if (l.intro) { l.intro.out += many; save(); return l.intro.out - many; }
  const n = l.back ? (st.back[to] && st.back[to][0] === l.g ? st.back[to][1] : 0) : st.out[to] || 0;
  if (l.back) st.back[to] = [l.g, n + many]; else st.out[to] = n + many;
  save(); // before it leaves: no two may go to the same place, whatever happens to the app
  return n;
}
/**
 * The line for whoever does not have our key. After they change phone it is
 * another one: the new phone counts from the start again.
 */
function backFrom(id) {
  const { from } = kept();
  if (!from[id]) { from[id] = { n: 0, miss: [], b: newLine().slice(1) }; keep(); }
  return from[id];
}
/** What every envelope to them says about us, see gates.js. */
export function wayFor(to) {
  const { g, out, seen } = kept();
  return ourWay({ g, n: out[to] || 0 }, seen[to] ? seen[to].g : '-' + backFrom(to).b);
}

/** Can they be reached without their id? silent: nobody need be woken. */
export const canLine = (to, silent = false) => !!on && canDrop() && !!lineTo(to) && (silent || canWake(to));

/**
 * A sealed envelope to someone. Null: not this way. Else a promise: true once
 * it is on the relay, false when it was given up. id: the message in the
 * outbox, if it is there.
 *   call    a call is set up. kind: and it has to ring ('audio', ...).
 *   silent  nobody is woken for it
 */
export function sendLine(to, id, sealed, { call = false, kind = '', silent = false, hint = null } = {}) {
  if (!id) silent = true; // eslint-disable-line no-param-reassign
  if (!canLine(to, silent || (call && !kind))) return null;
  const many = Math.ceil(sealed.length / ROOM);
  if (many > PARTS) return null;
  // A message is not given up as long as the app runs. The next try would have
  // another number, and whoever reads it only looks so many numbers ahead.
  const l = lineTo(to), lines = [];
  let first = false;
  if (l.intro) board.startBack(to); // they answer with our key
  try {
    const n = turn(to, l, many);
    for (let i = 0; i < many; i++) {
      const { address, key, mark } = placeOf(l.marks, l.g, n + i);
      const piece = sealed.slice(i * ROOM, (i + 1) * ROOM), plain = randomBytes(PIECE);
      plain.set([piece.length >> 8, piece.length & 255, i, many, call ? CALL : 0]);
      for (let k = 0; k < piece.length; k++) plain[HEAD + k] = piece.charCodeAt(k); // no other letters in it
      lines.push(putNow({ address, data: new Uint8Array(unb64(mediaSeal(key, b64(plain), LABEL))), mark, call, ms: id && !call ? Infinity : PUT_MS }));
    }
    // It has to ring: at the same time, not after.
    const how = { kind, hint: kind && hint ? hint(nonceOf(l, n)) : '' };
    first = !!(l.hello && l.intro.e);
    if (first) putHello(to, { ...how, silent: !kind && (silent || call) });
    else if (kind) wake([to], how).catch(() => {});
  } catch (e) { for (const x of lines) x.stop(); return null; }
  const w = { to, id, at: Date.now(), silent: silent || call, stop: () => lines.forEach((x) => x.stop()) };
  waits.push(w);
  return Promise.all(lines.map((x) => x.there)).then((all) => {
    const there = all.every(Boolean);
    if (!waits.includes(w)) return there; // they have it, or it was deleted
    if (!there || silent || call || first) { end(w); return there; }
    if (board.saysSo(to)) w.timer = setTimeout(() => { end(w); wake([to]).catch(() => {}); }, LATE_MS);
    else { end(w); wake([to]).catch(() => {}); }
    return true;
  });
}
function end(w) { clearTimeout(w.timer); waits = waits.filter((x) => x !== w); }

/** They have left the app. What they have not confirmed has to wake them. */
export function onLeft(id) {
  let some = false;
  for (const w of waits) if (w.to === id && w.timer) { end(w); some = true; }
  if (some) wake([id]).catch(() => {});
}
/** It came. If they left at that very moment it was not on the screen: the phone has it, and they do not know. */
function confirmed(to, id) {
  for (const w of waits) {
    if (w.to !== to || w.id !== id) continue;
    end(w);
    if (!w.silent && board.leftSince(to, w.at)) wake([to]).catch(() => {});
  }
}
/** We leave: nothing can wait for a while now. */
function hurry() {
  const late = waits.filter((w) => w.timer);
  if (!late.length) return;
  late.forEach(end);
  wake([...new Set(late.map((w) => w.to))]).catch(() => {});
}

// ---- a call ----

// The push that rings carries a number of 12 bytes (see callHintFor in
// messages.js). It is made from the number of the offer on our line. So a phone
// that was woken knows where the offer is, and need not read the board first.
const HINT = ['h0', 'h1'];
const nonceOf = (l, n) => join(l.marks(HINT.map((x) => text(l.g, n, x)))).slice(0, 12);

/** We were woken for a call from this person. Resolves true when the offer was found. */
export async function findCall(id, nonce) {
  const want = b64(nonce);
  for (const way of WAYS) {
    const l = lineFrom(way, id);
    if (!l) continue;
    const from = Math.max(0, l.s.n - 20);
    for (let k = from; k < l.s.n + HINT_FAR; k += 100) {
      const list = [...Array(100).keys()].map((i) => k + i);
      const m = l.marks(list.flatMap((n) => HINT.map((x) => text(l.g, n, x))));
      const i = list.findIndex((_, j) => m.length && b64(join([m[2 * j], m[2 * j + 1]]).slice(0, 12)) === want);
      if (i < 0) continue;
      const n = list[i];
      // eslint-disable-next-line no-await-in-loop
      const ok = await fetchOne(way, id, l.g, n, { call: true });
      follow(way, id, l.g, n + 1);
      return ok;
    }
  }
  return false;
}
/** What comes right after it, until we have read the board. */
async function follow(way, id, g, first) {
  const until = Date.now() + FOLLOW_MS;
  for (let n = first; Date.now() < until && !board.caughtUp();) {
    // eslint-disable-next-line no-await-in-loop
    if (await fetchOne(way, id, g, n, { call: true, once: true })) n += 1; else await new Promise((r) => setTimeout(r, 200));
  }
}

// ---- from them ----

/** way: see WAYS. */
function lineFrom(way, id) {
  const st = kept();
  if (way === '<') {
    const s = st.seen[id];
    return s && s.g ? { g: s.g, s, marks: (t) => knowMarks(id, t) } : null;
  }
  if (INTRO.includes(way)) {
    const i = st.intro[id] && st.intro[id].l[INTRO.indexOf(way)];
    return i ? { g: 'i', s: i, marks: (t) => introMarks(i.s, i.h ? STRANGER : id, on.me(), t) } : null;
  }
  if (!board.waitsBack(id)) return null;
  const s = backFrom(id);
  return { g: st.g + '.' + s.b, s, marks: (t) => makeMarks(id, t.map(back)) };
}

function forget(key) { const w = looked.get(key); if (w) for (const m of w.marks) board.offMark(m); looked.delete(key); }

/** The marks of the next ones: those that were there before stay. */
function lookOut(way, id) {
  const key = way + id, l = lineFrom(way, id);
  let w = looked.get(key);
  if (w && (!l || w.g !== l.g)) { forget(key); w = null; }
  if (!l) return;
  if (!w) { w = { g: l.g, from: l.s.n, marks: [] }; looked.set(key, w); }
  for (; w.marks.length && w.from < l.s.n; w.from++) board.offMark(w.marks.shift());
  if (!w.marks.length) w.from = l.s.n;
  const first = w.from + w.marks.length, many = l.s.n + (INTRO.includes(way) ? INTRO_AHEAD : AHEAD) - first;
  if (many <= 0) return;
  let more = [];
  try { more = l.marks([...Array(many).keys()].map((i) => text(l.g, first + i, 'm'))); } catch (e) {}
  more.forEach((m, i) => { w.marks.push(m); board.onMark(m, (live) => came(way, id, l.g, first + i, live)); });
}
/** From now on we look out for what this person writes. */
export function lookFor(id) {
  if (!on || !may(id)) return;
  for (const way of WAYS) lookOut(way, id);
}

/** The mark of number n was there. */
function came(way, id, g, n, live) {
  if (!on || !may(id)) return;
  if (!INTRO.includes(way)) board.usedKey(id, way === '>');
  if (live && id[0] !== STRANGER) board.hear(id, true);
  const l = lineFrom(way, id);
  if (l && l.g === g) upTo(way, id, l, n + 1);
}
/** All before n are there: fetch those we do not have. */
function upTo(way, id, l, n) {
  const { s } = l, list = [];
  for (let i = Math.max(s.n, n - MISSING); i < n; i++) { s.miss.push([i, 0]); list.push(i); }
  if (s.miss.length > MISSING) s.miss.splice(0, s.miss.length - MISSING);
  if (n > s.n) { s.n = n; keep(); lookOut(way, id); }
  for (const i of list) fetchOne(way, id, l.g, i);
}

const have = (l, n) => n < l.s.n && !l.s.miss.some((m) => m[0] === n);

async function fetchOne(byWay, whom, g, n, { call = false, once = false } = {}) {
  let way = byWay, id = whom;
  const tag = [way, id, g, n].join('|');
  let l = lineFrom(way, id);
  if (busy.has(tag) && !once) busy.set(tag, true);
  if (!l || l.g !== g || busy.has(tag) || (call && have(l, n))) return !!l && l.g === g && have(l, n);
  busy.set(tag, false);
  try {
    const x = placeOf(l.marks, g, n);
    let data = await getNow(x.address, { once, call, last: true });
    // We looked whether it was there already, and that very moment it came.
    const now = once && busy.get(tag);
    if (!data && now) data = await getNow(x.address, { call, last: true });
    if (met.has(id)) [way, id] = met.get(id);
    l = lineFrom(way, id);
    if (!on || !l || l.g !== g) return false;
    if (!data) { if ((!once || now) && mix.up) tried(l, n); return false; }
    let plain = null;
    try { plain = new Uint8Array(unb64(mediaOpen(x.key, b64(data), LABEL))); } catch (e) { done(l, [n]); return false; }
    const size = plain[0] * 256 + plain[1], [part, many, flags] = plain.subarray(2, HEAD);
    if (size > ROOM || part >= many || many > PARTS) { done(l, [n]); return false; }
    let piece = '';
    for (let i = 0; i < size; i++) piece += String.fromCharCode(plain[HEAD + i]);
    if (n >= l.s.n) upTo(way, id, l, n + 1);
    // Only we need it, and we have it.
    const gone = (list) => { for (const i of list) dropGone(placeOf(l.marks, g, i).address, { call: !!(flags & CALL) }); };
    if (many === 1) { done(l, [n]); give(id, piece, !!(flags & CALL)); gone([n]); return true; }
    // A long one: the others came at the same time.
    const first = n - part, key = [way, id, g, first].join('|');
    const all = parts.get(key) || parts.set(key, new Map()).get(key);
    all.set(part, piece);
    if (all.size < many) { if (first + many > l.s.n) upTo(way, id, l, first + many); return true; }
    parts.delete(key);
    const list = [...Array(many).keys()], places = list.map((i) => first + i);
    done(l, places);
    give(id, list.map((i) => all.get(i)).join(''), !!(flags & CALL));
    gone(places);
    return true;
  } catch (e) { return false; } finally { busy.delete(tag); }
}
function done({ s }, list) { s.miss = s.miss.filter((m) => !list.includes(m[0])); keep(); }
function tried({ s }, n) {
  const m = s.miss.find((x) => x[0] === n);
  if (!m) return;
  m[1] += 1;
  if (m[1] >= LOST) s.miss = s.miss.filter((x) => x !== m); // they send it again, with another number
  keep();
}

/*
 * WHAT THE OLD PHONE WROTE IS READ FIRST. They write to us while our app is
 * closed, change phone, and only then we open it. Nobody can send that again: it
 * lies on the relay, and to open it takes the lines and the session that we
 * give up when we begin again with the new phone. It is there before anything
 * the new one says, on the board too. So whatever tells us of a new phone waits
 * until we have opened all we know of. Two hellos can be from the same person,
 * which we see when they are open: they take turns.
 */
const FIRST_MS = 15000, FIRST_CALL_MS = 1500; // so long at the most, with a connection
const begun = new Map();   // way + id -> a number: we are reading what is there
const order = new Map();   // stranger -> that number
const opening = new Map(); // id -> how many envelopes are being opened
let begins = 0;
/** Part of a long one, and we have it: then it is another part that we wait for, or that is not there. */
function inHand(way, id, g, n) {
  const start = [way, id, g, ''].join('|');
  for (const [key, all] of parts) if (key.startsWith(start) && all.has(n - Number(key.slice(start.length)))) return true;
  return false;
}
/** Is there something from them that we have not opened yet, and may still get? */
export function unread(id) {
  return opening.has(id) || WAYS.some((way) => {
    const l = lineFrom(way, id);
    return begun.has(way + id) || (!!l && l.s.miss.some((m) => !m[1] && !inHand(way, id, l.g, m[0])));
  });
}
const unreadBefore = (no) => [...order].some(([id, k]) => k < no && unread(id));
async function settled(isBusy, ms) {
  for (let left = ms; on && isBusy() && left > 0;) {
    const t = Date.now();
    await new Promise((r) => setTimeout(r, 40)); // eslint-disable-line no-await-in-loop
    if (mix.up) left -= Date.now() - t;
  }
}
/** All they wrote before now is open. */
export function caughtUp(id) { const no = begins + 1; return settled(() => unread(id) || unreadBefore(no), FIRST_MS); }

function give(id, sealed, isCall, waited = false) {
  if (!on) return;
  const no = order.get(id);
  if (no && !waited && unreadBefore(no)) {
    opening.set(id, (opening.get(id) || 0) + 1);
    settled(() => unreadBefore(no), isCall ? FIRST_CALL_MS : FIRST_MS).then(() => { opened(id); give(id, sealed, isCall, true); });
    return;
  }
  opening.set(id, (opening.get(id) || 0) + 1);
  const over = () => opened(id);
  Promise.resolve(on.packet(sealed, isCall, id[0] === STRANGER ? id : undefined)).then(over, over);
}
function opened(id) { const n = (opening.get(id) || 0) - 1; if (n > 0) opening.set(id, n); else opening.delete(id); }
/** This one is from their new phone, and the old one wrote things that are not open: once more after that. */
export function afterThat(id, { ciphertext, via, call_signal: isCall }) {
  settled(() => unread(id), isCall ? FIRST_CALL_MS : FIRST_MS).then(() => { if (on) on.packet(ciphertext, !!isCall, via, true); });
}

/** Which phone of theirs is an envelope from: 'same', 'new' (since we last heard), or the 'old' one. */
export function phoneOf(id, { line }, ts) {
  const s = kept().seen[id];
  if (!s || !s.g || s.g === line) return 'same';
  return s.t > ts ? 'old' : 'new';
}
/**
 * An envelope of theirs says which line they write on, and how far they are.
 * ts: when (s). True when it is the phone we know.
 */
export function heardWay(id, { line, n, ours, back: b }, ts) {
  const st = kept();
  let s = st.seen[id];
  const same = !!s && s.g === line;
  if (!same) {
    if (s && s.t > ts) return true; // from before they changed phone
    s = st.seen[id] = { g: line, t: ts, n: Math.max(0, n - AHEAD), miss: [] };
    keep();
  }
  if (b && s.b !== b) { s.b = b; keep(); }
  // They look at a line that we no longer have: they do not have our key either.
  if (ours && ours !== st.g) board.lost(id);
  if (!on || !on.may(id)) { s.n = Math.max(s.n, n); return same; }
  if (n > s.n) upTo('<', id, lineFrom('<', id), n);
  lookOut('<', id);
  return same;
}
/** They have a new phone: nothing of what we knew about their lines is true. */
export function newPhone(id) {
  const st = kept();
  for (const way of WAYS) forget(way + id);
  delete st.seen[id]; delete st.back[id]; delete st.from[id]; delete st.intro[id]; delete st.hello[id];
  save();
}

// ---- now and then ----

function look() {
  clearTimeout(timer);
  timer = setTimeout(look, LOOK_MS * (0.8 + 0.4 * Math.random()));
  if (!on) return;
  const st = kept(), now = Date.now();
  for (const [id, i] of Object.entries(st.intro)) { // both have the key of the other: soon nobody writes there any more
    if (board.knows(id) && st.seen[id] && !i.t) { i.t = now; keep(); }
    if (i.at && now - i.at > STRANGER_MS) dropStranger(id);
    if (i.t && now - i.t > INTRO_MS) { delete st.intro[id]; for (const way of INTRO) forget(way + id); keep(); }
  }
  for (const [id, h] of Object.entries(st.hello)) {
    const l = lineTo(id);
    if (!l || !l.hello) { delete st.hello[id]; keep(); } else if (h.e && mix.up && on.may(id)) putHello(id, { silent: !outbox.waits(id) });
  }
  const people = new Set([...board.everyone(), ...Object.keys(st.intro)].filter(may));
  for (const key of [...looked.keys()]) if (!people.has(key.slice(1))) forget(key);
  for (const id of Object.keys(st.from)) if (!board.waitsBack(id)) { delete st.from[id]; keep(); }
  for (const id of people) {
    lookFor(id);
    if (mix.up) for (const way of WAYS) { const l = lineFrom(way, id); if (l) for (const [n] of [...l.s.miss]) fetchOne(way, id, l.g, n); }
  }
}
/** The connection is there again. */
export const connected = () => { if (on) look(); };

/** Who is not a contact or in a group with us any more. */
export function sweep(keepThem) {
  const st = kept();
  for (const of of [st.out, st.back, st.seen, st.from, st.intro, st.hello]) for (const id of Object.keys(of)) if (id[0] !== STRANGER && !keepThem(id)) { delete of[id]; for (const way of WAYS) forget(way + id); }
  keep();
}

/** The app was opened, or left. */
export function setHere(here) { if (here) look(); else { hurry(); save(); } }

/**
 * on: { packet(sealed, call, via, waited): an envelope came, resolves when it is
 * dealt with, may(id): do we want anything from them, me(): our id }. via: of a
 * stranger, see metStranger. waited: see afterThat.
 */
export function configurePairLine(handlers) {
  on = handlers;
  outbox.onAck(confirmed);
  board.watchHellos(heardHellos);
  look();
}

export function reset() {
  clearTimeout(timer); clearTimeout(saving);
  saving = null;
  for (const w of waits) { clearTimeout(w.timer); w.stop(); }
  on = null; state = null; waits = [];
  for (const m of [looked, busy, parts, saying, met, begun, order, opening]) m.clear();
}

export default { configurePairLine, canLine, sendLine, lookFor, heardWay, wayFor, onLeft, setHere, connected, newPhone, unread, caughtUp, findCall, introduce, introduced, sayHello, strangerTo, metStranger, giveUp, sweep, reset };
