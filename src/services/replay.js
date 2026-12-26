/**
 * Replay protection: every SEALED2 envelope (its ephemeral key) is accepted
 * once, so the relay cannot deliver an old packet again.
 *
 * Each sender has a list of their own. When it is full the oldest entries are
 * dropped and everything at or before them is refused from then on, so nothing
 * dropped can come back. With one list for everybody, a stranger could fill it
 * and make the phone refuse what your friends sent.
 */
import { ls } from './storage';

const KEEP_S = 31 * 86400;
const MAX = 4000;           // envelopes per sender
const STRANGER_MAX = 500;   // the same for someone we have no chat or group with
const MAX_STRANGERS = 200;  // lists of strangers, the oldest goes first
const INDEX = 'seenBy';     // { [senderId]: { t: newest, s: 1 if a stranger }, _floor }
const LIST = 'seen:';       // + senderId: { [envId]: ts, _floor }
const OLD = 'seenEnv';      // the one list of earlier builds, only read

let index = null;
let old;
const lists = new Map();
const dirty = new Set();
let timer = null;

const obj = (v) => (v && typeof v === 'object' ? v : {});
const nowS = () => Date.now() / 1000;

function inOld(envId, ts) {
  if (old === undefined) {
    old = ls(OLD) || null;
    if (old && !Object.keys(old).some((k) => old[k] > nowS() - KEEP_S)) { ls(OLD, null); old = null; }
  }
  return !!old && (!!old[envId] || (!!old._floor && ts <= old._floor));
}

function save() {
  timer = null;
  const cut = nowS() - KEEP_S;
  for (const id of Object.keys(index)) {
    if (id !== '_floor' && index[id].t < cut) { delete index[id]; lists.delete(id); dirty.delete(id); ls(LIST + id, null); }
  }
  for (const id of dirty) {
    const m = lists.get(id);
    for (const k of Object.keys(m)) if (k !== '_floor' && m[k] < cut) delete m[k];
    ls(LIST + id, m);
  }
  dirty.clear();
  ls(INDEX, index);
}

/** True the first time this envelope is seen; false for a replay or anything too old. */
export function firstSighting(envId, ts, senderId, known) {
  if (!envId || !senderId || envId === '_floor' || senderId === '_floor' || !(ts > nowS() - KEEP_S)) return false;
  if (!index) index = obj(ls(INDEX));
  if (inOld(envId, ts)) return false;
  if (!index[senderId]) {
    if (index._floor && ts <= index._floor) return false;
    if (!known) {
      const strangers = Object.keys(index).filter((id) => index[id].s).sort((a, b) => index[a].t - index[b].t);
      for (const id of strangers.slice(0, Math.max(0, strangers.length - MAX_STRANGERS + 1))) {
        // Never into the future: a wrong clock must not shut out other people.
        index._floor = Math.max(index._floor || 0, Math.min(index[id].t, nowS()));
        delete index[id]; lists.delete(id); dirty.delete(id); ls(LIST + id, null);
      }
    }
  }
  if (!lists.has(senderId)) lists.set(senderId, obj(ls(LIST + senderId)));
  const m = lists.get(senderId);
  if (m[envId] || (m._floor && ts <= m._floor)) return false;
  m[envId] = Math.floor(ts);
  index[senderId] = { t: Math.max((index[senderId] || {}).t || 0, Math.floor(ts)), ...(known ? {} : { s: 1 }) };
  const keys = Object.keys(m).filter((k) => k !== '_floor');
  const max = known ? MAX : STRANGER_MAX;
  if (keys.length > max) {
    keys.sort((a, b) => m[a] - m[b]);
    for (const k of keys.slice(0, keys.length - max)) { m._floor = Math.max(m._floor || 0, m[k]); delete m[k]; }
  }
  dirty.add(senderId);
  if (!timer) timer = setTimeout(save, 2000);
  return true;
}

/** Wiped: nothing may be written back. */
export function resetReplay() {
  if (timer) clearTimeout(timer);
  timer = null; index = null; old = undefined;
  lists.clear(); dirty.clear();
}
