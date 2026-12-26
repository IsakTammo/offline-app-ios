/**
 * DROPS: messages, as pieces that all look the same (server/drops.go).
 *
 * A piece is 6900 bytes, locked with a key that the relay does not have, and
 * lies there at an address that only someone with that key can work out. It
 * fits in one packet, with a stamp that pays for it and marks for the board,
 * and in one answer.
 *
 *   Our gate sees that something goes, or comes. All of them are the same size.
 *   The relay sees pieces come and go, at addresses that mean nothing. Not
 *   whose they are. It is told when everyone has one, and deletes it then.
 */
import { unb64 } from '../utils/helpers';
import mix, { MIXED, NOW } from './mix';
import { randomBytes } from './crypto';
import { along } from './board';
import { stampWas, stockStamps, takeStamp, reset as resetStamps } from './stamps';

export const PIECE = 6900;
const DROP = PIECE + 28, ADDRESS = 16; // with nonce and tag
const MARKS = 4, MARK = 8;                         // that go in the same packet
const SOON = [250, 500, 1000, 2000, 4000];         // it was said to be there, and was not: look again after so long
const AGAIN_MS = [500, 1500, 3000, 6000, 12000];
const STAMP_MS = 150;                              // until we have stamps again, look so often
const GONE_MS = [300, 1000], GONE_CALL_MS = [10000, 20000]; // what else there is to do comes first, and a call has to connect
const GONE_TRIES = 3;

const fail = (code, more) => Object.assign(new Error(code), { code, ...more });
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const about = (ms) => ms * (0.8 + 0.4 * Math.random());

let on = false;

/** Signed in? Without stamps it waits for them. */
export const canDrop = () => on;

// ---- to the relay ----

/**
 * One piece, in one packet. mark: a mark that is kept as long as the piece is,
 * for whoever has the app closed. Resolves with the relay's status, or throws
 * 'network' (nobody answered) or 'stamp' (we have none).
 */
async function putOne({ address, data, mark, call = false, wait = 20000, wanted = null }) {
  const stamp = takeStamp();
  if (!stamp) throw fail('stamp');
  // Receipts that wait go along. The places that are left say nothing.
  const { marks, lost } = along(MARKS - 1);
  const b = new Uint8Array(stamp.length + MARKS * MARK + ADDRESS + DROP);
  b.set(stamp);
  let o = stamp.length;
  [new Uint8Array(unb64(mark)), ...marks].forEach((m, i) => b.set(m, o + i * MARK));
  for (let i = 1 + marks.length; i < MARKS; i++) b.set(randomBytes(MARK), o + i * MARK);
  o += MARKS * MARK;
  b.set(address, o);
  b.set(data, o + ADDRESS);
  let r;
  try {
    r = await mix.request('PUT', '/drop', null, { data: b, raw: true, cls: call ? NOW : MIXED, wait, wanted });
  } catch (e) { lost(); throw e; }
  if (r.status === 200 || r.status === 403) stampWas(r.status === 200, stamp);
  const full = r.status === 200 && r.data[0] === 48; // the board was
  if (r.status !== 200 || full) lost();
  return full ? 503 : r.status;
}

/**
 * A message: address, data: bytes. mark: base64, tells the others that it is
 * there. there: a promise, true once it is, false when it did not get there in
 * `ms` (Infinity: as long as the app runs). stop() gives up.
 */
export function putNow({ address, data, mark, call = false, ms = 25000 }) {
  const x = { over: false };
  const until = Date.now() + ms;
  const there = (async () => {
    for (let tries = 0, none = 0; !x.over && on && Date.now() < until;) {
      let status = 0;
      try {
        // eslint-disable-next-line no-await-in-loop
        status = await putOne({ address, data, mark, call, wait: Math.max(1000, call ? 2500 : Math.min(25000, until - Date.now())), wanted: () => !x.over });
      } catch (e) { if (e.code === 'stamp') status = -1; }
      if (status === 200) return true;
      if (x.over) return false;
      // eslint-disable-next-line no-await-in-loop
      await pause(about(status < 0 ? (none++ < 20 ? STAMP_MS : 2000) : call ? 300 : AGAIN_MS[Math.min(tries++, AGAIN_MS.length - 1)]));
    }
    return false;
  })();
  return { there, stop: () => { x.over = true; } };
}

// ---- from the relay ----

/** Resolves bytes, null (not there), or throws 'network'. */
async function getOne(address, last, call) {
  const r = await mix.request('GET', '/drop?a=' + hex(address) + (last ? '&t=1' : ''), null, { raw: true, cls: call ? NOW : MIXED, wait: 20000 });
  if (r.status === 200 && r.data && r.data.length === DROP) return r.data;
  if (r.status === 404) return null;
  throw fail('network');
}
/**
 * A piece, or null when it is not there. once: it may well not be. last: we are
 * the only one that fetches it.
 */
export async function getNow(address, { once = false, last = false, call = false } = {}) {
  const looks = once ? [] : SOON;
  for (let k = 0, lost = 0; on;) {
    let got = null, down = false;
    // eslint-disable-next-line no-await-in-loop
    try { got = await getOne(address, last, call); } catch (e) { down = true; }
    if (got) return got;
    if (down ? lost++ > 8 : k >= looks.length) return null;
    // eslint-disable-next-line no-await-in-loop
    await pause(about(down ? 1000 : looks[k++]));
  }
  return null;
}

/**
 * Everyone who needs this piece has it: the relay deletes it now. Each goes by
 * itself, or the relay would see which belong together. Resolves true when it is
 * gone. If we don't get that far the relay does it alone: ten minutes after it
 * was fetched when only one needed it, else after a week.
 */
export async function dropGone(address, { call = false } = {}) {
  const [a, b] = call ? GONE_CALL_MS : GONE_MS;
  for (let k = 0; k < GONE_TRIES; k++) {
    // eslint-disable-next-line no-await-in-loop
    await pause((a + (b - a) * Math.random()) * (k + 1));
    if (!on || !mix.up) return false;
    try {
      // eslint-disable-next-line no-await-in-loop
      const { status } = await mix.request('DELETE', '/drop?a=' + hex(address), null, { prio: 2, wanted: () => on && mix.up });
      if (status !== 429 && status < 500) return true; // 405: a relay that does not know this yet
    } catch (e) {}
  }
  return false;
}

/** Signed in: from now on. */
export function startDrops(id) {
  on = true;
  stockStamps(id);
}

export function reset() {
  on = false;
  resetStamps();
}
