/**
 * Presence: "online" / "last seen", end-to-end.
 *
 * It is not sent to anyone: the relay would learn who we know from that. We
 * pin it up on the board (board.js), one mark for each of our contacts, which
 * only they know again:
 *   on    I'm in the app (when it opens, and every two minutes)
 *   off   I just left it
 *   hide  forget when I was last here ("Show online status" is off)
 *
 * Someone who has not been "on" for three minutes is not online any more, also
 * if their phone died without an "off".
 *
 * Settings → Privacy → "Show online status" off: nothing is said, contacts are
 * told to forget our last seen, and we don't see anyone else's status either.
 */
import board from './board';
import { ls } from './storage';
import { knowsPerson } from '../utils/known';

export const PRES_FRESH_S = 170;         // an 'on' older than this is stale
const BEACON_MS = 120 * 1000;
const MOST = 60;                         // as many as fit in one go, with a few receipts

let ctx = null; // { getState, actions }
let fg = false;
let beaconTimer = null;

export const enabled = () => ctx && ctx.getState().settings?.presence !== false;

// Only people you know (added or wrote to) get to see it. Anyone else could
// otherwise find out when you are in the app just by having your ID.
function people() {
  const contacts = (ctx && ctx.getState().contacts) || {};
  return Object.keys(contacts).filter((id) => {
    const c = contacts[id];
    // Opened from a link and never written to: whoever made the link must not
    // learn who tapped it.
    return !id.startsWith('g_') && c && c.publicKey && !c.viaLink && knowsPerson(c) && board.knows(id);
  }).sort((a, b) => (contacts[b].lastActive || 0) - (contacts[a].lastActive || 0)).slice(0, MOST);
}
const say = (s) => { if (ctx) board.status(people(), s); };

function beacon() {
  clearTimeout(beaconTimer);
  beaconTimer = null;
  if (!fg) return;
  if (enabled()) say('on'); else board.status([], 'on'); // looks the same to the relay
  beaconTimer = setTimeout(beacon, BEACON_MS * (0.85 + 0.3 * Math.random()));
}

export function configurePresence(getState, actions) {
  ctx = { getState, actions };
}

/** App came to the foreground (true) or left it (false). */
/** Somebody can read our marks from now on: they need not wait for the next beacon. */
let fresh = null;
export function nowKnown(id) {
  if (fresh) { fresh.add(id); return; }
  fresh = new Set([id]);
  setTimeout(() => {
    const ids = people().filter((x) => fresh.has(x));
    fresh = null;
    if (ids.length && fg && enabled()) board.status(ids, 'on', true);
  }, 500);
}

export function setForeground(isFg) {
  const was = fg;
  fg = !!isFg;
  if (fg && !was) beacon();
  if (!fg) {
    clearTimeout(beaconTimer);
    beaconTimer = null;
    if (was) { if (enabled()) say('off'); else board.status([], 'off'); }
  }
}

/**
 * Settings toggle: contacts forget our "last seen" when it is turned off. Who
 * is not here now is told once, the next time we are here together.
 */
export function presenceSettingChanged(on) {
  const all = on ? [] : people();
  ls('presTold', on ? null : all.filter((id) => board.alive(id)));
  if (on) { if (fg) beacon(); } else board.status(all, 'hide');
}

/** What someone pinned up for us: 'on', 'off' or 'hide'. */
export function onStatus(id, s) {
  const c = ctx && (ctx.getState().contacts || {})[id];
  if (!c) return;
  if (!enabled()) {
    const told = ls('presTold');
    if (s !== 'on' || !Array.isArray(told) || told.includes(id) || !people().includes(id)) return;
    ls('presTold', [...told, id].slice(-1000));
    board.status([id], 'hide');
    return;
  }
  const now = Math.floor(Date.now() / 1000);
  if (s === 'hide') { if (!c.presHidden || c.online) ctx.actions.updateContact(id, { online: false, presenceAt: 0, lastSeen: 0, presHidden: true }); return; }
  if (s === 'on') ctx.actions.updateContact(id, { online: true, presenceAt: now, presHidden: false });
  else ctx.actions.updateContact(id, { online: false, presenceAt: 0, lastSeen: now });
}

// ---- display helpers -------------------------------------------------------

/** Our own status is off: we don't get to see anyone else's. */
export function statusHidden(c) {
  return !!(ctx && ctx.getState().settings?.presence === false) || !!(c && c.presHidden);
}

export function isOnline(c) {
  if (!c || statusHidden(c)) return false;
  if (c.typing) return true;
  return !!c.online && !!c.presenceAt && Date.now() / 1000 - c.presenceAt < PRES_FRESH_S;
}

export function lastSeenOf(c) {
  if (!c || statusHidden(c)) return 0;
  // Only what they chose to share, never guessed from when they wrote.
  return Math.max(c.lastSeen || 0, c.presenceAt || 0) || 0;
}

const pad2 = (n) => (n < 10 ? '0' + n : '' + n);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "just now", "5 min ago", "today at 14:02", "yesterday at 09:10", "3 Nov at 18:40". */
export function formatLastSeen(ts) {
  if (!ts) return '';
  const ms = ts < 1e12 ? ts * 1000 : ts;
  const diff = Math.max(0, Date.now() - ms);
  if (diff < 60 * 1000) return 'just now';
  if (diff < 60 * 60 * 1000) return Math.floor(diff / 60000) + ' min ago';
  const d = new Date(ms);
  const now = new Date();
  const hm = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  const y = new Date(now); y.setDate(now.getDate() - 1);
  const same = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (same(d, now)) return 'today at ' + hm;
  if (same(d, y)) return 'yesterday at ' + hm;
  const base = d.getDate() + ' ' + MONTHS[d.getMonth()];
  return (d.getFullYear() === now.getFullYear() ? base : base + ' ' + d.getFullYear()) + ' at ' + hm;
}
