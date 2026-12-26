/**
 * THE BOARD: "there is a message for you", "delivered", "read", "typing" and
 * "online", without telling anyone who they are for.
 *
 * A packet to someone has their id on it. So as little as possible is sent to
 * anybody. It is pinned up on the relay's board as marks of 8 bytes, and every
 * phone gets all of them from its gate, the same for everyone. Only the one it
 * is for knows it again (MARKS in cryptoCore.js).
 *
 * There are two kinds. Most are only for who has the app open. Those that say
 * that a message lies ready, and receipts for someone who is not here, are
 * kept: the relay has a list of them that goes back a month, and when we open
 * the app we read on from where we were.
 *
 * The key for it is inside everything we send someone. Until they have it (we
 * have never written to them) we use theirs, if we have that: then what we say
 * starts with "back|". Someone new gets a HELLO: that stands among the kept
 * marks too, and everybody tries if it is for them (pairLine.js).
 */
import { sha256 } from '@noble/hashes/sha256';
import { b64, unb64 } from '../utils/helpers';
import { ls } from './storage';
import { makeMarks, knowMarks, dropMarks } from './crypto';
import { stampWas, takeStamp } from './stamps';
import mix, { relayTime } from './mix';

const SIZES = [4, 16, 64], KEPT = [1, 4, 16], BYTES = 8; // marks in one go: always one of these
const SOON_MS = [30, 90];                 // what comes meanwhile goes along
const STATUS_S = 240, STATUS_NOS = 12;    // a mark for "online" is good for so long, and has a number
const TYPING_S = 5;
const TIMES = 4;                          // a receipt can be said again so often, each time with another mark
const HEARD_MS = 170000;                  // someone who has the app open says so at least this often
const LATER_MS = 15 * 60 * 1000;          // a receipt that could not leave for so long is not needed
const MOST = 12000;                       // marks of receipts we wait for
const FULL_FRAME = 8192;                  // bytes of marks in one packet from the gate: more are coming
const BACK_MS = 3 * 86400 * 1000;         // so long after they first used their own key we stop looking for ours
const NEW_FOR_MS = 30 * 86400 * 1000, SAY_AGAIN_MS = 15000; // so long after we came to this phone we say it again, and how often

// A hello, as it stands among the kept marks: this mark, then its 40 bytes. The
// relay sees to it that nobody else pins that mark up.
const HELLO = sha256(new TextEncoder().encode('offline-hello-v1')).slice(0, BYTES), HELLO_LEN = 40;

let on = null;          // see configureBoard
let line = [];          // what waits to be pinned up: { mark, until, status, keep }
let slots = new Map();  // id -> { status: last slot we made marks for, typing }
let waiting = new Map(); // id -> messages we want receipts for, until we have their key
let heard = new Map();  // id -> when we last saw a mark of theirs
let told = new Map();   // id -> when they last said themselves that they are here
let left = new Map();   // id -> when they said that they leave
let order = new Map();  // who and where -> the slot and number of what they said last
let said = new Map();   // receipt -> { id, type, msgId, nos: which marks of it are used, at, kept }
let typed = new Map();  // id -> the last we said about typing
let openChat = null;

const slotOf = (s) => Math.floor(relayTime() / s);
const today = () => Math.floor(relayTime() / 86400);

// ---- what we wait for ----

// The list of a day can be long, and next to nothing in it is for us. So most
// of it is passed over after a look at the first four bytes.
const LETTERS = new Map([...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'].map((c, i) => [c, i]));
function headOf(mark) {
  let n = 0;
  for (let i = 0; i < 5; i++) n = n * 64 + LETTERS.get(mark[i]);
  return n * 4 + (LETTERS.get(mark[5]) >> 4);
}
const wanted = {
  all: new Map(), // mark -> { id, what, a, slot } or { call }
  heads: new Map(),
  get size() { return this.all.size; },
  set(mark, w) {
    if (!this.all.has(mark)) { const h = headOf(mark); this.heads.set(h, (this.heads.get(h) || 0) + 1); }
    this.all.set(mark, w);
  },
  delete(mark) {
    if (!this.all.delete(mark)) return;
    const h = headOf(mark), n = this.heads.get(h) - 1;
    if (n) this.heads.set(h, n); else this.heads.delete(h);
  },
  clear() { this.all.clear(); this.heads.clear(); },
};

// ---- who has our key ----

let have = null, back = null;
const having = () => { if (!have) { const v = ls('boardKnows'); have = v && typeof v === 'object' ? v : {}; } return have; };
/** Those we wrote to with their id on it: { [id]: since when they use their own key, or 0 }. */
const backs = () => { if (!back) { const v = ls('boardBack'); back = v && typeof v === 'object' ? v : {}; } return back; };
const hasKey = (id) => knowMarks(id, ['key']).length > 0;
/**
 * When did we last hear from them, in an envelope or by a mark made with our
 * key? { [id]: s }. An envelope from before that can still come, late or a
 * second time (the relay may have kept it), and says that they do not have our
 * key. It is not true any more, and we would write to them as to an old app.
 */
let shown = null, shownSaved = 0;
const shownAt = () => { if (!shown) { const v = ls('boardShown'); shown = v && typeof v === 'object' ? v : {}; } return shown; };
function heardFrom(id, ts) {
  if (!(ts > (shownAt()[id] || 0))) return;
  const first = !shown[id];
  shown[id] = Math.floor(ts);
  if (first || Date.now() - shownSaved > 60000) saveShown();
}
function saveShown() { shownSaved = Date.now(); if (shown) ls('boardShown', shown); }
function forgetShown(id) { if (shownAt()[id]) { delete shown[id]; ls('boardShown', shown); } }
/** They can tell our marks from others. */
export const knows = (id) => having()[id] === 1;
/** We can pin something up for them. */
export const reaches = (id) => knows(id) || hasKey(id);
/** They wrote to us, with an app from before the board. */
export const old = (id) => having()[id] === 0 && !hasKey(id);

/** Marks for them. Empty: they would not know them. */
export const marksFor = (id, texts) => (knows(id) ? makeMarks(id, texts) : knowMarks(id, texts.map((t) => 'back|' + t)));
/** What it would look like when they say it: [{ mark, i, back }], i: which of the texts. */
export function marksOf(id, texts) {
  const list = knowMarks(id, texts).map((mark, i) => ({ mark, i, back: false }));
  if (backs()[id] !== undefined) makeMarks(id, texts.map((t) => 'back|' + t)).forEach((mark, i) => list.push({ mark, i, back: true }));
  return list;
}

/** We write to them with their id on it: they may have to answer with our key. */
export function startBack(id) {
  if (backs()[id] === 0) return;
  back[id] = 0;
  ls('boardBack', back);
  slots.delete(id);
  again(id);
  if (on && on.keys) on.keys(id, false);
}
function again(id) {
  looked = 0;
  const w = waiting.get(id);
  if (w) { waiting.delete(id); for (const [m, types] of w) expect(id, m, types); }
}
/** Do they have to answer with our key? */
export const waitsBack = (id) => backs()[id] !== undefined;
/** They do not have our key any more. */
export function lost(id) {
  if (!knows(id)) return;
  delete have[id];
  forgetShown(id);
  ls('boardKnows', have);
}
/** They have a new phone: nothing they gave us is good any more, but for the key that an envelope has just brought. */
export function newPhone(id, keyIsNew = false) {
  delete having()[id];
  forgetShown(id);
  ls('boardKnows', have);
  if (backs()[id] !== undefined) { delete back[id]; ls('boardBack', back); }
  if (!keyIsNew) try { dropMarks(id); } catch (e) {}
  // What the old phone pinned up last can still come: it says nothing about the new one.
  for (const [m, w] of wanted.all) if (w.id === id) wanted.delete(m);
  for (const m of [heard, told, slots, typed]) m.delete(id);
}
/**
 * They used a key for a mark. Ours: so they have it. Theirs: so they know that
 * we have that one, and will not use ours any more. It does not say that they
 * have ours: when they wrote first, and we have only said that it came.
 */
function used(id, ours, live = false) {
  if (!ours) { if (backs()[id] === 0) { back[id] = Date.now(); ls('boardBack', back); } return; }
  if (live) heardFrom(id, relayTime());
  if (knows(id)) return;
  having()[id] = 1;
  looked = 0;
  ls('boardKnows', have);
  if (on && on.keys) on.keys(id, true);
}

/** An envelope of theirs came: it says if they have our key, and brought theirs. ts: when they wrote it (s). */
export function noteKeys(id, theyKnow, ts = relayTime()) {
  const v = theyKnow || (knows(id) && Math.floor(ts) <= (shownAt()[id] || 0)) ? 1 : 0;
  heardFrom(id, ts);
  const fresh = having()[id] !== v;
  if (fresh) { have[id] = v; ls('boardKnows', have); }
  if (slots.has(id) && !slots.get(id).full) slots.delete(id); // their key was not there yet
  again(id);
  if (on && on.keys) on.keys(id, fresh && theyKnow);
}
/** All whose key we may have. */
export const everyone = () => [...new Set([...Object.keys(having()), ...Object.keys(backs())])];
/** Who is not a contact or in a group with us any more. */
export function sweep(keep) {
  const gone = everyone().filter((id) => !keep(id));
  let was = false;
  for (const id of Object.keys(backs())) if (gone.includes(id) || (back[id] && Date.now() - back[id] > BACK_MS)) { delete back[id]; was = true; }
  if (was) ls('boardBack', back);
  if (!gone.length) return;
  for (const id of gone) {
    delete have[id];
    forgetShown(id);
    try { dropMarks(id); } catch (e) {}
    for (const m of [waiting, heard, told, left, slots, typed]) m.delete(id);
    for (const w of ['p', 'g']) order.delete(w + id);
  }
  for (const [m, w] of wanted.all) if (gone.includes(w.id)) wanted.delete(m);
  ls('boardKnows', have);
}

// ---- pin up ----

let later = null;
const soon = (ms = SOON_MS[0] + (SOON_MS[1] - SOON_MS[0]) * Math.random()) => {
  if (later && ms) return;
  clearTimeout(later);
  later = setTimeout(pump, ms);
};

function pin(one, front = false) {
  if (front) line.unshift(one); else line.push(one);
  soon();
}
function say(id, text, { front = false, ms = LATER_MS, keep = false } = {}) {
  let mark;
  try { [mark] = marksFor(id, [text]); } catch (e) { return null; }
  if (!mark) return null;
  const one = { mark, until: Date.now() + ms, keep };
  pin(one, front);
  return one;
}

/** Filled up with marks that mean nothing: how many there are says little then. */
function sheet(list, sizes) {
  const bytes = new Uint8Array(sizes.find((n) => n >= list.length) * BYTES);
  globalThis.crypto.getRandomValues(bytes);
  list.forEach((x, i) => bytes.set(new Uint8Array(unb64(x.mark)), i * BYTES));
  return bytes;
}

function post(list, path, body, opts, stamp = null) {
  const lost = () => { line = [...list, ...line]; setTimeout(soon, 2000 + 2000 * Math.random()); };
  mix.request('POST', path, body, { wait: 20000, prio: 1, ...opts }).then((r) => {
    if (stamp && (r.status === 200 || r.status === 403)) stampWas(r.status === 200, stamp);
    if (r.status !== 200) lost();
  }, lost);
}

function pump() {
  later = null;
  const t = Date.now();
  line = line.filter((x) => x.until > t);
  const kept = line.filter((x) => x.keep).slice(0, KEPT[2]);
  const stamp = kept.length ? takeStamp() : null;
  if (stamp) {
    const marks = sheet(kept, KEPT);
    const data = new Uint8Array(stamp.length + marks.length);
    data.set(stamp);
    data.set(marks, stamp.length);
    line = line.filter((x) => !kept.includes(x));
    post(kept, '/board?k=1', null, { data }, stamp);
  }
  for (const status of [true, false]) {
    const list = line.filter((x) => !!x.status === status && !x.keep).slice(0, SIZES[2]);
    if (!list.length) continue;
    line = line.filter((x) => !list.includes(x));
    post(list, '/board', { m: b64(sheet(list, SIZES)), ...(status ? { f: true } : {}) });
  }
  // Those that are left wait for stamps, or there were too many.
  if (line.length) { clearTimeout(later); later = setTimeout(pump, line.every((x) => x.keep) && !stamp ? 300 : 60); }
}

// The same mark twice would say that both came from one phone. So there are
// some to choose from.
function another(u, of) {
  const free = [...Array(of).keys()].filter((n) => !u.nos.includes(n));
  if (!free.length) return -1;
  const no = free[Math.floor(Math.random() * free.length)];
  u.nos.push(no);
  return no;
}

/** 'delivered' or 'read'. False: they would not know it, send a packet. */
export function receipt(id, type, msgId) {
  if (!reaches(id)) return false;
  const what = type + '|' + msgId;
  const u = said.get(id + what) || { id, type, msgId, nos: [] };
  said.set(id + what, u);
  if (said.size > 2000) said.delete(said.keys().next().value);
  const no = another(u, TIMES);
  u.at = Date.now();
  // For who is here it need not be kept.
  u.kept = !saysSo(id);
  if (no >= 0) say(id, what + '|' + no, { keep: u.kept });
  return true;
}

export function typing(id, yes) {
  const what = (yes ? 'typing|' : 'stopped|') + slotOf(TYPING_S);
  if (!reaches(id) || !alive(id) || typed.get(id) === what) return;
  typed.set(id, what);
  say(id, what, { front: true, ms: TYPING_S * 1000 });
}
/** The chat on the screen. */
export const watch = (id) => { openChat = id; looked = 0; };

/**
 * What we say about being here has a number that only goes up, also after the
 * app was started again. So no mark is used twice, the last one counts in
 * whatever order the relay shows them, and an old one shown again is nothing.
 * The last number of a slot is kept for leaving. -1: none left.
 */
export function nextNo(what, slot, of, here) {
  const all = ls('boardNo') || {}, u = all[what];
  const no = u && u[0] === slot ? u[1] + 1 : 0;
  if (no >= of - (here ? 1 : 0)) return -1;
  ls('boardNo', { ...all, [what]: [slot, no] });
  return no;
}
/** Is this newer than what they said last? */
export function newer(who, slot, no) {
  const k = slot * 100 + no;
  if (k <= (order.get(who) || 0)) return false;
  order.set(who, k);
  return true;
}

/** 'on', 'off' or 'hide' (forget when I was last here), to all of them at once. more: what is on its way to others stays. */
export function status(ids, s, more = false) {
  const slot = slotOf(STATUS_S);
  const no = ids.length ? nextNo('p', slot, more ? STATUS_NOS - 5 : STATUS_NOS, s === 'on') : -1;
  if (no < 0) return; // and that we have left, if that is still waiting, goes out
  if (!more) line = line.filter((x) => !x.status);
  for (const id of ids) { const one = say(id, [s, slot, no].join('|'), { front: true, ms: 60000 }); if (one) one.status = true; }
}

/**
 * Up to n of those that wait, for a packet that goes out anyway (drops.js), and
 * what to call when they got lost. Kept marks don't go that way.
 */
export function along(n) {
  const out = line.filter((x) => !x.keep && !x.status && x.until > Date.now()).slice(0, n);
  line = line.filter((x) => !out.includes(x));
  return { marks: out.map((x) => new Uint8Array(unb64(x.mark))), lost: () => { line = [...out, ...line]; soon(); } };
}
/** A mark made elsewhere (groupLine.js): that we are here. */
export const pinMark = (mark) => pin({ mark, until: Date.now() + 60000, status: true });
/** What waits goes now: we leave. */
export const flush = () => { if (line.length) soon(0); };

// ---- a new phone ----

// Somebody signs in with their code on another phone. It has their keys, but
// none of the ones others gave them. So that nobody writes to the old phone
// for days, there is a mark that everyone who has their public key can work
// out. (The relay can too, and pin it up when it likes. It knows already: the
// new phone has just told it. All it does is that we ask, see newPhone.js.)
const newPhoneMark = (pub, day) => b64(sha256(new TextEncoder().encode(['offline-new-phone-v1', pub, day].join('|'))).slice(0, BYTES));
/** again: somebody still writes to the old phone. Only if this one was new not long ago. */
export function sayNewPhone(pub, again = false) {
  const u = ls('newPhoneSaid');
  if (again && (!u || Date.now() - u.first > NEW_FOR_MS || Date.now() - u.at < SAY_AGAIN_MS)) return;
  ls('newPhoneSaid', { first: again ? u.first : Date.now(), at: Date.now() });
  pin({ mark: newPhoneMark(pub, today()), until: Date.now() + LATER_MS, keep: true });
}
/*
 * Their first message can come after we have read that they have a new phone:
 * they wrote it, changed phone, and we were away. So what we have read is kept
 * for a while, in memory, for people we get to know now.
 */
const RECENT = 512 * 1024;
let recent = [];
function remember(bytes) {
  recent.push(bytes);
  for (let n = recent.reduce((a, x) => a + x.length, 0); n > RECENT && recent.length > 1;) n -= recent.shift().length;
}
function wentBy(marks) {
  const left = new Map(marks.map((m) => [m, headOf(m)])), heads = new Set(left.values());
  for (const b of recent) {
    for (let i = 0; i + BYTES <= b.length; i += BYTES) {
      if (heads.has(((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0) && left.has(b64(b.subarray(i, i + BYTES)))) return true;
    }
  }
  return false;
}
const newPhones = new Map(); // public key -> the last day we look out for. Those we got to know today too.
function lookForNewPhones() {
  if (!on || !on.pubs) return;
  const now = today(), from = Math.max(now - 29, (place().day || now) - 1);
  for (const [id, pub] of on.pubs()) {
    const upTo = newPhones.get(pub) || 0;
    if (upTo > now) continue;
    const marks = [];
    for (let d = Math.max(from, upTo + 1); d <= now + 1; d++) marks.push(newPhoneMark(pub, d));
    for (const m of marks) wanted.set(m, { stays: true, call: () => on.newPhone(id) });
    newPhones.set(pub, now + 1);
    if (!upTo && recent.length && wentBy(marks)) on.newPhone(id);
  }
}

// ---- read ----

/** We want to know when they have this message. */
export function expect(id, msgId, types = ['delivered', 'read']) {
  let marks = [];
  const texts = types.flatMap((what) => [...Array(TIMES).keys()].map((n) => [what, msgId, n]));
  try { marks = marksOf(id, texts.map((x) => x.join('|'))); } catch (e) {}
  if (!marks.some((m) => !m.back)) {
    const w = waiting.get(id) || new Map();
    w.set(msgId, types);
    if (w.size > 100) w.delete(w.keys().next().value);
    waiting.set(id, w);
  }
  for (const m of marks) { wanted.delete(m.mark); wanted.set(m.mark, { id, what: texts[m.i][0], a: msgId, back: m.back }); }
  if (wanted.size > MOST) {
    let many = 0;
    for (const w of wanted.all.values()) if (w.a) many++;
    if (many > MOST) for (const [m, w] of wanted.all) if (w.a) { wanted.delete(m); if (--many <= MOST * 0.8) break; }
  }
}

/** The marks that people could pin up now. looked: for which moment, 0: once more. */
let looked = 0;
function lookOut() {
  const now = slotOf(STATUS_S), quick = slotOf(TYPING_S);
  if (!on || looked === quick) return;
  looked = quick;
  lookForNewPhones();
  let stale = false, few = 40; // of those who can wait, a few at a time
  for (const id of on.people()) {
    const s = slots.get(id) || { status: 0, typing: 0 };
    const add = (from, texts) => {
      const marks = marksOf(id, texts.map((x) => x.join('|')));
      for (const m of marks) wanted.set(m.mark, { id, what: texts[m.i][0], slot: texts[m.i][1], no: texts[m.i][2], quick: from, back: m.back });
      s.full = marks.some((m) => !m.back);
      return marks.length > 0;
    };
    try {
      if (s.status < now || (s.status < now + 1 && few-- > 0)) {
        const texts = [];
        for (let k = Math.max(s.status + 1, now - 1); k <= now + 1; k++) for (const w of ['on', 'off', 'hide']) for (let n = 0; n < STATUS_NOS; n++) texts.push([w, k, n]);
        if (add(false, texts)) s.status = now + 1;
        stale = true;
      }
      if (s.typing < quick + 1 && (id === openChat || alive(id))) {
        const texts = [];
        for (let k = Math.max(s.typing + 1, quick - 1); k <= quick + 1; k++) texts.push(['typing', k], ['stopped', k]);
        if (add(true, texts)) s.typing = quick + 1;
        stale = true;
      }
    } catch (e) { return; }
    slots.set(id, s);
  }
  if (stale) for (const [m, w] of wanted.all) if (w.slot && w.slot < (w.quick ? quick : now) - 1) wanted.delete(m);
}

/** How far we have read in the list of kept marks: { id: which list, at: number, day }. */
let read = null, saving = null;
const place = () => { if (!read) read = ls('boardLog') || { id: '', at: -1, day: 0 }; return read; };
function savePlace() { clearTimeout(saving); saving = null; if (read) ls('boardLog', { ...read, day: today() }); }
let last = 0; // when we got something the last time
/**
 * For the gate, when we connect. The first time: only what is new. gone: we had
 * the app open, and no connection for so long. Nobody knew, so nothing was kept
 * for us.
 */
export const from = () => {
  const p = place(), gone = last ? Math.min(180, Math.ceil((Date.now() - last) / 1000) + 5) : 0;
  return { ...(p.id ? { id: p.id } : {}), at: p.at, ...(gone > 0 ? { gone } : {}) };
};

let half = null;     // { id, at, end, bytes }: a hello of which the rest is in the next packet
let onHellos = null; // (list, live)
/** Somebody looks at the hellos (pairLine.js). */
export function watchHellos(f) { onHellos = f; }
const isHello = (b, i) => b[i] === HELLO[0] && HELLO.every((x, k) => b[i + k] === x);
/** Those in here, and where one begins that is cut off. */
function hellosIn(b) {
  const list = [];
  let i = 0;
  for (; i + BYTES <= b.length; i += BYTES) {
    if (!isHello(b, i)) continue;
    if (i + BYTES + HELLO_LEN > b.length) break;
    list.push(b64(b.subarray(i + BYTES, i + BYTES + HELLO_LEN)));
    i += HELLO_LEN;
  }
  return { list, whole: i };
}

let late = true; // what comes now was pinned up while we were away
export const connected = () => { late = true; looked = 0; };
/** Have we read all that was there when we connected? */
export const caughtUp = () => !late;

/** From our gate. 'B': of the kept ones, id(8) number(8) and then marks. 'M', 'F': marks. */
export function show(what, bytes) {
  if (!on) return;
  if (!(bytes instanceof Uint8Array) || (what === 'B' && bytes.length < 16)) return;
  last = Date.now();
  lookOut();
  if (what !== 'B') { scan(bytes, true); return; }
  const id = Array.from(bytes.subarray(0, 8), (x) => x.toString(16).padStart(2, '0')).join('');
  let at = 0;
  for (let i = 8; i < 16; i++) at = at * 256 + bytes[i];
  const marks = bytes.subarray(16), live = !late;
  scan(marks, live);
  remember(marks);
  let all = marks, from = at;
  if (half && half.id === id && half.end === at) {
    all = new Uint8Array(half.bytes.length + marks.length);
    all.set(half.bytes);
    all.set(marks, half.bytes.length);
    from = half.at;
  }
  const { list, whole } = hellosIn(all);
  // If we are gone before the rest comes, we begin with it the next time.
  half = whole < all.length ? { id, at: from + whole / BYTES, end: at + marks.length / BYTES, bytes: all.slice(whole) } : null;
  if (marks.length < FULL_FRAME) late = false;
  const first = place().id !== id;
  read = { ...place(), id, at: from + whole / BYTES };
  if (list.length && onHellos) onHellos(list, live);
  // The first time at once: without it we would only be shown what is new when
  // we come back, and not what was pinned up for us meanwhile.
  if (first) savePlace(); else if (!saving) saving = setTimeout(savePlace, 3000);
}

function scan(bytes, live) {
  for (let i = 0; i + BYTES <= bytes.length; i += BYTES) {
    if (!wanted.heads.has(((bytes[i] << 24) | (bytes[i + 1] << 16) | (bytes[i + 2] << 8) | bytes[i + 3]) >>> 0)) continue;
    const mark = b64(bytes.subarray(i, i + BYTES));
    const w = wanted.all.get(mark);
    if (!w) continue;
    if (!w.stays) wanted.delete(mark); // once: the relay could show it again
    if (w.call) { w.call(live); continue; }
    used(w.id, !!w.back, live);
    if (w.no !== undefined && !newer('p' + w.id, w.slot, w.no)) continue;
    const was = alive(w.id);
    if (w.what === 'off') gone(w.id); else if (live) sign(w.id, w.what === 'on');
    if (w.a) {
      on.receipt(w.id, w.what, w.a);
    } else if (w.what === 'typing' || w.what === 'stopped') on.typing(w.id, w.what === 'typing');
    else on.status(w.id, w.what);
    if (!was && alive(w.id) && on.here) on.here(w.id);
  }
}

// What they did right before they left may come after "off". It does not bring
// them back: they would get what we write without being woken for it.
const LEFT_MS = 10000;
function gone(id) {
  heard.delete(id);
  told.delete(id);
  left.set(id, Date.now());
  // Perhaps they left before they got to these.
  for (const u of [...said.values()]) if (u.id === id && !u.kept && u.at > Date.now() - 5000) receipt(id, u.type, u.msgId);
  if (on && on.left) on.left(id);
}
function sign(id, saidSo = false, at = Date.now()) {
  const was = left.get(id) || 0;
  if (saidSo ? was > at : Date.now() - was < LEFT_MS) return;
  if (!alive(id)) looked = 0; // now they can be typing
  heard.set(id, Date.now());
  if (saidSo) told.set(id, Date.now());
}

/** A mark that groupLine.js, pairLine.js or websocket.js waits for. call(live): was it pinned up just now? */
export const onMark = (mark, call) => { wanted.set(mark, { call }); };
export const offMark = (mark) => { wanted.delete(mark); };
/** This person used the mark of a message, made with our key or with theirs. */
export const usedKey = used;
/** Somebody in a group with us is here, or has left. said: they said so themselves. at: then, if not now. */
export function hear(id, here, saidSo = false, at) {
  const was = alive(id);
  if (here) sign(id, saidSo, at); else gone(id);
  if (!was && alive(id) && on && on.here) on.here(id);
}
export const heardAt = (id) => heard.get(id) || 0;
/** They left the app after t, and are not back. */
export const leftSince = (id, t) => (left.get(id) || 0) >= t && !alive(id);

/** Has the app open, as far as we have seen. */
export const alive = (id) => Date.now() - (heard.get(id) || 0) < HEARD_MS;
/**
 * Need they not be woken? Those who say that they are here also say when they
 * leave. Who doesn't ("Show online status" is off) leaves without a word.
 */
export const saysSo = (id) => Date.now() - (told.get(id) || 0) < HEARD_MS;

/** We leave: what we have read is remembered at once. */
export const leaving = () => { flush(); savePlace(); saveShown(); };

/**
 * handlers: { people(), status(id, s), receipt(id, type, msgId), typing(id,
 * yes), here(id), left(id), keys(id, fresh): they brought theirs, or can use
 * ours. fresh: and have ours now, pubs(): [[id, public key]], newPhone(id) }
 */
export function configureBoard(handlers) { on = handlers; }
/** After a wipe: nothing in memory may come back. */
export function reset() {
  clearTimeout(later); clearTimeout(saving);
  later = null; saving = null; read = null; half = null; onHellos = null; newPhones.clear(); recent = []; last = 0; late = true; looked = 0;
  line = []; have = null; back = null; shown = null; openChat = null; said = new Map(); typed = new Map(); wanted.clear();
  slots = new Map(); waiting = new Map(); heard = new Map(); told = new Map(); left = new Map(); order = new Map();
}

export default {
  nextNo, newer, pinMark, flush, leaving, onMark, offMark, usedKey, hear, heardAt, leftSince, knows, reaches, marksFor, marksOf, startBack, waitsBack, lost, newPhone, caughtUp, everyone, old, noteKeys, sweep, receipt,
  typing, watch, watchHellos, status, expect, show, from, connected, alive, saysSo, sayNewPhone, configureBoard, reset,
};
