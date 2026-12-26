/**
 * Our servers. The app never talks to the relay itself, only to a middle
 * server: a GATE. There are several, and each phone keeps to one of them
 * (gates.js). A gate passes everything on to the relay without being able to
 * read it, and without telling the relay who or where we are. See mix.js.
 *
 * The gates and their keys are part of the app, like the relay's key: a phone
 * locks what a gate has to know to the key that stands here, so the relay
 * can't put a gate of its own in between.
 *
 * THE LIST. Gates are added and taken away without a new app. For that there is
 * a list of them, signed with a key that is on no server at all. Only its owner
 * can sign one, on a computer of their own (scripts/sign.html). Its public half is part of the app too. The list comes by way of
 * our gate, the same for everybody, and says:
 *
 *   v          its number. Never do we take one with a lower number than we have
 *   relay      which relay it is for. A list can't give us another one
 *   gates      all of them
 *   witnesses  who signs the key log, needed: how many of those have to
 */
import pins from './pins.json';
import { ls } from './storage';
import { call } from './vault';

// { id, host, key: { id, x25519, mlkem768 }, turn: the address of its TURN server,
//   by: the company it is at, closing: it is going to be taken away }
const gate = (g) => ({ id: g.id, link: 'wss://' + g.host + '/v1', http: 'https://' + g.host, key: g.key, turn: g.turn || null, by: g.by || '', closing: !!g.closing });

const LABEL = 'offline-gates-v1\n', MOST = 200000;

/** What the app was built with. Tests change it, and in a test build scripts/pins.mjs test does. */
const built = () => ({
  v: pins.v || 0, gates: (pins.gates || []).map(gate), witnesses: pins.witnesses,
  // How many of them must have signed. More than one once there are witnesses
  // that are not ours.
  needed: pins.needed || 1,
});

let list = null; // the newest: that, or a signed one
function now() {
  if (!list) {
    list = built();
    let kept = null;
    try { kept = read(ls('gateList')); } catch (e) {}
    if (kept && kept.v > list.v) list = kept;
  }
  return list;
}

export const at = {
  // The relay signs its weekly keys and the key log with this key, and at
  // least one witness signs the key log as well. They are part of the app, so
  // no server can swap them (scripts/pins.mjs writes them before each build).
  relayKey: pins.relay,
  listKey: pins.list || '',
  get v() { return now().v; },
  get gates() { return now().gates; }, set gates(x) { now().gates = x; },
  get witnesses() { return now().witnesses; }, set witnesses(x) { now().witnesses = x; },
  get witnessesNeeded() { return now().needed; }, set witnessesNeeded(x) { now().needed = x; },
};

export const gateBy = (id) => at.gates.find((g) => g.id === id) || null;

const isKey = (s, letters) => typeof s === 'string' && s.length === letters && /^[A-Za-z0-9+/]+=*$/.test(s);
const isHost = (s) => typeof s === 'string' && s.length < 200 && /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5}){0,2}$/.test(s);
const goodGate = (g) => !!g && Number.isInteger(g.id) && g.id > 0 && g.id < 256 && isHost(g.host) && (!g.turn || isHost(g.turn))
  && !!g.key && Number.isInteger(g.key.id) && isKey(g.key.x25519, 44) && isKey(g.key.mlkem768, 1580) && (!g.by || (typeof g.by === 'string' && g.by.length < 60));

/** { body, sig } -> what stands in it, or null if it is not good for us. */
function read(signed) {
  if (!signed || typeof signed.body !== 'string' || signed.body.length > MOST || typeof signed.sig !== 'string' || !at.listKey) return null;
  if (!call('ed.verify', { pub: at.listKey, msg: LABEL + signed.body, sig: signed.sig }).ok) return null;
  const l = JSON.parse(signed.body);
  if (l.relay !== at.relayKey || !Number.isInteger(l.v) || l.v < 1 || !Array.isArray(l.gates) || !Array.isArray(l.witnesses)) return null;
  if (!l.gates.every(goodGate) || new Set(l.gates.map((g) => g.id)).size !== l.gates.length || !l.gates.some((g) => !g.closing)) return null;
  const needed = Math.max(1, Number(l.needed) || 1);
  if (!l.witnesses.every((w) => isKey(w, 44)) || new Set(l.witnesses).size < needed) return null;
  return { v: l.v, gates: l.gates.map(gate), witnesses: [...new Set(l.witnesses)], needed };
}

/** A list came. The gates we had until now, or null when it is not newer or not good. */
export function takeList(signed) {
  let l = null;
  try { l = read(signed); } catch (e) {}
  if (!l || l.v <= now().v) return null;
  const before = now().gates;
  list = l;
  ls('gateList', { body: signed.body, sig: signed.sig });
  return before;
}
