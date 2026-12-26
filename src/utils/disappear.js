/**
 * When a disappearing message is due. The timer starts when it is READ: for a
 * received message when we saw it (seenAt), for our own when the read receipt
 * came back (readAt; without receipts, a week after sending). Groups have no
 * read receipts, so there our own starts when it was sent, as in Signal.
 * A time-locked message never goes before it could be opened.
 */
export function isExpired(m, myId, isGroup, now = Date.now() / 1000) {
  if (!m || !m.disappear) return false;
  const own = m.own || (m.from && m.from === myId);
  if (own && isGroup && ['preparing', 'sending', 'failed'].includes(m.vstate)) return false; // not sent yet
  const base = own ? (m.readAt || (m.ts ? m.ts + (isGroup ? 0 : 7 * 86400) : 0)) : m.seenAt;
  return !!base && now - Math.max(base, (m.unlockAt || 0) / 1000) > m.disappear;
}
