/**
 * Offline REST client (non-WebSocket server calls).
 *
 * Talks to the relay over HTTPS at offlineapp.org. The realtime channel is
 * services/websocket.js (wss://offlineapp.org/ws). Endpoints:
 *   POST /register            {identity_key} -> { user_id }
 *   GET  /identity/{user_id}  -> { user_id, identity_key, spk_id, spk, kem_id, kem, keys_ts, keys_sig }
 *   POST /keys2               signed prekey bundle + one-time prekeys (see publishKeys)
 *   POST /delete-account      signed deletion of an id (see wipe.js)
 *   GET  /prekey/{user_id}    -> { prekey_id, prekey }  (each one-time prekey is handed out once)
 *
 * Nothing here is trusted blindly: bundles are checked against the identity
 * key (crypto.verifyBundle), and every write is signed with that key.
 */

import { blog, blogError } from '../bootlog';

export const API_BASE = 'https://offlineapp.org';

// Every request is bounded by a timeout so a slow/unreachable server can never
// hang the UI forever (this is what made "Generate my identity" spin endlessly).
const REQUEST_TIMEOUT_MS = 12000;

async function fetchWithTimeout(url, opts = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function postJson(path, body) {
  const res = await fetchWithTimeout(API_BASE + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}`);
  return res.json();
}

async function getJson(path) {
  const res = await fetchWithTimeout(API_BASE + path, { method: 'GET' });
  if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}`);
  return res.json();
}

/**
 * Register this device's long-term identity public key.
 * @returns {Promise<string>} the server-assigned user id.
 */
export async function registerOnServer(identityKeyB64) {
  const json = await postJson('/register', { identity_key: identityKeyB64 });
  const id = json.user_id || json.id;
  blog('registered on server');
  return id;
}

/**
 * Look up another user's published identity (+ KEM) key.
 * @returns {Promise<{user_id:string, identity_key:string, spk?:string, kem?:string, keys_sig?:string}|null>}
 */
export async function fetchIdentity(userId) {
  try {
    return await getJson('/identity/' + encodeURIComponent(userId));
  } catch (e) {
    blogError(e);
    return null;
  }
}

/** True only when the server answered that it does not know this id. */
export async function identityIsGone(userId) {
  try {
    const res = await fetchWithTimeout(API_BASE + '/identity/' + encodeURIComponent(userId), { method: 'GET' });
    return res.status === 404;
  } catch (e) {
    return false;
  }
}

/**
 * Publish our signed prekey bundle and, optionally, a batch of one-time
 * prekeys. bundleSig signs the bundle itself (contacts check it); the request
 * signature proves to the server that the upload comes from the id's owner.
 * reset=true tells the server to forget every one-time prekey it holds for us
 * first (after a sign-in on a new phone, the old ones can't be used).
 * @returns {Promise<{ok:boolean, opk_count:number}>}
 */
export async function publishKeys(userId, bundle, keysTs, bundleSig, opks, reset, sign) {
  const ts = Math.floor(Date.now() / 1000);
  const list = opks || [];
  const reqMsg = ['offline-opk-v1', userId, ts, reset ? 1 : 0, list.map((o) => o.id + ':' + o.key).join(',')].join('|');
  return postJson('/keys2', {
    user_id: userId,
    spk_id: bundle.spk_id, spk: bundle.spk, kem_id: bundle.kem_id, kem: bundle.kem,
    keys_ts: keysTs, keys_sig: bundleSig,
    opks: list, opk_reset: !!reset, ts, sig: sign(reqMsg),
  });
}

/** Fetch one of a user's one-time prekeys (used once, then deleted on the server). */
export async function fetchPrekey(userId) {
  try {
    return await getJson('/prekey/' + encodeURIComponent(userId));
  } catch (e) {
    return null;
  }
}

/**
 * Register the hash of our delivery key. The relay keeps only the hash and
 * lets an anonymous sender through only with the key itself.
 */
export async function publishAccess(userId, hashB64, sign) {
  const ts = Math.floor(Date.now() / 1000);
  return postJson('/access', { user_id: userId, access_hash: hashB64, ts, sig: sign(['offline-access-v1', userId, hashB64, ts].join('|')) });
}

/** Signed POST helper for other modules (push registration). */
export { postJson };

export default { API_BASE, registerOnServer, fetchIdentity, fetchPrekey, publishKeys };
