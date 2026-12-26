/**
 * WAKING. Only Apple can wake a phone, and only with a token of that phone.
 * The one who holds our token sees every time somebody writes to us. It used to
 * be the relay, which sees the messages come in as well. Now it is our gate
 * (gates.js), which does not: it is not where people send from who write to us.
 *
 *   We    lock "wake the phone with this name" to the key of THEIR gate and
 *         hand it to the relay, in an ordinary packet by way of OUR gate.
 *   The relay  sees that something goes to a certain gate. Not for whom.
 *   Their gate sees which of its phones is woken. Not by whom, not from where.
 *   Apple      sees that the phone gets a notification, as with any app.
 *
 * One box can name forty phones: a group message is one box for each gate.
 *
 * Someone who does not know us is woken by another name, which stands on the
 * relay for all to see. That takes a ticket, or anybody could do it all day: the
 * gate only does it when the relay says that there was one (toStranger).
 *
 * The same way is taken when their own gate is down, or is no more: the name for
 * strangers is known to another gate. It is signed with their key, and we only go
 * by it when that is the key we know is theirs (`sure`).
 *
 * Here too: telling people when something of this changes (tellAll), a few at
 * a time and without waking anybody.
 */
import { b64, unb64 } from '../utils/helpers';
import { ls } from './storage';
import { call } from './vault';
import { at as servers, gateBy } from './servers';
import { takeTicket, ticketWas } from './tickets';
import mix, { MIXED, NOW, ask, relayTime, side } from './mix';
import { checkGates, configureGates, gateOf, home, nameForRelay, noteStranger, oldGateKnows, register, registerSide, side as sideGate, strangersWay as saidWay, wayTo as anyWay } from './gates';
import { learn } from './gateList';
import { findPerson, wayMessage } from './lookup';
import { signWithIdentity } from './crypto';

const NAMES = 40, BOXES = 3, BOX = 2048;  // names in a box, boxes in a packet
const HELLO = 40;                          // bytes, see pairLine.js
const TICKETS = 3;                         // that are refused, then it is given up
const AGAIN_AFTER_MS = 10 * 60 * 1000;     // their gate is down: another way, not more often than this for messages
const PAUSE_MS = [500, 1000, 2000, 5000, 10000, 20000];
const TELL_MS = [1500, 4000];              // between two that we tell
const TELL_SLOW_MS = [20000, 60000];       // when it is not urgent
const AGAIN_MS = [2000, 8000, 30000, 120000];

const between = ([a, b]) => a + (b - a) * Math.random();
let myId = null;
let on = null;   // { tell(id): a word to them that changes nothing, people(): everyone who has to know, trusts(id, key): is that their key? }

// ---- others ----

const sure = (id, v) => (v && on && on.trusts(id, v.k) ? v : null);
const strangersWay = (id) => sure(id, saidWay(id));
const wayTo = (id) => { const v = anyWay(id); return v && v.s ? sure(id, v) : v; };

function boxFor(gate, wids, kind, hint) {
  const r = call('big.head', { keys: gate.key, request: JSON.stringify({ w: wids, k: kind || '', ...(hint ? { h: hint } : {}) }), time: relayTime() });
  call('cell.done', { no: r.no });
  const head = new Uint8Array(unb64(r.head));
  if (head.length !== BOX) throw new Error('bad box');
  const out = new Uint8Array(1 + BOX);
  out[0] = gate.id;
  out.set(head, 1);
  return out;
}

/** Can this person be woken without their id? Yes, if they have a gate, known to us or not. */
export const canWake = (id) => gateOf(id) > 0;

const spared = new Map(); // id -> when
/** Their gate does not answer: by the name that strangers have. A ticket each. */
async function otherWay(id, gate, how) {
  if (!how.kind) {
    if (Date.now() - (spared.get(id) || 0) < AGAIN_AFTER_MS) return;
    spared.set(id, Date.now());
  }
  let v = strangersWay(id);
  if (!v || v.g === gate) {
    const { info } = await findPerson(id);
    if (!info) return;
    noteStranger(id, info.gate, info.wid, info.identity_key, info.way_ts);
    v = strangersWay(id);
  }
  if (v && v.g !== gate) await toStranger(id, { ...how, way: v });
}
/** They have a gate that is not in our list of gates: is there a newer one? */
async function newWay(ids, how) {
  await learn();
  const found = ids.filter(wayTo);
  await Promise.all([found.length ? wake(found, how) : null, ...ids.filter((id) => !wayTo(id)).map((id) => otherWay(id, 0, how))]);
}

/**
 * Wakes these people. kind: of a call ('audio', 'video', 'group_audio',
 * 'group_video'), else it is a message. Resolves when the relay has it.
 */
export async function wake(ids, { kind = '', hint = '' } = {}) {
  const at = new Map(), sends = [], lost = [], how = { kind, hint };
  for (const id of ids) {
    const v = wayTo(id);
    if (v && v.s) sends.push(toStranger(id, how));
    else if (v) at.set(v.g, [...(at.get(v.g) || []), { id, w: v.w }]);
    else if (gateOf(id)) lost.push(id);
  }
  if (lost.length) sends.push(newWay(lost, how));
  const boxes = [];
  for (const [g, all] of at) {
    for (let i = 0; i < all.length; i += NAMES) {
      const some = all.slice(i, i + NAMES);
      boxes.push({ g, ids: some.map((x) => x.id), box: boxFor(gateBy(g), some.map((x) => x.w), kind, hint) });
    }
  }
  boxes.sort(() => Math.random() - 0.5);
  for (let i = 0; i < boxes.length; i += BOXES) {
    const some = boxes.slice(i, i + BOXES);
    const data = new Uint8Array(some.length * (1 + BOX));
    some.forEach((b, k) => data.set(b.box, k * (1 + BOX)));
    sends.push(mix.request('POST', '/wake', null, { data, raw: true, cls: kind ? NOW : MIXED, wait: kind ? 8000 : 60000 }).then((r) => {
      if (r.status !== 200) return null;
      // For each box: is that gate there?
      return Promise.all(some.flatMap((b, k) => (r.data[k] === 48 ? b.ids.map((id) => otherWay(id, b.g, how).catch(() => {})) : [])));
    }));
  }
  await Promise.all(sends);
}

/** Boxes for this gate and two others, where nobody has the name that is in them: the relay does not see where they are. */
function boxesFor({ g, w }, kind, hint) {
  const other = () => b64(globalThis.crypto.getRandomValues(new Uint8Array(16)));
  const rest = servers.gates.filter((x) => x.id !== g && x.key).sort(() => Math.random() - 0.5).slice(0, BOXES - 1);
  return [boxFor(gateBy(g), [w], kind, hint), ...rest.map((x) => boxFor(x, [other()], kind, hint))].sort(() => Math.random() - 0.5);
}
/**
 * What takes a ticket: hello, if there is one (see pairLine.js), and the
 * notification, if not silent. True once the relay has it. ms: how long to try.
 * way: where they are, if not where they said themselves.
 */
export async function toStranger(id, { hello = null, kind = '', hint = '', silent = false, ms = 60000, way = null } = {}) {
  let v = way || wayTo(id);
  const until = Date.now() + ms;
  if (!v && gateOf(id) && await learn()) v = wayTo(id);
  if (!v || (!hello && silent)) return false;
  let ticket = null, rest = null;
  for (let i = 0, refused = 0; myId && Date.now() < until;) {
    try {
      // eslint-disable-next-line no-await-in-loop
      if (!ticket) ticket = await takeTicket(myId, !!kind);
      if (!rest) {
        const boxes = silent ? [] : boxesFor(v, kind, hint);
        rest = new Uint8Array(1 + (hello ? HELLO : 0) + boxes.length * (1 + BOX));
        if (hello) { rest[0] = 1; rest.set(new Uint8Array(unb64(hello)), 1); }
        boxes.forEach((b, k) => rest.set(b, 1 + (hello ? HELLO : 0) + k * (1 + BOX)));
      }
      const t = new Uint8Array(unb64(ticket)), data = new Uint8Array(t.length + rest.length);
      data.set(t);
      data.set(rest, t.length);
      // The same ticket with the same again is good, if the answer got lost.
      // eslint-disable-next-line no-await-in-loop
      const { status } = await mix.request('POST', '/hello', null, { data, cls: kind ? NOW : MIXED, wait: kind ? 4000 : 20000 });
      if (status === 200 || status === 403) ticketWas(status === 200);
      if (status === 200) return true;
      if (status === 400) return false;
      if (status === 403) {
        ticket = null;
        if (++refused > TICKETS) return false;
        continue;
      }
    } catch (e) { if (e.code === 'ticket') return false; }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, kind ? 300 : PAUSE_MS[Math.min(i++, PAUSE_MS.length - 1)]));
  }
  return false;
}

// ---- us ----

const tokens = () => ls('pushTokens') || {};

/** What our gate is told when we connect. At another one (ours is away) we are nobody. */
export const hereWe = () => (mix.away || !home().id ? {} : register(tokens()));
side.us = () => (sideGate().id ? registerSide(tokens()) : {});
export const tokensChanged = () => { mix.here(hereWe()); tellHome(); side.tell(); };
/**
 * While another gate stands in for ours, ours is the one that wakes us. If it
 * is back it has to know that we have left the app, or it waits first: we could
 * have lost the connection. And if we go by a new name now.
 */
export function tellHome() {
  if (mix.away && home().id) mix.tellGate(home(), { ...register(tokens()), o: 'bg' }).catch(() => {});
}

/**
 * The relay has to know our side gate (gates.js), for strangers and for what
 * comes with our id on it: a mark on the board then tells us (websocket.js), and
 * that gate wakes us. It learns of us in the same moment, by way of that gate.
 */
let telling = null;
let told = null;
/** Called when the relay knows. */
export function onTold(f) { told = f; }
/** What strangers get to read: signed, and the day from which it holds. Not when we last said so. */
function ourWay(id, gate, wid) {
  let w = ls('ourWay');
  if (!w || w.g !== gate || w.w !== wid) ls('ourWay', w = { g: gate, w: wid, t: Math.floor(relayTime() / 86400) * 86400 });
  return { way_ts: w.t, way: signWithIdentity(wayMessage(id, gate, wid, w.t)) };
}
/** again: once a day, whether it changed or not (daily.js). It may have lost it. */
export function tellRelay(id = myId, again = false) {
  myId = id;
  if (telling || !id || !sideGate().id) return;
  const box = ls('inbox') || { key: b64(globalThis.crypto.getRandomValues(new Uint8Array(32))), n: 0 };
  const now = [id, sideGate().id, nameForRelay(), box.key].join('|');
  if (ls('wakebox') === now && !again) return;
  telling = (async () => {
    for (let i = 0; ; i++) {
      try {
        const ts = relayTime(), wid = nameForRelay(), gate = sideGate().id;
        side.tell();
        // eslint-disable-next-line no-await-in-loop
        await ask('POST', '/wakebox', { user_id: id, gate, wid, key: box.key, ts, sig: signWithIdentity(['offline-wakebox-v1', id, gate, wid, box.key, ts].join('|')), ...ourWay(id, gate, wid) }, { own: true, prio: 1, wait: 60000 });
        if (!ls('inbox')) ls('inbox', box);
        ls('wakebox', [id, gate, wid, box.key].join('|'));
        if (told) told();
        break;
      } catch (e) {
        if (i >= AGAIN_MS.length || myId !== id) break; // at the next start
        // eslint-disable-next-line no-await-in-loop
        await new Promise((r) => setTimeout(r, AGAIN_MS[i]));
      }
    }
  })().finally(() => { telling = null; if (myId === id && ls('wakebox') && !String(ls('wakebox')).startsWith([id, sideGate().id, nameForRelay()].join('|'))) tellRelay(id); });
}

// ---- telling people ----

let timer = null;
/** Everyone who writes to us has to know: a new name, another gate, new keys. now: the old one works no more. */
export function tellAll(now = false) {
  const ids = on ? on.people() : [];
  ls('tellWay', { now: now || !!(ls('tellWay') || {}).now, ids });
  next();
}
/** They heard it in something else that we sent them. */
export function heardWay(id) {
  const t = ls('tellWay');
  if (t && t.ids && t.ids.includes(id)) ls('tellWay', { ...t, ids: t.ids.filter((x) => x !== id) });
}
function next() {
  clearTimeout(timer);
  const t = ls('tellWay');
  if (!t || !t.ids || !t.ids.length) { if (t) ls('tellWay', null); return; }
  timer = setTimeout(async () => {
    const list = (ls('tellWay') || {}).ids || [];
    if (on && mix.up && mix.active && list.length) {
      const id = list[Math.floor(Math.random() * list.length)];
      let ok = false;
      try { ok = await on.tell(id); } catch (e) {}
      if (ok) heardWay(id);
    }
    next();
  }, between(t.now ? TELL_MS : TELL_SLOW_MS));
}

let checks = null;
/** Has one of our people the same gate as we? */
export function lookAtGates() {
  if (!on) return;
  for (const x of checkGates()) {
    mix.tellGate(x.gate, { s: x.s, o: 'forget' }).then(() => oldGateKnows(x), () => {});
  }
}

export function startWaking(id, handlers) {
  myId = id;
  on = handlers;
  configureGates({
    me: () => myId,
    matters: handlers.matters,
    trusts: handlers.trusts,
    // ours: false when it is only the side gate that is another.
    moved: (ours, gone) => { if (ours) mix.move(); else mix.reopen(); side.shut(); tellRelay(); if (ours) tellAll(gone); },
  });
  tellRelay(id);
  clearInterval(checks);
  checks = setInterval(lookAtGates, 30 * 60 * 1000);
  next();
}
export function reset() {
  clearTimeout(timer);
  clearInterval(checks);
  myId = null;
  on = null;
  told = null;
  spared.clear();
}
