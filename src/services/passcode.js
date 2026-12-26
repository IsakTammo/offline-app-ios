/**
 * App lock: wrong tries are counted, also after the app was closed, and after
 * a few of them there is a wait that grows. A 4-digit code would otherwise be
 * guessed by hand in an afternoon.
 */
import { ls } from './storage';

const KEY = 'pinTries'; // { n, at, wait }
const FREE = 4; // wrong tries before the first wait
const WAITS_S = [30, 60, 300, 900, 3600]; // then one hour for every try

let shown = false;
/** Is the passcode screen in front of the app? What arrives then has not been read. */
export const lockShown = () => shown;
export const setLockShown = (on) => { shown = !!on; };

/** Seconds left to wait before the next try (0 when it may be made). */
export function pinWait() {
  const t = ls(KEY);
  if (!t || !t.wait) return 0;
  // A clock that was set back does not make the wait longer than it was.
  const gone = Math.max(0, (Date.now() - t.at) / 1000);
  return Math.max(0, Math.ceil(t.wait - gone));
}

/** One try. Returns { ok, error }. A try during the wait is not even compared. */
export function tryPin(pin, passcode) {
  if (pinWait() > 0) return { ok: false, error: waitText() };
  if (pin === passcode) { ls(KEY, null); return { ok: true, error: null }; }
  const n = ((ls(KEY) || {}).n || 0) + 1;
  const wait = n < FREE + 1 ? 0 : WAITS_S[Math.min(n - FREE - 1, WAITS_S.length - 1)];
  ls(KEY, { n, at: Date.now(), wait });
  return { ok: false, error: wait ? waitText() : 'Wrong passcode' };
}

/** "Too many tries. Wait 4:32", or null. */
export function waitText() {
  const s = pinWait();
  if (!s) return null;
  return `Too many tries. Wait ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

