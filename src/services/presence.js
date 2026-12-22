/**
 * Presence: "online" / "last seen", end-to-end encrypted.
 *
 * The relay never learns who is online for whom. Each signal is an ordinary
 * sealed, padded packet ({type:'pres', s}) that only the other phone can read:
 *   on   - I'm in the app now (sent when the app opens, every 4 min to all
 *          contacts, and every 25 s to anyone who has my chat open)
 *   off  - I just left the app (sent when it goes to the background)
 *   ping - I opened your chat: are you there? (answered with 'on' only while
 *          the app is open)
 *
 * A chat that is open pings every 25 s; no answer within 8 s means offline.
 * This is what makes "online" correct even before the first message, and
 * makes it disappear as soon as someone leaves the app.
 *
 * Settings → Privacy → "Show online status" off: nothing is sent or answered,
 * contacts are told once to forget our last seen (off + h), and we don't see
 * anyone else's status either.
 */
import { sendControl } from './messages';

export const PRES_FRESH_S = 5 * 60;      // an 'on' older than this is stale
const PING_TIMEOUT_MS = 8000;
const WATCH_MS = 2 * 60 * 1000;           // who pinged us recently
const WATCH_BEAT_MS = 25000;
const BEACON_MS = 4 * 60 * 1000;
const MAX_BROADCAST = 60;

let ctx = null; // { ws, getState, actions }
let fg = false;
const watchers = new Map(); // id -> { until, pub }
const pingTimers = new Map();
let beatTimer = null;
let beaconTimer = null;

const enabled = () => ctx && ctx.getState().settings?.presence !== false;

async function send(id, s, pubOverride, hide) {
  if (!ctx) return;
  const st = ctx.getState();
  const keys = st.myKeys;
  const c = (st.contacts || {})[id];
  const pub = pubOverride || (c && c.publicKey);
  if (!keys || !pub || (c && c.blocked)) return;
  // Opened from a link and never written to: whoever made the link must not
  // learn who tapped it.
  if (c && c.viaLink) return;
  try {
    await sendControl(ctx.ws, keys, id, pub, { type: 'pres', s, t: Math.floor(Date.now() / 1000), ...(hide ? { h: 1 } : {}) },
      hide ? { silent: true } : { ephemeral: true });
  } catch (e) { /* best-effort */ }
}

async function broadcast(s, hide) {
  if (!ctx) return;
  const contacts = ctx.getState().contacts || {};
  const ids = new Set(
    Object.keys(contacts).filter((id) => !id.startsWith('g_') && contacts[id] && contacts[id].publicKey && !contacts[id].blocked).slice(0, MAX_BROADCAST),
  );
  const now = Date.now();
  for (const [id, w] of watchers) if (w.until > now) ids.add(id);
  for (const id of ids) {
    send(id, s, watchers.get(id) && watchers.get(id).pub, hide);
    // Let the screen breathe between people. Not when leaving the app: there
    // is little time then.
    // eslint-disable-next-line no-await-in-loop
    if (s === 'on') await new Promise((r) => setTimeout(r, 0));
  }
}

function beatWatchers() {
  const now = Date.now();
  for (const [id, w] of watchers) {
    if (w.until < now) watchers.delete(id);
    else if (fg && enabled()) send(id, 'on', w.pub);
  }
}

export function configurePresence(ws, getState, actions) {
  ctx = { ws, getState, actions };
}

/** App came to the foreground (true) or left it (false). */
export function setForeground(isFg) {
  const was = fg;
  fg = !!isFg;
  clearInterval(beatTimer); beatTimer = null;
  clearInterval(beaconTimer); beaconTimer = null;
  if (!enabled()) return;
  if (fg) {
    if (!was) setTimeout(() => broadcast('on'), 600);
    beatTimer = setInterval(beatWatchers, WATCH_BEAT_MS);
    beaconTimer = setInterval(() => broadcast('on'), BEACON_MS);
  } else if (was) {
    broadcast('off');
  }
}

/** Settings toggle: say goodbye when turned off, hello when turned on. */
export function presenceSettingChanged(on) {
  if (!ctx) return;
  clearInterval(beatTimer); beatTimer = null;
  clearInterval(beaconTimer); beaconTimer = null;
  if (!fg) return;
  // Queued (silently) for contacts who are offline, so nobody keeps an old
  // "last seen" from before it was turned off.
  if (!on) { broadcast('off', true); watchers.clear(); return; }
  broadcast('on');
  beatTimer = setInterval(beatWatchers, WATCH_BEAT_MS);
  beaconTimer = setInterval(() => broadcast('on'), BEACON_MS);
}

/** The socket (re)connected while visible: tell people we're here. */
export function onReconnected() {
  if (fg && enabled()) setTimeout(() => broadcast('on'), 1200);
}

/** We opened someone's chat: ask if they're there. */
export function pingContact(id) {
  // Status off = reciprocal, like WhatsApp: we don't ask either.
  if (!ctx || !id || !fg || !enabled()) return;
  send(id, 'ping');
  clearTimeout(pingTimers.get(id));
  const sentAt = Math.floor(Date.now() / 1000);
  pingTimers.set(id, setTimeout(() => {
    const c = (ctx.getState().contacts || {})[id];
    if (!c || !c.online) return;
    if ((c.presenceAt || 0) >= sentAt) return; // they answered
    ctx.actions.updateContact(id, { online: false, lastSeen: Math.max(c.lastSeen || 0, c.presenceAt || 0) });
  }, PING_TIMEOUT_MS));
}

/**
 * A 'pres' packet arrived. Returns nothing; updates the contact.
 * `known` = they are in our contacts. Unknown senders are answered (so a
 * person who just added you sees you online) but never added as a chat.
 */
export function handlePresence(fromId, pub, data, known) {
  if (!ctx || !fromId) return;
  const now = Math.floor(Date.now() / 1000);
  const s = data && data.s;
  if (s === 'ping') {
    // Asking means they have our chat open right now.
    if (known) ctx.actions.updateContact(fromId, { online: true, presenceAt: now, presHidden: false });
    if (!fg || !enabled()) return;
    const c = (ctx.getState().contacts || {})[fromId];
    if (c && c.blocked) return;
    watchers.set(fromId, { until: Date.now() + WATCH_MS, pub: known ? null : pub });
    send(fromId, 'on', known ? null : pub);
    return;
  }
  if (!known) return;
  if (s === 'on') ctx.actions.updateContact(fromId, { online: true, presenceAt: now, presHidden: false });
  else if (s === 'off' && data.h) ctx.actions.updateContact(fromId, { online: false, presenceAt: 0, lastSeen: 0, presHidden: true });
  else if (s === 'off') ctx.actions.updateContact(fromId, { online: false, presenceAt: 0, lastSeen: now });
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
