/**
 * TO A GROUP, AS ONE. A message to a group goes as one piece (drops.js) for all
 * of them, with nobody's id on it, and with a mark on the board (board.js) that
 * only the group knows again. Those who have the app open fetch it, the others
 * the next time they open it. To the relay that is a piece like the others, that
 * several people fetch. It does not learn which.
 *
 * Whoever does not have the app open is woken by their own gate (wake.js): one
 * box for each gate, with the names of those who keep to it. Those who have
 * muted the group are not woken.
 *
 * When all of them have confirmed it, whoever wrote it tells the relay to delete
 * it. So the relay need not know who they are, or how many.
 *
 * What it is locked with is told in cryptoGroup.js. Each member gives their
 * chain to the others on the line to that person (pairLine.js).
 *
 * What this does not cover:
 *   Someone who has not got our chain yet gets a packet of their own, with the
 *   chain in it.
 *   The relay sees how many fetch a piece: about how big a group is.
 *   A gate sees which of its phones are woken together: which of them share a
 *   group. Not what it is called, nor who else is in it.
 */
import { b64, unb64 } from '../utils/helpers';
import { memberIds } from '../utils/known';
import { ls } from './storage';
import { groupKeys } from './crypto';
import mix, { relayTime } from './mix';
import board from './board';
import outbox from './outbox';
import { canDrop, dropGone, getNow, putNow } from './drops';
import { canLine } from './pairLine';
import { canWake, wake } from './wake';

const AHEAD = 24, FAR = 100;           // messages of a member that we look out for, and when many come at once
const SLOT_S = 120;                    // one "here" for each group in so long
const NOS = 8;                         // and one more each time we come back, see board.nextNo
const RENEW_S = 86400, RENEW_N = 100;  // a new chain after so long, or so many messages
const GIVE_MS = [1500, 5000];          // between two members that we give our chain
const AGAIN_MS = 90000;                // no answer: once more
const AWAY_MS = 24 * 3600 * 1000;      // it lies on the relay until they come
const HOLD_MS = 20000;
const LATE_MS = 4000;                  // they said that they are here, and no answer: wake them after all
const LIE_MS = 31 * AWAY_MS, LIE_MOST = 200; // how long, and how many of ours we keep an eye on

let on = null;          // see configureGroupLine
let have = null;        // { [gid]: { [chain]: [members who have it] } }
let quiet = null;       // { [gid]: { them: { [id]: 1 }, us: { [id]: what we told them } } }: who has muted it
const looked = new Map(); // gid|id -> { marks: Map of mark -> { c, n, address }, upTo: { [chain]: number } }
const behind = new Set(); // gid|id: more came than we could look out for
let pend = null;          // [[gid, id, chain, number]]: seen on the board, and not read yet
let lies = null;          // { [message]: [address, [who has not confirmed it], when] }: ours, on the relay
const going = new Map();   // message -> what is still on its way to the relay
const carried = new Map(); // id|message -> { gid, c }: our chain was in it
let waits = [];         // { id, to: Set of those to wake if they don't answer, timer }
let slot = 0;
let hereTimer = null, giveTimer = null, pendTimer = null;
const between = ([a, b]) => a + (b - a) * Math.random();

const known = () => { if (!have) { const v = ls('groupHave'); have = v && typeof v === 'object' ? v : {}; } return have; };
const keep = () => ls('groupHave', known());
const muted = (gid) => {
  if (!quiet) { const v = ls('groupQuiet'); quiet = v && typeof v === 'object' ? v : {}; }
  return quiet[gid] || (quiet[gid] = { them: {}, us: {} });
};
const keepMuted = () => ls('groupQuiet', quiet);
const isQuiet = (gid, id) => !!muted(gid).them[id];
const groupOf = (gid) => { const g = ((on && on.state().groups) || {})[gid]; return g && !g.kicked ? g : null; };
const others = (g) => memberIds(g.members).filter((id) => id !== on.state().myId);
const chainsOf = (gid) => groupKeys('own', { gid }).chains;
const hasIt = (gid, c, id) => ((known()[gid] || {})[c] || []).includes(id);
function gotIt(gid, c, id, yes = true) {
  const g = known()[gid] || (known()[gid] = {});
  const l = (g[c] || []).filter((x) => x !== id);
  g[c] = yes ? [...l, id] : l;
  keep();
}

const given = () => ls('groupGiven') || {}; // id|chain|muted -> when we gave it

/** Do we say when we are here, and when we leave? Whoever gets our chain is told. */
const says = () => (on.shown() && mix.active ? 1 : 0);

// ---- chains ----

/** Nobody who is not in the group any more may have a chain that is in use. */
function check(gid, g) {
  const now = others(g), k = known()[gid] || {};
  if (Object.values(k).some((l) => l.some((id) => !now.includes(id)))) {
    groupKeys('make', { gid });
    groupKeys('turn', { gid });
    const list = chainsOf(gid);
    known()[gid] = {};
    if (list.length !== 1) throw new Error('no new chain');
    keep();
  }
  for (const key of [...looked.keys()]) {
    const [x, id] = key.split('|');
    if (x === gid && !now.includes(id)) { forget(key); groupKeys('drop', { gid, id }); }
  }
}

/** A new one in time. It is used when everyone has it, or after a day. */
function renew(gid, g) {
  const [now, next] = chainsOf(gid);
  if (!next) {
    if ((now.n && relayTime() - now.at > RENEW_S) || now.n >= RENEW_N) groupKeys('make', { gid });
    return;
  }
  const those = others(g).filter((id) => hasIt(gid, now.c, id));
  if (those.every((id) => hasIt(gid, next.c, id)) || relayTime() - next.at > RENEW_S || now.n >= 3 * RENEW_N) {
    groupKeys('turn', { gid });
    known()[gid] = { [next.c]: (known()[gid] || {})[next.c] || [] };
    keep();
  }
}

/** Our chain to the members who do not have it, one at a time. */
function give() {
  clearTimeout(giveTimer);
  giveTimer = setTimeout(give, between(GIVE_MS));
  if (!on || !mix.active || !mix.up || !canDrop()) return;
  const t = Date.now(), list = [], asked = given();
  for (const gid of Object.keys(on.state().groups || {})) {
    const g = groupOf(gid);
    if (!g) continue;
    try {
      check(gid, g);
      renew(gid, g);
      const last = chainsOf(gid).pop();
      for (const id of others(g)) {
        const q = g.muted ? 1 : 0, told = muted(gid).us[id] || 0;
        if ((hasIt(gid, last.c, id) && told === q) || !canLine(id, true)) continue; // no line to them yet: it goes along with the first message
        if (t - (asked[id + '|' + last.c + q] || 0) > (board.alive(id) ? AGAIN_MS : AWAY_MS)) list.push([gid, id, last.c, q]);
      }
    } catch (e) {}
  }
  if (!list.length) return;
  const [gid, id, c, q] = list[Math.floor(Math.random() * list.length)];
  for (const k of Object.keys(asked)) if (t - asked[k] > 2 * AWAY_MS) delete asked[k];
  asked[id + '|' + c + q] = t;
  delete asked[id + '|' + c + (1 - q)]; // changed their mind: that can be told again at once
  ls('groupGiven', asked);
  const msgId = 'gk-' + b64(globalThis.crypto.getRandomValues(new Uint8Array(9)));
  try {
    const { w } = groupKeys('wrap', { gid, id, c });
    carry(id, msgId, gid, c, q);
    board.expect(id, msgId, ['delivered']);
    on.give(id, JSON.stringify({ type: 'gk', id: msgId, gk: [gid, w, q, says()] }));
  } catch (e) {}
}

function carry(id, msgId, gid, c, q) {
  carried.set(id + '|' + msgId, { gid, c, q });
  if (q && !muted(gid).us[id]) { muted(gid).us[id] = 2; keepMuted(); } // told, but perhaps they never got it
  if (carried.size > 3000) carried.delete(carried.keys().next().value);
}

// ---- until everyone has it ----

const short = (id) => String(id).slice(0, 12);
const lying = () => { if (!lies) { const v = ls('groupLies'); lies = v && typeof v === 'object' ? v : {}; } return lies; };
let liesTimer = null;
const saveLies = () => { clearTimeout(liesTimer); liesTimer = null; if (lies) ls('groupLies', lies); };
const keepLies = () => { if (!liesTimer) liesTimer = setTimeout(saveLies, 300); };

/** Ours, for these. The same message twice (an invitation can go again): then we can't tell which one they have. */
function lie(msgId, address, covers) {
  const l = lying();
  if (l[msgId] || String(msgId).startsWith('ginv-')) { delete l[msgId]; keepLies(); return; }
  l[msgId] = [address, [...covers].map(short), Date.now()];
  const all = Object.keys(l);
  if (all.length > LIE_MOST) delete l[all.sort((a, b) => l[a][2] - l[b][2])[0]];
  keepLies();
}
async function allHaveIt(msgId) {
  const x = lying()[msgId], line = going.get(msgId);
  // On its way still: the answer comes any moment, or they got it some other way.
  if (line) { await new Promise((r) => { setTimeout(r, 2000); }); line.stop(); }
  if (on && await dropGone(new Uint8Array(unb64(x[0]))) && lies && lies[msgId] === x) { delete lies[msgId]; keepLies(); }
}
/** What could not be deleted when the last one had it. */
function tidy() {
  if (!on || !mix.up) return;
  for (const [msgId, [, to, at]] of Object.entries(lying())) {
    if (!to.length) allHaveIt(msgId); else if (Date.now() - at > LIE_MS) { delete lies[msgId]; keepLies(); }
  }
}

/** They confirmed a message: if our chain was in it they have that now. */
function confirmed(id, msgId) {
  const y = lying()[msgId];
  if (y && y[1].includes(short(id))) {
    y[1] = y[1].filter((k) => k !== short(id));
    keepLies();
    if (!y[1].length) allHaveIt(msgId);
  }
  const x = carried.get(id + '|' + msgId);
  if (x) {
    carried.delete(id + '|' + msgId);
    // An older app confirms the message, and does not know what the chain is.
    if (groupOf(x.gid) && !board.old(id)) { gotIt(x.gid, x.c, id); muted(x.gid).us[id] = x.q; keepMuted(); }
  }
  for (const w of waits) if (w.id === msgId && w.to.delete(id) && !w.to.size) end(w);
}

// ---- to them ----

/**
 * One for all who can read it. Gives { covers: Set of ids, extra(id): what goes
 * along in the packet to anyone else }. text: what they get. last: also to
 * someone who is just being removed.
 */
export function sendToGroup(gid, id, text, tos, { last = false } = {}) {
  const none = { covers: new Set(), extra: () => null };
  const g = groupOf(gid);
  if (!on || !g) return none;
  try {
    if (!last) check(gid, g);
    const [chain] = chainsOf(gid);
    const covers = new Set(canDrop() ? tos.filter((x) => hasIt(gid, chain.c, x) && (isQuiet(gid, x) || canWake(x))) : []);
    let m = null;
    if (covers.size) {
      m = groupKeys('seal', { gid, text, to: [...covers] });
      const at = Date.now();
      lie(id, m.address, covers);
      const line = putNow({ address: new Uint8Array(unb64(m.address)), data: new Uint8Array(unb64(m.data)), mark: m.mark, ms: Infinity });
      going.set(id, line);
      // As long as it takes, see sendLine in pairLine.js. The outbox waits.
      const held = setInterval(() => outbox.hold(id, covers, 2 * HOLD_MS), HOLD_MS);
      line.there.then((there) => {
        clearInterval(held);
        if (going.get(id) === line) going.delete(id);
        // Not there: they are tried again from the outbox.
        if (!there) { outbox.freed(id, covers); return; }
        outbox.lined(id, covers);
        const left = outbox.waitsFor(id).filter((x) => covers.has(x) && !isQuiet(gid, x));
        // Or it came just as they left: the phone has it, and they do not know.
        const now = left.filter((x) => !board.saysSo(x)).concat([...covers].filter((x) => !left.includes(x) && !isQuiet(gid, x) && board.leftSince(x, at))), later = left.filter((x) => board.saysSo(x));
        if (now.length) wake(now).catch(() => {});
        if (!later.length) return;
        const w = { id, to: new Set(later) };
        w.timer = setTimeout(() => { end(w); wake([...w.to]).catch(() => {}); }, LATE_MS);
        waits.push(w);
      });
    }
    return {
      covers,
      extra(x) {
        if (board.old(x) || !others(g).includes(x)) return null;
        // They have our chain: which of it they need not look for.
        if (hasIt(gid, chain.c, x)) return m ? { gc: [gid, m.c, m.n] } : null;
        const { w } = groupKeys('wrap', { gid, id: x, c: chain.c });
        const q = g.muted ? 1 : 0;
        carry(x, id, gid, chain.c, q);
        return { gk: [gid, w, q, says()] };
      },
    };
  } catch (e) { console.warn('[group] one by one:', e && e.message); return none; }
}
function end(w) { clearTimeout(w.timer); waits = waits.filter((x) => x !== w); }

/**
 * For one that goes again later. They are here and did not read the one for all:
 * perhaps they do not have our chain after all, so it goes along.
 */
export function extraFor(gid, id, to) {
  try {
    for (const c of Object.keys(known()[gid] || {})) if (hasIt(gid, c, to)) gotIt(gid, c, to, false);
    return sendToGroup(gid, id, '', []).extra(to);
  } catch (e) { return null; }
}

/** Somebody has left the app. What they have not confirmed has to wake them. */
export function onLeft(id) {
  let some = false;
  for (const w of waits) if (w.to.delete(id)) { some = true; if (!w.to.size) end(w); }
  if (some) wake([id]).catch(() => {});
}
/** We leave: nothing can wait for a while now. */
function hurry() {
  const ids = new Set(waits.flatMap((w) => [...w.to]));
  waits.forEach(end);
  if (ids.size) wake([...ids]).catch(() => {});
}

// ---- from them ----

const pending = () => { if (!pend) { const v = ls('groupPend'); pend = Array.isArray(v) ? v : []; } return pend; };
function keepPending() { if (!pendTimer) pendTimer = setTimeout(() => { pendTimer = null; ls('groupPend', pending()); }, 50); }
function read(gid, id, x) {
  pend = pending().filter((p) => !(p[0] === gid && p[1] === id && p[2] === x.c && p[3] === x.n));
  keepPending();
}

function forget(key) { const w = looked.get(key); if (w) for (const m of w.marks.keys()) board.offMark(m); looked.delete(key); }
/** more: so many numbers further than usual. */
function lookOut(gid, id, more = 0) {
  const key = gid + '|' + id;
  const w = looked.get(key) || { marks: new Map(), upTo: {} };
  looked.set(key, w);
  if (more + AHEAD > FAR) behind.add(key);
  let list = [];
  try { ({ list } = groupKeys('next', { gid, id, count: Math.min(FAR, more + AHEAD) })); } catch (e) {}
  const first = {}; // of each chain
  w.upTo = {};
  for (const x of list) {
    if (first[x.c] === undefined) first[x.c] = x.n;
    w.upTo[x.c] = x.n;
    if (w.marks.has(x.mark)) continue;
    w.marks.set(x.mark, x);
    board.onMark(x.mark, (live) => came(gid, id, x, live));
  }
  for (const [m, x] of w.marks) if (first[x.c] === undefined || x.n < first[x.c]) { board.offMark(m); w.marks.delete(m); }
}

const busy = new Map(); // mark: being fetched -> did it come meanwhile
function came(gid, id, x, live) {
  if (live) board.hear(id, true);
  const w = looked.get(gid + '|' + id);
  if (!w) return;
  // Those before it that we did not see are there too.
  const list = [...w.marks.values()].filter((y) => y.c === x.c && y.n <= x.n && !y.seen);
  for (const y of list) { y.seen = true; board.offMark(y.mark); pending().push([gid, id, y.c, y.n]); }
  if (pend.length > 500) pend.splice(0, pend.length - 500);
  keepPending();
  // The chain itself only moves when we have read them.
  if (w.upTo[x.c] - x.n < AHEAD / 2) {
    const from = Math.min(...[...w.marks.values()].filter((y) => y.c === x.c).map((y) => y.n));
    lookOut(gid, id, x.n - from + 1);
  }
  for (const y of list) fetchOne(gid, id, y);
}

async function fetchOne(gid, id, x, once = false) {
  if (busy.has(x.mark)) { if (!once) busy.set(x.mark, true); return false; }
  busy.set(x.mark, false);
  const address = new Uint8Array(unb64(x.address));
  let piece = null, now = false;
  try {
    piece = await getNow(address, { once });
    // We looked whether it was there already, and that very moment it came.
    now = once && busy.get(x.mark);
    if (!piece && now) piece = await getNow(address);
  } finally { busy.delete(x.mark); }
  if (!on || !groupOf(gid)) return false;
  if (!piece) { if ((!once || now) && mix.up) read(gid, id, x); return false; } // it comes again, some other way
  let text = null;
  try { ({ text } = groupKeys('open', { gid, id, c: x.c, n: x.n, data: b64(piece) })); } catch (e) {
    // Not for us: we got that one as a packet, or will. On to the next.
    try { groupKeys('skip', { gid, id, c: x.c, n: x.n }); } catch (err) {}
  }
  read(gid, id, x);
  lookOut(gid, id);
  if (text !== null) on.deliver(gid, id, text);
  return true;
}

/** What came along in an ordinary packet from a member: { gk } or { gc }. */
export function takeAlong(from, { gk, gc, sealedTs }) {
  const [gid, a, n, theySay] = gk || gc || [];
  const g = typeof gid === 'string' && groupOf(gid);
  if (!g || !others(g).includes(from) || typeof a !== 'string') return;
  try {
    if (gk) {
      groupKeys('take', { gid, id: from, w: a });
      if (isQuiet(gid, from) !== !!n) { if (n) muted(gid).them[from] = 1; else delete muted(gid).them[from]; keepMuted(); }
    }
    else if (Number.isInteger(n) && n >= 0) groupKeys('skip', { gid, id: from, c: a, n });
    lookOut(gid, from);
    listen([gid + '|' + from]);
    // Written just now: they are here. What they said on the board we could not read before.
    // Not if they have left since.
    const ago = relayTime() - sealedTs;
    if (Math.abs(ago) < 30) board.hear(from, true, !!gk && !!theySay, Date.now() - Math.max(0, ago) * 1000 - 1000);
  } catch (e) {}
}

/** What we saw on the board and could not read then, and what was written after more than we could look out for. */
let looking = false;
export async function catchUp() {
  if (looking || !on || !mix.up) return;
  looking = true;
  try {
    const of = new Map();
    for (const [gid, id, c, n] of pending()) if (groupOf(gid)) of.set(gid + '|' + id, [...(of.get(gid + '|' + id) || []), c + n]); else read(gid, id, { c, n });
    for (const [key, all] of of) {
      const [gid, id] = key.split('|');
      let list = [];
      try { list = [...groupKeys('missed', { gid, id }).list, ...groupKeys('next', { gid, id, count: FAR }).list]; } catch (e) {}
      for (const x of list) if (all.includes(x.c + x.n)) fetchOne(gid, id, x);
      for (const [g, i, c, n] of pending()) if (g === gid && i === id && !list.some((x) => x.c === c && x.n === n)) read(g, i, { c, n });
    }
    for (const key of [...behind]) {
      behind.delete(key);
      const [gid, id] = key.split('|');
      for (let some = true; some && on && groupOf(gid);) {
        let list = [];
        try { list = groupKeys('next', { gid, id, count: 16 }).list; } catch (e) {}
        // eslint-disable-next-line no-await-in-loop
        some = (await Promise.all(list.map((x) => fetchOne(gid, id, x, true)))).some(Boolean);
      }
    }
  } finally { looking = false; }
}

// ---- who is here ----

const texts = (what, t) => [...Array(NOS).keys()].map((n) => [what, t, n].join('|'));

/** Which marks say that somebody is here. */
function listen(keys = looked.keys()) {
  const s = Math.floor(relayTime() / SLOT_S);
  for (const key of keys) {
    const [gid, id] = key.split('|');
    const marks = (t, what) => groupKeys('here', { gid, id, texts: texts(what, t) }).marks;
    try {
      for (const t of [s - 1, s, s + 1]) {
        for (const what of ['here', 'gone']) marks(t, what).forEach((m, n) => board.onMark(m, () => { if (board.newer('g' + id, t, n)) board.hear(id, what === 'here', true); }));
      }
      for (const what of ['here', 'gone']) for (const m of marks(s - 2, what)) board.offMark(m);
    } catch (e) {}
  }
}

let said = 0;
function say(what) {
  if (!on || !on.shown()) return;
  const s = Math.floor(relayTime() / SLOT_S);
  if (what === 'here' && said === s) return;
  const no = board.nextNo('g', s, NOS, what === 'here');
  if (no < 0) return; // came and went that often: again in the next slot
  const text = texts(what, s)[no];
  said = what === 'here' ? s : 0;
  for (const gid of Object.keys(on.state().groups || {})) {
    if (!groupOf(gid)) continue;
    try { for (const m of groupKeys('here', { gid, texts: [text] }).marks) board.pinMark(m, false); } catch (e) {}
  }
}

function everySlot() {
  clearTimeout(hereTimer);
  hereTimer = setTimeout(everySlot, 5000 + 10000 * Math.random());
  if (!on) return;
  const s = Math.floor(relayTime() / SLOT_S);
  if (slot !== s) { listen(); slot = s; }
  if (mix.active) say('here');
}

/** The app was opened, or left. */
export function setHere(here) {
  if (!on) return;
  if (here) { listen(); say('here'); catchUp(); return; }
  said = 0;
  say('gone');
  hurry();
  saveLies();
}
/** The connection is there again. */
export const connected = () => { setTimeout(catchUp, 1500); setTimeout(tidy, 5000); };

/**
 * on: { state(): { myId, groups }, give(id, payload): on the line to that
 * person, without waking them, deliver(gid, from, text), shown(): may they see
 * that we are here }
 */
export function configureGroupLine(handlers) {
  on = handlers;
  outbox.onAck(confirmed);
  const groups = on.state().groups || {};
  try { for (const gid of groupKeys('ids', {}).ids) if (!groupOf(gid)) { groupKeys('drop', { gid }); delete known()[gid]; } } catch (e) {}
  for (const gid of Object.keys(groups)) { const g = groupOf(gid); if (g) for (const id of others(g)) lookOut(gid, id); }
  slot = 0;
  everySlot();
  give();
}

/** We left this group. */
export function leave(gid) {
  for (const key of [...looked.keys()]) if (key.startsWith(gid + '|')) forget(key);
  try { groupKeys('drop', { gid }); } catch (e) {}
  if (known()[gid]) { delete have[gid]; keep(); }
  muted(gid);
  delete quiet[gid];
  keepMuted();
}

export function reset() {
  clearTimeout(hereTimer);
  clearTimeout(giveTimer);
  clearTimeout(pendTimer);
  clearTimeout(liesTimer);
  pendTimer = null; pend = null; liesTimer = null; lies = null;
  for (const w of waits) clearTimeout(w.timer);
  on = null; have = null; quiet = null; looking = false; waits = []; slot = 0; said = 0;
  for (const m of [looked, carried, behind, going]) m.clear();
  busy.clear();
}

export default { configureGroupLine, sendToGroup, extraFor, takeAlong, setHere, connected, onLeft, catchUp, leave, reset };
