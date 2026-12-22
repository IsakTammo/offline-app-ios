/**
 * Date/time formatting for the chat UI.
 *
 * API (pinned by usage in ChatScreen):
 *   formatTime(ts)          -> "14:07"            (clock time of a message)
 *   formatDateDivider(ts)   -> "Today" | "Yesterday" | "Mon 3 Nov" | "3 Nov 2024"
 *
 *   timeLocked(msg, myId)  -> true while a received message may not be read yet
 *
 * `ts` may be seconds (crypto/message timestamps use Date.now()/1000) or
 * milliseconds; both are accepted.
 *
 * NOTE: reconstructed from usage; exact wording inferred.
 */

function toDate(ts) {
  if (ts == null) return new Date();
  // messages store ts as seconds (Date.now()/1000); detect & scale.
  const ms = ts < 1e12 ? ts * 1000 : ts;
  return new Date(ms);
}

function pad2(n) { return n < 10 ? '0' + n : '' + n; }

export function formatTime(ts) {
  const d = toDate(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function sameDay(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

export function formatDateDivider(ts) {
  const d = toDate(ts);
  const now = new Date();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);

  if (sameDay(d, now)) return 'Today';
  if (sameDay(d, yesterday)) return 'Yesterday';

  const base = `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`;
  if (d.getFullYear() !== now.getFullYear()) return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
  return base;
}

// Shown everywhere in place of a message that has not opened yet.
export const LOCKED_LABEL = 'Time-locked message';

export function timeLocked(m, myId) {
  const mine = m.own || (!!myId && m.from === myId);
  return !mine && m.unlockAt > Date.now();
}

export default { formatTime, formatDateDivider };
