/**
 * wipe — delete this identity and everything stored with it.
 *
 * Used by Settings → Wipe identity and by the auto-wipe after inactivity.
 *
 * The server is told too (POST /delete-account). The request is signed before
 * the keys are erased and kept until the server has answered, so a wipe
 * without internet still deletes the account once the phone is online.
 */
import { API_BASE } from './api';
import { blog } from '../bootlog';
import { signWithIdentity, privB64ToScalar } from './crypto';
import { ls, clearAll } from './storage';
import { clearRatchetCache } from './crypto';
import { clearBundles } from './messages';
import outbox from './outbox';
import callSession from './callSession';
import ws from './websocket';
import { resetPushRegistration } from './push';
import { wipeMedia } from './media';
import { setCallerDirectory } from '../native/CallKitModule';

const KEYS = ['pub', 'priv', 'kemPub', 'kemPriv', 'xPub', 'xPriv', 'pqPublished', 'prekeys2', 'keysPublished', 'keysTs', 'opkReset', 'seenEnv', 'myId', 'contacts',
  'groups', 'settings', 'pinnedChats', 'notes', 'lastActivity', 'blocked', 'vpending', 'dk', 'dkPublished', 'peerDk', 'dkBlocked', 'pushTokens'];
const PENDING = 'pendingDelete';

function signedRequest(who, scope) {
  // At launch the auto-wipe runs before the keys are in memory: read the store.
  const priv = (who && who.myKeys && who.myKeys.privateKey) || (ls('priv') ? privB64ToScalar(ls('priv')) : null);
  if (!who || !who.myId || !priv) return null;
  const known = ls('pushTokens') || {};
  const tokens = [known.alert, known.voip].filter(Boolean);
  const ts = Math.floor(Date.now() / 1000);
  const sig = signWithIdentity(['offline-delete-v1', who.myId, scope, tokens.join(','), ts].join('|'), priv);
  return { user_id: who.myId, scope, tokens, ts, sig };
}

/** True when the server has handled the request (or no longer knows the id). */
async function sendDelete(req) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const res = await fetch(API_BASE + '/delete-account', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
      signal: ctrl.signal,
    });
    // Only the relay's own JSON answer counts, never some web page.
    const json = await res.json().catch(() => null);
    return !!json && (json.ok === true || (res.status === 404 && json.error === 'unknown id'));
  } catch (e) {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

let sending = null;

/** Auto-wipe: has the app been left unopened longer than the chosen days? */
export function unusedTooLong(lastActivity, days) {
  return days > 0 && !!lastActivity && (Date.now() - lastActivity) / 86400000 > days;
}

/** Send every stored deletion. Resolves true when none is left. */
export function flushPendingDeletes() {
  if (sending) return sending;
  sending = (async () => {
    const tried = new Set();
    let req;
    // Re-read the list each time: a wipe may add to it while we are sending.
    while ((req = (ls(PENDING) || []).find((r) => !tried.has(r.sig)))) {
      const { sig, scope } = req;
      tried.add(sig);
      if (await sendDelete(req)) {
        const left = (ls(PENDING) || []).filter((r) => r.sig !== sig);
        ls(PENDING, left.length ? left : null);
        blog('[wipe] server confirmed (' + scope + ')');
      }
    }
    return !(ls(PENDING) || []).length;
  })().finally(() => { sending = null; });
  return sending;
}

/** The owner signed in to this id again: don't delete it after all. */
export function cancelPendingDelete(userId) {
  const left = (ls(PENDING) || []).filter((r) => r.user_id !== userId);
  ls(PENDING, left.length ? left : null);
}

/**
 * who = { myId, myKeys }. scope: 'account' deletes the id on the server for
 * good, 'phone' only forgets this phone, 'auto' deletes it unless another
 * phone still uses the id. Resolves true once the server has confirmed.
 */
export function wipeEverything(actions, who, scope) {
  let pending = ls(PENDING) || [];
  try {
    const req = signedRequest(who, scope);
    if (req) pending = [...pending, req];
  } catch (e) { blog('[wipe] could not sign: ' + (e && e.message)); }
  // End any call and close the socket first so nothing writes the old
  // identity/chats back to storage while we clear it.
  try { callSession.hangup(); } catch (e) {}
  try { ws.disconnect(); } catch (e) {}
  try { clearRatchetCache(); } catch (e) {}
  try { clearBundles(); } catch (e) {}
  try { outbox.reset(); } catch (e) {}
  try { resetPushRegistration(); } catch (e) {}
  // Reset in-memory state too, or old chats reappear under a new identity.
  try { actions.resetState(); } catch (e) {}
  try { wipeMedia(); } catch (e) {}
  try { setCallerDirectory(''); } catch (e) {}
  try { clearAll(); } catch (e) {}
  for (const k of KEYS) {
    try { ls(k, null); } catch (e) {}
  }
  if (pending.length) ls(PENDING, pending);
  return flushPendingDeletes();
}

export default { wipeEverything, flushPendingDeletes, cancelPendingDelete };
