/**
 * SOMEBODY HAS SIGNED IN ON ANOTHER PHONE. They say so on the board (see
 * sayNewPhone in board.js), or they have not answered for days. The new phone
 * has none of what they shared with us: everything starts from the beginning,
 * with their id on it, and what they have not confirmed goes again.
 *
 * Whom we still have to ask about is kept. Else what we write to them would go
 * to the old phone for a day, when the app is closed just then.
 */
import { ls } from './storage';
import { knowPhone, otherPhone } from './messages';
import pairLine from './pairLine';
import board from './board';
import outbox from './outbox';
import { forgetWay } from './gates';

const KEY = 'askPhone';
const TRIES = 8, AGAIN_MS = [2000, 20000];
const OVER_MS = 60000;

let on = null;
const asking = new Set();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * handlers: { matters(id), pubOf(id), dropSession(id), flush(id) }. ms: within
 * this time somebody is asked about. Not all of their contacts at the same
 * moment, but at once when something waits for them.
 */
export function configureNewPhone(handlers, ms = 20000) {
  on = handlers;
  for (const id of ls(KEY) || []) askNewPhone(id, ms);
}

/** silent: they have not answered for more than a day. */
export async function askNewPhone(id, ms, silent = false) {
  if (!on || asking.has(id) || !on.matters(id)) return;
  asking.add(id);
  const list = ls(KEY) || [], mine = on;
  if (!list.includes(id)) ls(KEY, [...list, id]);
  for (const until = Date.now() + ms * Math.random(); Date.now() < until && !outbox.waits(id);) await wait(Math.min(400, Math.max(1, until - Date.now()))); // eslint-disable-line no-await-in-loop
  await pairLine.caughtUp(id); // what the old one wrote
  let yes = null;
  for (let i = 0; i < TRIES && yes === null && on === mine; i++) {
    if (i) await wait(Math.min(AGAIN_MS[1], AGAIN_MS[0] * 2 ** (i - 1))); // eslint-disable-line no-await-in-loop
    yes = await otherPhone(id, on.pubOf(id)).catch(() => null); // eslint-disable-line no-await-in-loop
  }
  asking.delete(id);
  if (on !== mine || yes === null) return; // the next time the app is opened
  ls(KEY, (ls(KEY) || []).filter((x) => x !== id));
  if (!yes) { if (silent && pairLine.giveUp(id) && outbox.newPhone(id)) on.flush(id); return; }
  on.dropSession(id);
  pairLine.newPhone(id);
  board.newPhone(id);
  forgetWay(id);
  knowPhone(id, on.pubOf(id));
  if (outbox.newPhone(id)) on.flush(id);
}

/** They could not open what we wrote, and have lost the session: all they have not confirmed goes again. */
const startedOver = new Map();
export function startOver(id) {
  if (!on || Date.now() - (startedOver.get(id) || 0) < OVER_MS) return;
  startedOver.set(id, Date.now());
  if (outbox.newPhone(id)) on.flush(id);
}

/** After a wipe. */
export function reset() { on = null; asking.clear(); startedOver.clear(); }
