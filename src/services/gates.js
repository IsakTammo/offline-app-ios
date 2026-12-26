/**
 * OUR GATE. There are several middle servers ("gates", servers.js), and each
 * phone keeps to one of them. Our gate sees our IP address and when something
 * goes back and forth, and it wakes us when the app is closed. If the people we
 * write to had the same gate, it could see both ends of a conversation, and
 * work out from the times who writes to whom. So we keep to another one than
 * they do, as far as it goes. No gate then sees more than one end.
 *
 * Where someone is reached stands in every envelope they send (cryptoCore.js):
 *   "gate.name.line.number.theirs"
 *   gate    the number of their gate
 *   name    what the gate knows their phone by. It is not their id: the gate
 *           is never told that. After we block someone it is another one.
 *   line    which line they write to us on, and how far they are (pairLine.js)
 *   theirs  which line of ours they know of, or "-" and the name of the line
 *           that whoever does not have our key yet answers on
 *
 * When a new contact turns out to have the same gate as we, one of the two
 * moves to the gate where the fewest of their own contacts are.
 *
 * Two gates that the same company looks after count as one here: it could look
 * at both. As long as there is only one gate everybody has that, and it can.
 *
 * THE SIDE GATE is another one, for what has our own id on it: once a day we
 * tell the relay who we are (daily.js), and strangers wake us by a name that
 * stands there next to our id. The relay sees that this comes from the side
 * gate, so together with the gate that has all the rest of us it still does not
 * know which of its phones we are. It also helps when our own gate is down:
 * then people wake us by way of this one (wake.js).
 *
 * THE STAND-IN takes the place of our gate while that one does not answer. It is
 * always the same one, and the side gate has one of its own. If it were any that
 * answers, somebody who has a single gate could put the others out of action,
 * and everybody would come to theirs. And on a bad line we would have been at
 * all of them before long. If both are silent we wait. Only after a day of that
 * another one is taken.
 */
import { hmac } from '@noble/hashes/hmac';
import { sha256 } from '@noble/hashes/sha256';
import { b64, unb64 } from '../utils/helpers';
import { ls } from './storage';
import { at, gateBy } from './servers';

const MOVES = 3;                    // at the most, with one list of gates: each time everyone has to be told
const KEEP_DAYS = 10;               // the old gate wakes us for so long still
const TURN_MS = 36 * 3600 * 1000;   // it was their turn to move, and they have not
const DAY = 86400000;
const GIVE_UP_MS = DAY;             // our gate and its stand-in both silent for so long: another stand-in
const NOWHERE = { id: 0, link: 'wss://localhost/', http: 'https://localhost', key: null, turn: null };
const NAME_RE = /^[A-Za-z0-9+/]{22}==$/;
const LINE_RE = /^[a-z0-9]{8}$/, BACK_RE = /^-[a-z0-9]{7}$/;

/*
 * { id, s: secret, p: number of our name for people, moves,
 *   side: { id, s, r: number of our name for strangers },
 *   sub, side.sub: { id, bad: since when it does not answer either }: the stand-ins,
 *   old: [{ id, s, until }]: gates that know us still }
 * Our name comes from the secret, so two gates have different ones for us.
 */
let mine = null;
/*
 * { [id]: { g: gate, w: name, t: when they said so, s: 1 when they have not said
 * it themselves, r: what stands on the relay, k: the key it was signed with } }.
 * The name that stands there is the one that strangers wake them by, and that
 * takes a ticket (wake.js).
 */
let ways = null;
const met = new Map(); // id -> since when we have the same gate
let on = null;     // { moved(ours, gone): tell everyone, if it is our own gate and not only the side gate, and soon if the old one is gone, me(): our id, matters(id): a contact, or in a group with us }

const random = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));
export const newLine = () => Array.from(random(8), (x) => '0123456789abcdefghijklmnopqrstuv'[x & 31]).join('');

export function configureGates(handlers) { on = handlers; setTimeout(announce, 0); }

function own() {
  if (!mine) mine = ls('gate');
  if (!mine || !gateBy(mine.id)) {
    if (!at.gates.length) return null;
    // The first time, or the one we had is gone: this app was built after that.
    const was = !!mine;
    mine = { p: 1, moves: 0, old: [], ...mine, id: any(open()).id, s: (mine && mine.s) || b64(random(32)), ...(was ? { tell: 1 } : {}) };
    ls('gate', mine);
    if (was) setTimeout(announce, 0);
  }
  return mine;
}
const save = () => ls('gate', mine);
/** Nobody knows yet that we are here, and where we were is no more. */
function announce() {
  if (!on || !mine || !mine.tell) return;
  delete mine.tell;
  save();
  on.moved(true, true);
}
const any = (list) => list[Math.floor(Math.random() * list.length)];
/** Those that one can go to. */
const open = () => { const l = at.gates.filter((g) => !g.closing); return l.length ? l : at.gates; };
const keeper = (id) => { const g = gateBy(id); return (g && g.by) || id; };

/** The gate we keep to. */
export const home = () => { const m = own(); return (m && gateBy(m.id)) || NOWHERE; };

/** Another company than that of our own gate, if there is one, or at least another gate. */
function ownSide() {
  const m = own();
  if (!m) return null;
  let list = open().filter((g) => keeper(g.id) !== keeper(m.id));
  if (!list.length) list = open().filter((g) => g.id !== m.id);
  if (!list.length) list = [home()];
  const was = m.side; // with a secret of its own, unless it is our own gate
  if (!was || !list.some((g) => g.id === was.id) || (was.s === m.s) !== (was.id === m.id)) {
    const g = any(list);
    m.side = { id: g.id, s: g.id === m.id ? m.s : b64(random(32)), r: 1 };
    if (was) leaves(was.id, was.s);
    save();
  }
  return m.side;
}
export const side = () => { const s = ownSide(); return (s && gateBy(s.id)) || NOWHERE; };

/** What takes the place of our gate, or of the side gate. Null when there is no other. */
export function standIn(ofSide = false) {
  const m = own(), s = ownSide();
  if (!m) return null;
  const [me, other] = ofSide ? [s, m] : [m, s], was = me.sub;
  let rest = open().filter((g) => g.id !== me.id);
  if (rest.length > 1 && was && was.bad && Date.now() - was.bad > GIVE_UP_MS) rest = rest.filter((g) => g.id !== was.id);
  // Best is one that sees nothing of us yet, at another company than the one it stands in for.
  const free = rest.filter((g) => g.id !== other.id), quiet = free.filter((g) => !other.sub || g.id !== other.sub.id);
  const from = [quiet.filter((g) => keeper(g.id) !== keeper(me.id)), quiet, free, rest].find((l) => l.length);
  if (!from) return null;
  if (!was || !from.some((g) => g.id === was.id)) { me.sub = { id: any(from).id }; save(); }
  return gateBy(me.sub.id);
}
/** Neither our gate nor its stand-in answers (yes), or one of them does again. */
export function silent(ofSide, yes) {
  const me = ofSide ? ownSide() : own(), sub = me && me.sub;
  if (!sub || !sub.bad === !yes) return;
  if (yes) sub.bad = Date.now(); else delete sub.bad;
  save();
}
/** It knows us for a while yet, for those who have not heard. */
function leaves(id, s) {
  const m = own();
  m.old = m.old.filter((o) => o.id !== id || (o.s || m.s) !== s);
  if (gateBy(id) && !(id === m.id && s === m.s)) m.old.push({ id, s, until: Date.now() + KEEP_DAYS * DAY });
}

const nameFrom = (s, what) => b64(hmac(sha256, new Uint8Array(unb64(s)), new TextEncoder().encode('offline-wid-v1|' + what)).slice(0, 16));
/** What strangers wake us by. */
export const nameForRelay = () => { const s = ownSide(); return nameFrom(s.s, 'r' + s.r); };
/** What our gate has to know, and the side gate. tokens: { alert, voip } */
export function register(tokens) {
  const m = own(), s = ownSide();
  return { s: m.s, n: ['p' + m.p, ...(s.id === m.id ? ['r' + s.r] : [])], a: tokens.alert || '', v: tokens.voip || '' };
}
export function registerSide(tokens) {
  const m = own(), s = ownSide();
  return s.id === m.id ? register(tokens) : { s: s.s, n: ['r' + s.r], a: tokens.alert || '', v: tokens.voip || '' };
}
/** [[number of a gate, what to tell it]]: none of them shall know us any more. */
export function forgetUs() {
  const m = own(), s = ownSide();
  if (!m) return [];
  const all = new Map([{ id: m.id, s: m.s }, s, ...m.old].map((o) => [o.id + '|' + (o.s || m.s), [o.id, { s: o.s || m.s, o: 'forget' }]]));
  return [...all.values()];
}

/** Somebody was blocked: the name they know of wakes us no more. */
export function renameUs() { own().p += 1; save(); }

// ---- where others are ----

const all = () => { if (!ways) { const v = ls('ways'); ways = v && typeof v === 'object' ? v : {}; } return ways; };

/** What goes along in an envelope. line: { g, n } of ours to them, theirs: the one of theirs we know, or '-' + back. */
export function ourWay(line, theirs) {
  const m = own();
  return m ? [m.id, nameFrom(m.s, 'p' + m.p), line.g, line.n, theirs].join('.') : '';
}
/** What stood in one of theirs: { g, w, line, n, ours, back } or null. */
export function readWay(way) {
  const [g, w, line, n, ours, more] = String(way || '').split('.');
  if (more !== undefined || !/^\d{1,3}$/.test(g) || !NAME_RE.test(w || '') || !LINE_RE.test(line || '') || !/^\d{1,9}$/.test(n || '')) return null;
  return { g: Number(g), w, line, n: Number(n), ours: LINE_RE.test(ours || '') ? ours : null, back: BACK_RE.test(ours || '') ? ours.slice(1) : null };
}
/** They said where they are reached, at this time (s). */
export function noteWay(id, { g, w }, ts) {
  const v = all()[id];
  if (v && v.w && v.t > ts) return;
  if (!v || v.s || v.g !== g || v.w !== w || ts - v.t > 86400) { all()[id] = { g, w, t: ts, ...(v && v.r ? { r: v.r } : {}) }; ls('ways', ways); }
  same(id);
}
/**
 * We looked them up (lookup.js): where they are, before they have said anything
 * themselves. They signed it, with the key k, at the time a.
 */
export function noteStranger(id, g, w, k, a) {
  const v = all()[id], r = { g, w, k, a }, was = v && v.r;
  if (!Number.isInteger(g) || g < 1 || !NAME_RE.test(w) || !k) return;
  if (was && was.k === k ? was.a > a || (was.g === g && was.w === w) : was && on && on.trusts(id, was.k)) return; // an old one is no news
  all()[id] = v && !v.s ? { ...v, r } : { ...r, t: 0, s: 1, r };
  ls('ways', ways);
  same(id);
}
/** { g, w, s }, if we can wake them. */
export const wayTo = (id) => { const v = all()[id]; return v && v.w && gateBy(v.g) && gateBy(v.g).key ? v : null; };
/** { g, w }: what stands on the relay for strangers, if we have seen it. */
export const strangersWay = (id) => { const v = all()[id], r = v && v.r; return r && gateBy(r.g) ? r : null; };
/** They have another phone: only what stands on the relay is true, and we have just looked. */
export function forgetWay(id) {
  const v = all()[id];
  if (!v) return;
  if (v.r) ways[id] = { ...v.r, t: 0, s: 1, r: v.r }; else delete ways[id];
  ls('ways', ways);
}
export const gateOf = (id) => (all()[id] || {}).g || 0;
export function sweep(keep) {
  const gone = Object.keys(all()).filter((id) => !keep(id));
  if (!gone.length) return;
  for (const id of gone) delete ways[id];
  ls('ways', ways);
}

// ---- another gate ----

/*
 * Of somebody we have only looked up we know their side gate, not their own. So
 * that does not count until they have said where they are.
 */
const near = (id, g) => { const v = all()[id]; return !!v && !v.s && keeper(v.g) === keeper(g); };
const countAt = (g) => Object.keys(all()).filter((id) => near(id, g) && (!on || on.matters(id))).length;

/** Which of the two goes first: both work out the same. */
function weGoFirst(id) {
  const [a, b] = [on.me(), id].sort();
  return ((sha256(new TextEncoder().encode('offline-gate|' + a + '|' + b))[0] & 1) === 0) === (a === on.me());
}

/**
 * Where a call goes in and out for us (turn.js): at our own gate. theirs: the
 * one the other end goes by, which that end says with its offer or answer. We
 * keep away from it, and from others of the same company, so that no gate sees
 * both ends. bad: this one does not answer.
 */
export function callGate(theirs = 0, bad = 0) {
  const all = open().filter((g) => g.turn && g.id !== bad);
  const apart = all.filter((g) => keeper(g.id) !== keeper(theirs)), other = all.filter((g) => g.id !== theirs);
  const from = [apart, other, all].find((l) => l.length) || [home()];
  return from.find((g) => g.id === home().id) || any(from);
}

function same(id) {
  if (met.has(id) && near(id, home().id)) return;
  if (!on || !on.me() || !near(id, home().id) || !on.matters(id)) { met.delete(id); return; }
  if (weGoFirst(id)) { move(); return; }
  if (!met.has(id)) { met.set(id, Date.now()); ls('gateMet', Object.fromEntries(met)); }
}

/** To the one with the fewest of our own contacts, if that is fewer than here. */
function move() {
  const m = own();
  if (m.moves >= MOVES || open().length < 2) return false;
  const best = quietest(open().filter((g) => g.id !== m.id));
  if (countAt(best) >= countAt(m.id)) return false;
  m.moves += 1;
  go(best);
  return true;
}
/** Of these, the one with the fewest of our contacts. Not our side gate, if there is another as good. */
function quietest(list) {
  const s = mine.side, all = list.map((g) => ({ id: g.id, n: 2 * countAt(g.id) + (s && s.id === g.id ? 1 : 0) }));
  const least = Math.min(...all.map((x) => x.n));
  return any(all.filter((x) => x.n === least)).id;
}
function go(id) {
  const m = own(), was = m.id;
  m.id = id;
  leaves(was, m.s);
  m.old = m.old.filter((o) => o.id !== id || (o.s || m.s) !== m.s);
  save();
  ownSide();
  met.clear();
  ls('gateMet', null);
  if (on) on.moved(true, !gateBy(was));
}

/**
 * There is another list of gates (servers.js). before: those until now. If ours
 * is no more, or is about to go, we take another. If there are more, everyone
 * spreads out over all of them: as many move as belong at the new ones.
 */
export function newList(before) {
  if (!mine) mine = ls('gate');
  if (!mine) return;
  const here = gateBy(mine.id), was = before.find((g) => g.id === mine.id), list = open();
  const added = list.filter((g) => !before.some((x) => x.id === g.id));
  mine.moves = 0;
  mine.old = mine.old.filter((o) => gateBy(o.id));
  save();
  if (!here || (here.closing && list[0] !== here)) go(quietest(list.filter((g) => g !== here)));
  else if (Math.random() < added.length / list.length) go(quietest(added));
  else {
    const s = mine.side && mine.side.id;
    ownSide();
    if (on && (s !== (mine.side && mine.side.id) || !was || was.link !== here.link)) on.moved(false);
  }
  if (on) for (const id of Object.keys(all())) same(id);
}

/** Now and then: did they move, as they should have? Gives [{ gate, s }]: those that need not know us any more. */
export function checkGates() {
  const m = own();
  if (!m || !on) return [];
  if (!met.size) for (const [id, t] of Object.entries(ls('gateMet') || {})) met.set(id, t);
  for (const id of Object.keys(all())) if (near(id, m.id)) same(id);
  for (const [id, t] of met) {
    if (!near(id, m.id) || !on.matters(id)) met.delete(id);
    else if (Date.now() - t > TURN_MS && move()) break;
  }
  return m.old.filter((o) => o.until < Date.now() && gateBy(o.id)).map((o) => ({ gate: gateBy(o.id), s: o.s || m.s }));
}
export function oldGateKnows({ gate, s }) { const m = own(); m.old = m.old.filter((o) => o.id !== gate.id || (o.s || m.s) !== s); save(); }

export function reset() { mine = null; ways = null; met.clear(); }
