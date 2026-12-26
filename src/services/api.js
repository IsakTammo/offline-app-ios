/**
 * What the app asks the relay for, apart from messages to us (websocket.js).
 *
 * Every request goes in packets by way of the middle server (mix.js): the
 * relay is never told our address, and only knows who asks when the request
 * is signed. Requests:
 *   POST /register            {identity_key} -> { user_id }
 *   GET  /people?p=&n=        a hundred people or more: everyone we look up is one of them (lookup.js)
 *   POST /keys2               signed prekey bundle + one-time prekeys (see publishKeys)
 *   POST /delete-account      signed deletion of an id (see wipe.js)
 *   POST /report              signed report of an id (see ReportSheet)
 *   GET  /prekey/{user_id}    -> { prekey_id, prekey }  (of somebody with an older app)
 *   POST /access              hash of our delivery key (see messages.js)
 *   POST /tickets             signed: the right to write to strangers (see tickets.js)
 *   GET  /log/...             the public log of everyone's keys (see keylog.js)
 *
 * Nothing here is trusted blindly: bundles are checked against the identity
 * key (crypto.verifyBundle), and every write is signed with that key.
 */

import { blog, blogError } from '../bootlog';
import { ask, relayTime, MIXED, REGISTER } from './mix';
import { noteStranger } from './gates';
import { findPerson } from './lookup';

// Every request is bounded, so a server that can't be reached never hangs the
// screen.
const WAIT_MS = 15000;

const postJson = (path, body, opts) => ask('POST', path, body, { cls: MIXED, wait: WAIT_MS, ...opts });
const getJson = (path, opts) => ask('GET', path, null, { cls: MIXED, wait: WAIT_MS, ...opts });

/**
 * Register this device's long-term identity public key.
 * @returns {Promise<string>} the server-assigned user id.
 */
export async function registerOnServer(identityKeyB64) {
  const json = await postJson('/register', { identity_key: identityKeyB64 }, { cls: REGISTER, own: true });
  const id = json.user_id || json.id;
  blog('registered on server');
  return id;
}

/**
 * Look up another user's published identity and prekeys. The relay is not told
 * whom we look for (lookup.js).
 * @returns {Promise<{user_id:string, identity_key:string, spk?:string, kem?:string, keys_sig?:string}|null>}
 */
export async function fetchIdentity(userId) {
  try {
    const { info } = await findPerson(userId);
    if (info && info.gate && info.wid) noteStranger(userId, info.gate, info.wid, info.identity_key, info.way_ts);
    return info;
  } catch (e) {
    blogError(e);
    return undefined;
  }
}

/** True only when the server answered that it does not know this id. */
export async function identityIsGone(userId) {
  try {
    return !(await findPerson(userId, false)).info;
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
  const ts = relayTime();
  const list = opks || [];
  const reqMsg = ['offline-opk-v1', userId, ts, reset ? 1 : 0, list.map((o) => o.id + ':' + o.key).join(',')].join('|');
  return postJson('/keys2', {
    user_id: userId,
    spk_id: bundle.spk_id, spk: bundle.spk, kem_id: bundle.kem_id, kem: bundle.kem,
    keys_ts: keysTs, keys_sig: bundleSig,
    opks: list, opk_reset: !!reset, ts, sig: sign(reqMsg),
  }, { own: true, prio: 1, wait: 60000 });
}

/** Fetch a one-time prekey of someone with an older app (used once, then deleted on the server). */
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
  const ts = relayTime();
  return postJson('/access', { user_id: userId, access_hash: hashB64, ts, sig: sign(['offline-access-v1', userId, hashB64, ts].join('|')) }, { own: true, prio: 1, wait: 60000 });
}

/** Report an id for spam or abuse. Only the id is sent, nothing from the chat. */
export async function reportUser(userId, reportedId, sign) {
  const ts = relayTime();
  return postJson('/report', { user_id: userId, reported_id: reportedId, ts, sig: sign(['offline-report-v1', userId, reportedId, ts].join('|')) }, { own: true });
}

/** For the signed requests of other files (push, wipe). */
export { postJson, getJson };

export default { registerOnServer, fetchIdentity, fetchPrekey, publishKeys };
