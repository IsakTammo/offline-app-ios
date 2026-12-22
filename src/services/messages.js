import { ls } from './storage';
import {
  encryptMessageDR,
  decryptMessageDR,
  encryptControl,
  decryptControl,
  sessionPeerKey,
  newMediaKey,
  mediaSeal,
  mediaOpen,
  padToBucket,
  unpadFromBucket,
  encryptSealed2,
  decryptSealed2,
  makeCapsule,
  kemTag,
  isDummyMessage,
  getCachedRatchet,
  dropRatchet,
  verifyBundle,
  randomHex,
  DR_TAG,
  CTL_TAG,
  DUMMY_MARKER,
} from './crypto';
import { ls as lsStore } from './storage';
import { b64, unb64 } from '../utils/helpers';
import outbox from './outbox';
import { fetchIdentity, fetchPrekey, publishAccess } from './api';
import { sha256 } from '@noble/hashes/sha256';
import { hmac } from '@noble/hashes/hmac';

const API_BASE = 'https://offlineapp.org';

// Works with both WebSocketService (has .isConnected + .send(obj)) and raw WebSocket
function wsReady(ws) {
  if (!ws) return false;
  if (typeof ws.isConnected !== 'undefined') return ws.isConnected;
  return ws.readyState === WebSocket.OPEN;
}

function rawSend(ws, obj) {
  if (!ws) return;
  if (typeof ws.isConnected !== 'undefined') {
    // Call packets skip the socket's random delay: they must connect fast.
    ws.send(obj, !!(obj && (obj.call_signal || obj.call_terminal)));
  } else {
    ws.send(JSON.stringify(obj));
  }
}

/*
 * SEALED SENDER (SEALED2). Every packet, calls included, is sealed to the
 * recipient: our id and key are INSIDE the envelope, and the envelope can
 * only be made with our identity private key, so the recipient knows it is
 * really from us. It goes to the relay's anonymous POST /send, which is not
 * tied to our account: the relay sees only who it's for. If that fails, the
 * same sealed packet goes over our (authenticated) socket. Nothing is ever
 * sent unsealed.
 */
let sealCtx = { myId: null, getKey: null, getMyKeys: null, getState: null };
export function configureSealedSender(myId, getKey, getMyKeys, getState) {
  sealCtx = { myId: myId || null, getKey: getKey || null, getMyKeys: getMyKeys || null, getState: getState || null };
}

/*
 * DELIVERY KEYS (like Signal's "sealed sender" access keys). Each of us has a
 * random key; the relay keeps only its hash. The anonymous POST /send needs
 * the RECIPIENT's key, so only people we have written to (who got our key
 * inside an encrypted message) can reach us without signing in. Everyone
 * else goes over their own signed-in connection, where the relay can limit
 * them (this stops anonymous ring and queue spam). Blocking someone makes a
 * new key, so they lose it.
 */
export function myDeliveryKey() {
  let dk = lsStore('dk');
  if (typeof dk !== 'string' || dk.length < 16) {
    const k = new Uint8Array(16);
    globalThis.crypto.getRandomValues(k);
    dk = b64(k);
    lsStore('dk', dk);
  }
  return dk;
}
export function rotateDeliveryKey() {
  lsStore('dk', null);
  return myDeliveryKey();
}
/** Tell the relay the hash of our current delivery key (once per key). */
export async function publishDeliveryKey(myId, sign) {
  const dk = myDeliveryKey();
  const tag = myId + '|' + dk;
  if (lsStore('dkPublished') === tag) return;
  const hashB64 = b64(sha256(new Uint8Array(unb64(dk))));
  await publishAccess(myId, hashB64, sign);
  lsStore('dkPublished', tag);
}
function peerDks() {
  const v = lsStore('peerDk');
  return v && typeof v === 'object' ? v : {};
}
export function rememberPeerDk(id, dk) {
  if (!id || !dk) return;
  const all = peerDks();
  if (all[id] === dk) return;
  all[id] = dk;
  lsStore('peerDk', all);
}
/*
 * CALLER HINT for the lock screen. The wake-up push can't say who is calling
 * (the relay doesn't know). So the ringing offer carries a one-time tag:
 * HMAC(recipient's delivery key, our id | random nonce). Only the recipient's
 * phone, which knows its own delivery key, can match it to one of its
 * contacts and show the name at once. The relay sees a different random tag
 * every call and can't tell who it is or link two calls.
 */
export function callHintFor(myId, peerId) {
  const dk = peerDks()[peerId];
  if (!dk || !myId) return null;
  try {
    const nonce = new Uint8Array(12);
    globalThis.crypto.getRandomValues(nonce);
    const idBytes = new TextEncoder().encode(myId + '|');
    const msg = new Uint8Array(idBytes.length + nonce.length);
    msg.set(idBytes, 0); msg.set(nonce, idBytes.length);
    const tag = hmac(sha256, new Uint8Array(unb64(dk)), msg).slice(0, 16);
    return b64(nonce) + '.' + b64(tag);
  } catch (e) { return null; }
}
function forgetPeerDk(id, dk) {
  const all = peerDks();
  if (all[id] !== dk) return;
  delete all[id];
  lsStore('peerDk', all);
}

/*
 * Keys of people who are not saved contacts (group members we never added,
 * someone who wrote first): looked up once from the relay and kept here, so
 * a message to them is never dropped for want of a key.
 */
const knownKeys = new Map();
export function learnKey(id, pub) {
  if (id && typeof pub === 'string' && pub) knownKeys.set(id, pub);
}
async function keyFor(id, hint) {
  if (hint) return hint;
  const k = sealCtx.getKey ? sealCtx.getKey(id) : null;
  if (k) return k;
  if (knownKeys.has(id)) return knownKeys.get(id);
  for (let i = 0; i < 4; i++) {
    const info = await fetchIdentity(id);
    if (info && typeof info.identity_key === 'string' && info.identity_key) {
      knownKeys.set(id, info.identity_key);
      rememberBundle(id, info.identity_key, info);
      return info.identity_key;
    }
    if (i < 3) await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
  }
  return null;
}

/*
 * Every envelope is locked with the recipient's current ML-KEM prekey as well
 * (see SEALED2 in crypto.js). The packets of one call share one secret, so
 * call set-up stays fast; everything else gets a new one each time.
 */
const callCapsules = new Map(); // "call|id" -> { kem, cap, at }
const CAPSULE_MS = 10 * 60 * 1000;
function capsuleFor(to, kem, callKey) {
  if (!callKey) return makeCapsule(kem);
  const k = callKey + '|' + to;
  const have = callCapsules.get(k);
  if (have && have.kem === kem && Date.now() - have.at < CAPSULE_MS) return have.cap;
  const cap = makeCapsule(kem);
  callCapsules.delete(k);
  callCapsules.set(k, { kem, cap, at: Date.now() });
  if (callCapsules.size > 120) callCapsules.delete(callCapsules.keys().next().value);
  return cap;
}

/** Our signed prekeys are on the server now (called after publishing). */
export function notePublished(bundle, keysTs, keysSig) {
  lsStore('myBundle', { ...bundle, keys_ts: keysTs, keys_sig: keysSig });
  lsStore('sealTag', kemTag(bundle.kem));
}

/** A packet from someone says which ML-KEM key they have now. */
function notePeerKeys(id, pub, tag, ts) {
  const slot = bundleSlot(id, pub);
  if (slot.bundle) {
    if (!tag || ts * 1000 < slot.at - 300000) return; // sent before we last asked
    if (kemTag(slot.bundle.kem) === tag) {
      if (Date.now() - ts * 1000 < 120000) { slot.at = Date.now(); slot.stale = false; }
      return;
    }
    // Not the one we know: a new phone or the weekly change. Ask once.
    if (slot.asked && slot.asked.tag === tag && Date.now() - slot.asked.at < CALL_BUNDLE_MS) return;
    slot.asked = { tag, at: Date.now() };
    slot.stale = true;
  }
  peerBundle(id, pub, CTL_BUNDLE_MS, true).catch(() => {});
}

async function seal(obj, recipientPub, { retry = false, callKey = null } = {}) {
  const keys = sealCtx.getMyKeys ? sealCtx.getMyKeys() : null;
  if (!keys || !keys.privateKey || !sealCtx.myId) throw new Error('not signed in');
  // Ringing, or not confirmed the first time: they may have a new phone.
  const bundle = await peerBundle(obj.to_id, recipientPub, obj.call_kind || retry ? CALL_BUNDLE_MS : CTL_BUNDLE_MS, true);
  if (!bundle) throw new Error('no post-quantum key for this person yet');
  return encryptSealed2(
    sealCtx.myId, keys.privateKey, keys.pubB64, recipientPub, capsuleFor(obj.to_id, bundle.kem, callKey),
    obj.ciphertext, undefined, { dk: myDeliveryKey(), tag: lsStore('sealTag') },
  );
}

const sendDelay = () => new Promise((r) => setTimeout(r, 30 + Math.floor(Math.random() * 171)));

// A phone that just woke may still hold a dead connection, where a request
// hangs. A call packet that gets no reply is sent once more, still
// anonymously (a second copy is ignored by the recipient). Not the packet
// that makes the phone ring: that could ring twice, and the caller re-sends
// its offer without ringing anyway.
const CALL_POST_TIMEOUTS_MS = [2500, 5000];

async function postSealed(obj, access) {
  const retry = (obj.call_signal || obj.call_terminal) && !obj.call_kind;
  if (!retry || typeof AbortController === 'undefined') return postSealedOnce(obj, access);
  for (let i = 0; ; i++) {
    const ctrl = new AbortController();
    let timedOut = false;
    const t = setTimeout(() => { timedOut = true; try { ctrl.abort(); } catch (e) {} }, CALL_POST_TIMEOUTS_MS[i]);
    try {
      return await postSealedOnce(obj, access, ctrl.signal);
    } catch (e) {
      if (!timedOut || i + 1 >= CALL_POST_TIMEOUTS_MS.length) throw e;
    } finally { clearTimeout(t); }
  }
}

async function postSealedOnce(obj, access, signal) {
  const res = await fetch(API_BASE + '/send', {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      to_id: obj.to_id, ciphertext: obj.ciphertext, ephemeral: !!obj.ephemeral, access,
      ...(obj.silent ? { silent: true } : {}),
      // Call hints (no names, no sender): so the relay can ring the phone and
      // hold the call setup for a few seconds while it wakes.
      ...(obj.call_kind ? { call_kind: obj.call_kind } : {}),
      ...(obj.call_hint ? { call_hint: obj.call_hint } : {}),
      ...(obj.call_signal ? { call_signal: true } : {}),
      ...(obj.call_terminal ? { call_terminal: true } : {}),
    }),
  });
  if (res.status === 401) { forgetPeerDk(obj.to_id, access); throw new Error('send 401'); }
  if (!res.ok) throw new Error('send ' + res.status);
}

/**
 * Send a sealed packet: anonymously when we hold the recipient's delivery
 * key, otherwise (or if that fails) over our signed-in socket. The packet is
 * sealed either way; the relay never sees who sent it inside.
 */
async function deliver(ws, sealed) {
  const access = peerDks()[sealed.to_id];
  if (access) {
    try { await postSealed(sealed, access); return; } catch (e) {}
  }
  rawSend(ws, sealed);
}

async function sealAndSend(ws, obj, pubHint, { delay = true, ...how } = {}) {
  const pub = await keyFor(obj.to_id, pubHint);
  if (!pub || !sealCtx.myId) throw new Error('no key for recipient'); // never send unsealed
  const sealed = { ...obj, ciphertext: await seal(obj, pub, how) };
  if (delay) await sendDelay(); // anti-timing jitter
  await deliver(ws, sealed);
}

function wsSend(ws, obj, pubHint, how = {}) {
  if (!obj) return;
  // Calls are sealed too: the server sees who a call is for, never who is
  // calling. (Group names are not sent in the clear either.)
  const isCall = 'call_terminal' in obj || obj.call_signal || obj.call_kind;
  if (isCall && 'caller_label' in obj) { obj = { ...obj }; delete obj.caller_label; }
  // Calls: no delay, they must connect fast.
  sealAndSend(ws, obj, pubHint, { ...how, delay: !isCall }).catch((e) => console.warn('[send]', e && e.message));
}

/** Sealed send that resolves once the packet has left (for big uploads, one at a time). */
export async function sendSealedNow(ws, obj, pub) {
  await sealAndSend(ws, obj, pub, { delay: false });
}

/**
 * A control packet (see CT1 in crypto.js): receipts, typing, online status and
 * the like. Same size and same way out as a real message. `flags` are the
 * relay's: ephemeral (never queued), silent (no push).
 */
export async function sendControl(ws, myKeys, id, pub, payload, flags = {}, opts = {}) {
  const enc = await encryptControl(
    id, pub, typeof payload === 'string' ? payload : JSON.stringify(payload), myKeys,
    () => controlBundle(id, pub, opts.fresh ? CALL_BUNDLE_MS : CTL_BUNDLE_MS),
  );
  wsSend(ws, { to_id: id, ciphertext: 'msg|' + myKeys.pubB64 + '|' + enc, ...flags }, pub);
}

/** Cover traffic goes out exactly like real messages (sealed, anonymous). */
export async function sendCover(ws, toId) {
  const keys = sealCtx.getMyKeys ? sealCtx.getMyKeys() : null;
  const pub = sealCtx.getKey ? sealCtx.getKey(toId) : null;
  if (!keys || !pub) return;
  await sendControl(ws, keys, toId, pub, DUMMY_MARKER, { ephemeral: true });
}

/**
 * Open a SEALED2 envelope addressed to us. resolveSender(id, pub) decides
 * whether pub is the key we trust for id. Returns the packet with the
 * AUTHENTICATED sender (from_id, senderPub) and send time, or null for
 * anything else: unsealed packets, old SEALED1 packets and forgeries are
 * all dropped. The server's from_id is never used.
 */
export async function unsealPacket(msg, myKeys, resolveSender) {
  if (!msg || typeof msg.ciphertext !== 'string' || !msg.ciphertext.startsWith('SEALED2\n') || !myKeys) return null;
  try {
    const o = await decryptSealed2(myKeys.privateKey, myKeys.pubB64, msg.ciphertext, resolveSender);
    const now = Date.now() / 1000;
    if (o.ts > now + 300) return null; // from the future: not trusted
    learnKey(o.senderId, o.senderPubB64);
    if (o.deliveryKey) rememberPeerDk(o.senderId, o.deliveryKey);
    notePeerKeys(o.senderId, o.senderPubB64, o.keyTag, o.ts);
    return { ...msg, from_id: o.senderId, senderPub: o.senderPubB64, sealedTs: o.ts, envId: o.envId, ciphertext: o.payload, sealed: true };
  } catch (e) {
    return null;
  }
}

// Replay protection: every SEALED2 envelope (its ephemeral key) is accepted
// once. When the list is full the oldest entries are dropped and everything
// at or before them is refused from then on, so nothing evicted can come back.
const SEEN_KEY = 'seenEnv';
const SEEN_MAX = 4000;
const SEEN_KEEP_S = 31 * 86400;
let seen = null;
let seenSaveTimer = null;
function seenMap() {
  if (!seen) { const v = lsStore(SEEN_KEY); seen = v && typeof v === 'object' ? v : {}; }
  return seen;
}
/** True the first time this envelope is seen; false for a replay or anything too old. */
export function firstSighting(envId, ts) {
  const now = Date.now() / 1000;
  if (!envId || !(ts > now - SEEN_KEEP_S)) return false;
  const m = seenMap();
  if (m[envId] || envId === '_floor') return false;
  if (m._floor && ts <= m._floor) return false;
  m[envId] = Math.floor(ts);
  const keys = Object.keys(m).filter((k) => k !== '_floor');
  if (keys.length > SEEN_MAX) {
    keys.sort((a, b) => m[a] - m[b]);
    const drop = keys.slice(0, keys.length - SEEN_MAX);
    for (const k of drop) { m._floor = Math.max(m._floor || 0, m[k]); delete m[k]; }
  }
  if (!seenSaveTimer) {
    seenSaveTimer = setTimeout(() => {
      seenSaveTimer = null;
      const cut = Date.now() / 1000 - SEEN_KEEP_S;
      for (const k of Object.keys(seen)) if (k !== '_floor' && seen[k] < cut) delete seen[k];
      lsStore(SEEN_KEY, seen);
    }, 2000);
  }
  return true;
}

export function saveContacts(contacts) {
  if (!contacts) return;
  // Always persist the live ratchet (see crypto.js ratchetCache), whichever
  // copy of the contacts map the caller holds.
  const out = {};
  for (const id of Object.keys(contacts)) {
    const c = contacts[id];
    const r = getCachedRatchet(id);
    out[id] = r && c && c.ratchet !== r ? { ...c, ratchet: r } : c;
  }
  ls('contacts', out);
}

export function saveGroups(groups) {
  ls('groups', groups);
}

// Double Ratchet encryption advances shared per-contact state; two encrypts
// interleaving across awaits (a send and a resend) would corrupt it. Run every
// DR encrypt one at a time.
let drChain = Promise.resolve();
function serialDR(fn) {
  const p = drChain.then(fn, fn);
  drChain = p.catch(() => {});
  return p;
}

// PQXDH needs the peer's SIGNED prekey bundle (and, when the server has one,
// a one-time prekey) before a session opens. The bundle signature is checked
// against the identity key we already trust for that contact, so the server
// cannot hand out keys of its own.
const bundleLookupAt = {};
export async function ensureBundle(contactId, contacts) {
  const c = contacts[contactId];
  if (!c || !c.publicKey) return;
  const r = getCachedRatchet(contactId);
  const open = r && (r.initiator ? r.sendChainKeyB64 : (r.earlySendCkB64 || r.peerDhPubB64));
  if (open) return; // session (or early chain) already set up
  // They told us they have new keys (see notePeerKeys): the saved ones won't do.
  const slot = bundleSlot(contactId, c.publicKey);
  const known = slot.bundle && !slot.stale && sessionAge(slot.bundle) ? slot.bundle : null;
  const changed = !!c.bundle && (slot.stale || (!!known && known.kem !== c.bundle.kem));
  const fresh = !changed && c.bundle && Date.now() / 1000 - (c.bundle.ts || 0) < 6 * 86400;
  if (fresh && c.opk) return;
  if (!changed && bundleLookupAt[contactId] && Date.now() - bundleLookupAt[contactId] < 15000 && c.bundle) return;
  bundleLookupAt[contactId] = Date.now();
  let bundle = known || c.bundle || null;
  try {
    const info = await fetchIdentity(contactId);
    if (info && info.identity_key === c.publicKey) {
      const b = rememberBundle(contactId, c.publicKey, info);
      if (b) bundle = b;
    }
  } catch (e) {}
  let opk = changed ? null : c.opk || null;
  if (!opk && bundle) {
    try {
      const p = await fetchPrekey(contactId);
      if (p && p.prekey_id && p.prekey && unb64(p.prekey).length === 32) opk = { id: p.prekey_id, key: p.prekey };
    } catch (e) {}
  }
  const { opk: _old, ...rest } = c;
  contacts[contactId] = { ...rest, ...(bundle ? { bundle } : {}), ...(opk ? { opk } : {}) };
}

/*
 * Signed prekeys for the envelope around every packet, for control packets
 * where there is no session, and for calls.
 * A call asks the server again (they may have a new phone since last time);
 * the lookup starts as soon as you press call, so it costs no time.
 */
const CTL_BUNDLE_MS = 6 * 86400 * 1000;
const CALL_BUNDLE_MS = 10 * 60 * 1000;
const BUNDLE_WAIT_MS = 1500;
const bundles = {}; // id -> { pub, bundle, at, failedAt, p, since, stale, asked }
const sessionAge = (b) => Date.now() / 1000 - (b.ts || 0) < 30 * 86400;

function bundleSlot(id, pub) {
  if (!bundles[id] || bundles[id].pub !== pub) {
    const s = lsStore('cb:' + id);
    bundles[id] = s && s.pub === pub && s.bundle ? { ...s } : { pub, bundle: null, at: 0 };
  }
  return bundles[id];
}

/** Remember what the server said about someone (after checking the signature). */
export function rememberBundle(id, pub, info) {
  if (!info || info.identity_key !== pub) return null;
  const b = verifyBundle(pub, id, info, true);
  if (!b) return null;
  const slot = bundleSlot(id, pub);
  // Never back to an older one, unless they say themselves that they have it.
  const older = slot.bundle && (slot.bundle.ts || 0) > b.ts && !(slot.asked && slot.asked.tag === kemTag(b.kem));
  if (older) { slot.at = Date.now(); slot.stale = false; return sessionAge(slot.bundle) ? slot.bundle : null; }
  slot.bundle = b;
  slot.at = Date.now();
  slot.stale = false;
  lsStore('cb:' + id, { pub, bundle: b, at: slot.at });
  const ids = lsStore('cbIds') || [];
  if (!ids.includes(id)) lsStore('cbIds', [...ids, id]);
  return sessionAge(b) ? b : null;
}

/** After a wipe: nothing in memory may come back. */
export function clearBundles() {
  for (const id of Object.keys(bundles)) delete bundles[id];
  callCapsules.clear();
}

/** They reset, or are gone: ask the server again next time. */
export function forgetBundle(id) {
  delete bundles[id];
  if (lsStore('cb:' + id)) lsStore('cb:' + id, null);
}

/** Drop stored prekeys of people who are neither contacts nor in our groups. */
export function sweepBundles(keep) {
  const ids = lsStore('cbIds') || [];
  const left = ids.filter((id) => keep(id));
  if (left.length === ids.length) return;
  ids.filter((id) => !left.includes(id)).forEach(forgetBundle);
  lsStore('cbIds', left);
}

/** `sealing`: for an envelope any age will do; a session needs a recent one. */
async function peerBundle(id, pub, maxAgeMs, sealing = false) {
  const slot = bundleSlot(id, pub);
  const fits = (b) => (b && (sealing || sessionAge(b)) ? b : null);
  if (slot.bundle && !slot.stale && Date.now() - slot.at < maxAgeMs) return fits(slot.bundle);
  const pause = maxAgeMs === CTL_BUNDLE_MS ? (sealing ? 5000 : 60000) : 0;
  if (!slot.p && !(slot.failedAt && Date.now() - slot.failedAt < pause)) {
    const asked = Date.now();
    slot.since = asked;
    slot.p = fetchIdentity(id)
      .then((info) => {
        rememberBundle(id, pub, info);
        const now = bundleSlot(id, pub);
        return now.at >= asked ? now.bundle : null;
      })
      .catch(() => null)
      .then((b) => { slot.p = null; slot.failedAt = b ? 0 : Date.now(); return b; });
  }
  // What we have from before still works for weeks, unless they changed phone.
  const c = (appState().contacts || {})[id];
  const usable = fits(slot.bundle) || fits(c && c.publicKey === pub ? c.bundle : null);
  if (!slot.p) return usable;
  if (!usable) return fits(await slot.p);
  const left = Math.max(0, BUNDLE_WAIT_MS - (Date.now() - slot.since));
  return fits(await Promise.race([slot.p, new Promise((r) => setTimeout(() => r(null), left))])) || usable;
}
const controlBundle = (id, pub, maxAgeMs) => peerBundle(id, pub, maxAgeMs);

/** About to call someone: look up their current prekeys while the call is set up. */
export function prepareCall(id, pub) {
  if (id && pub) controlBundle(id, pub, CALL_BUNDLE_MS).catch(() => {});
}

export function generateMessageId() {
  return Date.now().toString(36) + randomHex(6);
}

export async function sendMessage(ws, myKeys, myId, contactId, contacts, text, options = {}, saveContactsCb) {
  // Our WebSocketService queues while reconnecting and flushes on open, so a
  // message typed during a reconnect is still delivered (it used to be
  // marked "queued" and then never sent at all).
  const offline = !wsReady(ws);
  if (offline && !(ws && typeof ws.isConnected !== 'undefined')) {
    return { queued: true, msg: { id: generateMessageId(), text, ts: Date.now() / 1000, sent: false } };
  }

  let contact = contacts[contactId];
  if (!contact || !contact.publicKey) {
    // Look the key up rather than fail (a contact created from an incoming
    // message by an earlier build may have been saved without it).
    try {
      const info = await fetchIdentity(contactId);
      if (info && info.identity_key) {
        contact = { ...(contact || { messages: [] }), publicKey: info.identity_key };
        contacts[contactId] = contact;
      }
    } catch (e) {}
  }
  if (!contact || !contact.publicKey) {
    throw new Error('Contact has no public key');
  }
  await ensureBundle(contactId, contacts);

  const msgId = generateMessageId();
  const ts = Date.now() / 1000;

  const payload = options.rawPayload || JSON.stringify({
    type: 'msg',
    text,
    id: msgId,
    ts,
    ...(options.replyTo ? { replyTo: options.replyTo } : {}),
    ...(options.disappear ? { disappear: options.disappear } : {}),
    ...(options.unlockAt ? { unlockAt: options.unlockAt } : {}),
  });

  // SECURITY: DR must succeed or fail loudly. Never downgrade to FS on the
  // send path — a silent fallback would create an encryption hole.
  const encrypted = await serialDR(() => encryptMessageDR(
    contactId, payload, contacts, myKeys,
    saveContactsCb || (() => saveContacts(contacts)),
  ));

  const innerPayload = 'msg|' + myKeys.pubB64 + '|' + encrypted;

  // Sealed (SEALED2) in wsSend.
  wsSend(ws, { to_id: contactId, ciphertext: innerPayload });
  // Keep it until the recipient's receipt proves it arrived (see outbox.js).
  try {
    const pid = options.rawPayload ? JSON.parse(payload).id : msgId;
    if (pid) outbox.addPending(contactId, pid, payload);
  } catch (e) {}

  return {
    queued: offline,
    msg: {
      id: msgId,
      text,
      ts,
      sent: true,
      delivered: false,
      read: false,
      own: true,
      replyTo: options.replyTo || null,
      disappear: options.disappear || 0,
      unlockAt: options.unlockAt || 0,
    },
  };
}

// Types allowed in a control packet. Real content (text, voice, photos,
// videos, reactions, deletes) must come through the Double Ratchet.
const CTL_TYPES = new Set([
  'typing', 'stop-typing', 'delivered', 'read', 'key_reset', 'call', 'pres', 'vneed',
]);

/**
 * Decrypt one packet that unsealPacket has already authenticated
 * (msg.from_id / msg.senderPub come from inside the SEALED2 envelope).
 */
export async function handleIncomingMessage(msg, myKeys, contacts, myId, saveContactsCb) {
  if (!msg || !msg.sealed || !msg.ciphertext || !msg.from_id || !msg.senderPub) return null;
  const senderId = msg.from_id;
  const senderPub = msg.senderPub;
  const ciphertext = msg.ciphertext;

  // Inner header "<type>|<senderPub>|<payload>": the key must be the one the
  // envelope was sealed with.
  const parts = ciphertext.split('|');
  if (parts.length < 3 || !['msg', 'call', 'voice'].includes(parts[0])) return null;
  const outerType = parts[0];
  if (parts[1] !== senderPub) return null;
  // A Double Ratchet message has no '|' in it; group data may follow one.
  const isDR = parts[2].startsWith(DR_TAG + '\n');
  const encPayload = isDR ? parts[2] : parts.slice(2).join('|');
  const boxData = isDR ? parts[3] : null;

  // Blocked contacts: silently drop their messages (no delivery, no receipt).
  // In a group we share, their group messages still arrive.
  const blocked = !!(contacts[senderId] && contacts[senderId].blocked);
  if (blocked && !sharesGroup(senderId)) return null;

  // Someone who is not a contact must not be saved as one by the session.
  const stranger = !contacts[senderId];
  if (!contacts[senderId]) {
    contacts[senderId] = { publicKey: senderPub, messages: [] };
  } else if (!contacts[senderId].publicKey) {
    contacts[senderId] = { ...contacts[senderId], publicKey: senderPub };
  } else if (contacts[senderId].publicKey !== senderPub) {
    return null; // never accept a different key for a saved contact
  }

  const isCtl = encPayload.startsWith(CTL_TAG + '\n');
  if (!isDR && !isCtl) return null;
  // After a session reset, old Double Ratchet messages (a replay) are refused.
  const resetAt = contacts[senderId].resetAt || lsStore('rtReset:' + senderId) || 0;
  if (isDR && resetAt && msg.sealedTs < resetAt - 120) return null;
  // Every envelope is accepted once: a replay by the relay is dropped before
  // it can touch the session (and can't trigger a reset either).
  if (!firstSighting(msg.envId, msg.sealedTs)) return null;

  let plaintext;
  try {
    // Control packets don't touch the session, so they don't wait for it.
    plaintext = isCtl
      ? await decryptControl(senderId, senderPub, encPayload, myKeys)
      : await serialDR(() => decryptMessageDR(
        senderId, encPayload, contacts, myKeys,
        stranger ? null : saveContactsCb || (() => saveContacts(contacts)), msg.sealedTs,
      ));
  } catch (e) {
    console.warn('[msg] Decrypt failed:', e.message);
    if (e.code === 'STALE') return null;
    if (isDR) return { senderId, senderPubB64: senderPub, type: '__key_reset_needed__', sealedTs: msg.sealedTs };
    return null;
  }

  if (isDummyMessage(plaintext)) return null;

  let parsed;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    parsed = { type: 'msg', text: plaintext, ts: Date.now() / 1000 };
  }
  if (!parsed || typeof parsed !== 'object') return null;

  if (outerType === 'call' && !parsed.type) {
    parsed.type = 'call';
    if (parsed.sig && !parsed.signal) parsed.signal = parsed.sig;
  }
  if (isCtl && !CTL_TYPES.has(parsed.type)) return null;
  if (parsed.type === 'gbox') {
    try { parsed = openBox(parsed, boxData); } catch (e) { return null; }
  }
  if (blocked && (parsed.type === 'ginv' || (!GROUP_TYPES.has(parsed.type) && !['delivered', 'read', 'key_reset'].includes(parsed.type)))) return null;

  if (parsed.type === 'call' && parsed.keys && typeof parsed.keys === 'object') {
    rememberBundle(senderId, senderPub, { ...parsed.keys, identity_key: senderPub });
    delete parsed.keys;
  }

  // Nothing inside may claim to come from someone else.
  const { senderId: _ignored, senderPubB64: _ignored2, ...rest } = parsed;
  return {
    ...rest,
    senderId,
    senderPubB64: senderPub,
    sealedTs: msg.sealedTs,
    viaDR: isDR,
  };
}

export async function sendTypingIndicator(ws, myKeys, contactId, contacts, isTyping) {
  if (!wsReady(ws)) return; // stale "typing" is worse than none
  const contact = contacts[contactId];
  if (!contact?.publicKey) return;

  try {
    await sendControl(ws, myKeys, contactId, contact.publicKey, { type: isTyping ? 'typing' : 'stop-typing' }, { ephemeral: true });
  } catch (e) {
    // Typing indicators are best-effort
  }
}

export async function sendKeyReset(ws, myKeys, contactId, contacts) {
  if (!wsReady(ws)) return;
  const contact = contacts[contactId];
  if (!contact?.publicKey) return;
  try {
    // The session is gone, so this one always brings its own handshake.
    await sendControl(ws, myKeys, contactId, contact.publicKey, { type: 'key_reset' }, {}, { fresh: true });
  } catch {}
}

/**
 * Resend outbox entries (unconfirmed 1:1 messages). Each copy is freshly
 * encrypted and sent as a live-only packet: the first copy was already queued
 * on the relay if the recipient was offline, so a resend must not queue (or
 * push) again. The recipient de-duplicates by id and re-sends its receipt.
 */
export async function resendPending(ws, myKeys, contacts, entries, saveContactsCb) {
  if (!ws || !myKeys || !entries || !entries.length) return 0;
  let sent = 0;
  for (const e of entries) {
    if (e.gid) {
      const payload = outbox.groupPayload(e.id);
      if (!payload) { outbox.ack(e.to, e.id); continue; }
      if (inFlight.has(e.to + '|' + e.id)) continue;
      try {
        await sendGroupCopy(ws, myKeys, e.to, e.id, payload, payload.length > BOX_OVER ? makeBox(e.id, payload) : null, e.sent);
        outbox.markTried(e);
        sent += 1;
      } catch (err) { outbox.markTried(e, false); }
      continue;
    }
    const contact = contacts[e.to];
    if (!contact || !contact.publicKey || contact.blocked) { outbox.forget(e.to); continue; }
    try {
      await ensureBundle(e.to, contacts);
      const encrypted = await serialDR(() => encryptMessageDR(
        e.to, e.payload, contacts, myKeys,
        saveContactsCb || (() => saveContacts(contacts)),
      ));
      wsSend(ws, { to_id: e.to, ciphertext: 'msg|' + myKeys.pubB64 + '|' + encrypted, ephemeral: true }, contact.publicKey, { retry: true });
      outbox.markTried(e);
      sent += 1;
    } catch (err) {
      outbox.markTried(e);
    }
  }
  return sent;
}

export async function sendReceipt(ws, myKeys, contactId, contacts, msgId, type = 'delivered') {
  // No connectivity check: our socket service queues while reconnecting.
  const contact = contacts[contactId];
  if (!contact?.publicKey) return;

  try {
    await sendControl(ws, myKeys, contactId, contact.publicKey, { type, id: msgId }, { ephemeral: true });
  } catch (e) {
    // Receipts are best-effort
  }
}

// Tell a 1:1 peer that we just screenshotted / screen-recorded the chat, so
// both sides see the same "<id> took a screenshot of chat" system line. Goes
// like a message: if they are offline they see it when they come back.
export async function sendScreenshotNotice(ws, myKeys, myId, contactId, contacts, notice = 'screenshot', saveContactsCb) {
  if (!contacts[contactId]?.publicKey) return;
  const payload = JSON.stringify({ type: 'notice', id: 'n-' + generateMessageId(), notice, ts: Date.now() / 1000 });
  try {
    await sendMessage(ws, myKeys, myId, contactId, contacts, '', { rawPayload: payload }, saveContactsCb);
  } catch (e) { /* best-effort */ }
}

/**
 * "Delete for everyone". 1:1: an encrypted, outbox-backed request (so it
 * still lands if they are offline). Group: through the group channel.
 * Receivers only delete a message that the requester sent.
 */
export async function sendDeleteForEveryone(ws, myKeys, myId, contactId, contacts, msgId, saveContactsCb) {
  outbox.ack(contactId, msgId); // never resend the message being deleted
  const payload = JSON.stringify({ type: 'del', id: 'del-' + generateMessageId(), target: msgId, ts: Date.now() / 1000 });
  return sendMessage(ws, myKeys, myId, contactId, contacts, '', { rawPayload: payload }, saveContactsCb);
}

/** "Delete chat for both": the other side clears this conversation too. */
export async function sendDeleteChatForBoth(ws, myKeys, myId, contactId, contacts, saveContactsCb) {
  const payload = JSON.stringify({ type: 'delchat', id: 'delchat-' + generateMessageId(), ts: Date.now() / 1000 });
  return sendMessage(ws, myKeys, myId, contactId, contacts, '', { rawPayload: payload }, saveContactsCb);
}

// A reaction goes like a message, so someone who is offline still sees it when
// they come back. emoji '' removes ours; only the latest one counts.
export async function sendReaction(ws, myKeys, myId, contactId, contacts, msgId, emoji, saveContactsCb) {
  if (!contacts[contactId]?.publicKey) return;
  const prefix = 'r-' + msgId + '-';
  outbox.forgetPrefix(prefix);
  const payload = JSON.stringify({ type: 'reaction', id: prefix + generateMessageId(), target: msgId, emoji: emoji || '', ts: Date.now() / 1000 });
  try {
    await sendMessage(ws, myKeys, myId, contactId, contacts, '', { rawPayload: payload }, saveContactsCb);
  } catch (e) {
    // best-effort
  }
}

/*
 * GROUPS. There is no group key. Every group message goes to each member
 * through the Double Ratchet session we have with that member, exactly like a
 * 1:1 message (the way Signal first did groups): a new key for every message
 * and every member, forward secrecy, healing and post-quantum protection.
 * Someone who is removed simply gets nothing more, and an old message can't be
 * opened with anything the phones still hold.
 *
 * Members need not be contacts. Their session is kept by crypto.js under
 * their id; their identity key is looked up once and then pinned to it.
 *
 * Something big (a photo) is encrypted once with its own random key, and only
 * that key goes through the sessions; the sealed data follows in the same
 * packet, after the last '|'.
 */
export const GROUP_TYPES = new Set(['gmsg', 'gdel', 'greact', 'gnotice', 'ginv', 'gupd']);
const BOX_OVER = 4000; // characters; smaller payloads go straight in the ratchet

function memberIds(members) {
  return (members || []).map((m) => (typeof m === 'string' ? m : m && m.id)).filter(Boolean);
}

function appState() { return (sealCtx.getState && sealCtx.getState()) || {}; }

/** Is this person in a group with us (that we have not left)? */
export function sharesGroup(id) {
  const groups = appState().groups || {};
  return Object.keys(groups).some((g) => groups[g] && !groups[g].kicked && memberIds(groups[g].members).includes(id));
}

const peerInfo = {}; // people who are not contacts: { publicKey, bundle, opk }

async function sendSession(id) {
  const c = (appState().contacts || {})[id];
  if (c && c.publicKey) return { [id]: { ...c } };
  const pub = sessionPeerKey(id) || await keyFor(id);
  if (!pub) throw new Error('no key for member');
  if (!peerInfo[id] || peerInfo[id].publicKey !== pub) peerInfo[id] = { publicKey: pub };
  return { [id]: { ...peerInfo[id] } };
}

function makeBox(id, payload) {
  const k = newMediaKey();
  const ct = mediaSeal(k, padToBucket(new TextEncoder().encode(payload)), 'gbox|' + id);
  return { head: JSON.stringify({ type: 'gbox', id, k: b64(k) }), data: b64(ct) };
}

function openBox(box, data) {
  const pt = mediaOpen(new Uint8Array(unb64(box.k)), new Uint8Array(unb64(data)), 'gbox|' + box.id);
  const inner = JSON.parse(new TextDecoder().decode(unpadFromBucket(new Uint8Array(pt))));
  if (!inner || inner.id !== box.id || !GROUP_TYPES.has(inner.type)) throw new Error('bad group data');
  return inner;
}

const inFlight = new Set(); // "to|id" being sent right now

async function sendGroupCopy(ws, myKeys, to, id, payload, box, ephemeral) {
  const tag = to + '|' + id;
  if (inFlight.has(tag)) return;
  inFlight.add(tag);
  try {
    const map = await sendSession(to);
    await ensureBundle(to, map);
    if (peerInfo[to]) { peerInfo[to] = { publicKey: map[to].publicKey, bundle: map[to].bundle }; }
    const enc = await serialDR(() => encryptMessageDR(to, box ? box.head : payload, map, myKeys, null));
    // A request that hangs must not hold up the other members.
    await Promise.race([
      sealAndSend(ws, {
        to_id: to,
        ciphertext: 'msg|' + myKeys.pubB64 + '|' + enc + (box ? '|' + box.data : ''),
        ...(ephemeral ? { ephemeral: true } : {}),
      }, map[to].publicKey, { retry: !!ephemeral }),
      new Promise((r) => setTimeout(r, 15000)),
    ]);
  } finally {
    inFlight.delete(tag);
  }
}

/**
 * Send one group payload to `targets`. Returns once it is safely in the
 * outbox; the copies leave in the background, a few at a time. A member whose
 * copy fails or gets no receipt is tried again by the outbox.
 */
function groupFanOut(ws, myKeys, groupId, payloadObj, targets) {
  const { id } = payloadObj;
  const payload = JSON.stringify(payloadObj);
  const tos = [...new Set(targets)].filter((m) => m && m !== sealCtx.myId);
  outbox.addGroup(groupId, id, payload, tos);
  const box = payload.length > BOX_OVER ? makeBox(id, payload) : null;
  const left = [...tos];
  const worker = async () => {
    while (left.length) {
      const to = left.shift();
      try {
        // eslint-disable-next-line no-await-in-loop
        await sendGroupCopy(ws, myKeys, to, id, payload, box, false);
        outbox.markSent(to, id);
      } catch (e) { console.warn('[group] copy not sent yet:', e && e.message); }
      // Let the screen breathe between members.
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 0));
    }
  };
  return Promise.all(Array.from({ length: Math.min(6, tos.length) }, worker));
}

/** Screenshot / recording notice to the whole group. */
export async function sendGroupScreenshotNotice(ws, myKeys, myId, groupId, group, notice = 'screenshot') {
  if (!group || !group.members) return;
  groupFanOut(ws, myKeys, groupId, {
    type: 'gnotice', id: 'gn-' + generateMessageId(), notice, groupId, ts: Date.now() / 1000,
  }, memberIds(group.members));
}

export async function sendGroupDelete(ws, myKeys, myId, groupId, group, msgId) {
  if (!group || !group.members) return;
  outbox.ack(null, msgId); // never resend the message being deleted
  groupFanOut(ws, myKeys, groupId, {
    type: 'gdel', id: 'gd-' + generateMessageId(), target: msgId, groupId, ts: Date.now() / 1000,
  }, memberIds(group.members));
}

export async function sendGroupReaction(ws, myKeys, myId, groupId, group, msgId, emoji) {
  if (!group || !group.members) return;
  const prefix = 'gr-' + msgId + '-';
  outbox.forgetPrefix(prefix); // only our latest reaction counts
  groupFanOut(ws, myKeys, groupId, {
    type: 'greact', id: prefix + generateMessageId(), target: msgId, emoji: emoji || '', groupId, ts: Date.now() / 1000,
  }, memberIds(group.members));
}

export async function sendGroupMessage(ws, myKeys, myId, groupId, group, text, options = {}) {
  if (!group || !group.members) throw new Error('Group has no members');
  const msgId = options.id || generateMessageId();
  const ts = Date.now() / 1000;
  groupFanOut(ws, myKeys, groupId, {
    ...(options.extra || {}),
    type: 'gmsg',
    text,
    id: msgId,
    ts,
    groupId,
    ...(options.replyTo ? { replyTo: options.replyTo } : {}),
    ...(options.image ? { image: options.image } : {}),
    ...(options.disappear ? { disappear: options.disappear } : {}),
    ...(options.unlockAt ? { unlockAt: options.unlockAt } : {}),
  }, memberIds(group.members));
  return {
    queued: false,
    msg: { id: msgId, text, ts, sent: true, own: true, disappear: options.disappear || 0, unlockAt: options.unlockAt || 0 },
  };
}

/**
 * Invite members to a group (name, members, owner). The id is stable per
 * group, so re-sending is harmless: the outbox keeps it until each member's
 * receipt arrives. `onlyTo` limits it to some members.
 */
export async function sendGroupInvite(ws, myKeys, contacts, group, onlyTo) {
  if (!group || !group.id) return;
  groupFanOut(ws, myKeys, group.id, {
    id: 'ginv-' + group.id,
    type: 'ginv',
    groupId: group.id,
    name: group.name,
    members: memberIds(group.members),
    creator: group.creator,
    ts: Date.now(),
  }, onlyTo ? memberIds(onlyTo) : memberIds(group.members));
}

/**
 * Owner's change to a group: members added/removed, a new name or ownership
 * handed over. `change` = { kind: 'add'|'remove'|'owner'|'rename', target }.
 * A removed member gets the new member list too, so their app marks the group
 * as left.
 */
export async function sendGroupUpdate(ws, myKeys, contacts, group, recipients, change) {
  if (!group || !group.id) return;
  // Nothing that still waits for a removed member may reach them later.
  if (change && change.kind === 'remove') outbox.forgetGroup(group.id, change.target);
  groupFanOut(ws, myKeys, group.id, {
    id: 'gupd-' + group.id + '-' + generateMessageId(),
    type: 'gupd',
    groupId: group.id,
    name: group.name,
    members: memberIds(group.members),
    creator: group.creator,
    change,
    ts: Date.now(),
  }, memberIds(recipients));
}

// Groups we left ourselves. The others are not told, so their messages are
// confirmed (or they would be sent again and again) and thrown away.
export function noteLeftGroup(gid) {
  const l = (lsStore('leftGroups') || []).filter((x) => x !== gid);
  lsStore('leftGroups', [...l, gid].slice(-200));
  outbox.forgetGroup(gid);
}
export function hasLeftGroup(gid) { return (lsStore('leftGroups') || []).includes(gid); }
export function rejoinedGroup(gid) {
  if (hasLeftGroup(gid)) lsStore('leftGroups', lsStore('leftGroups').filter((x) => x !== gid));
}

// ── Call signalling ─────────────────────────────────────────────────────────
// Wire format:
//   msg|<myPub>|CT1(JSON{ type:'call', sig, signal, data, senderId, ts })
// `data` is a JSON STRING:
//   offer  → {"sdp":{type,sdp},"withVideo":bool,"callId":..., group fields?}
//   answer → {type,sdp}      ice → RTCIceCandidate JSON
//   end / decline → callId string
// Relay hints (plaintext, reveal nothing about content):
//   call_kind     on the ringing offer only → triggers the VoIP push / CallKit
//   call_signal   offer/answer/ice → relay replays them to a socket that
//                 connects a few seconds later (a phone woken by VoIP push)
//   call_terminal end/decline/... → never replayed onto a new call
//   ephemeral     everything except offer/answer/ice (never queued / pushed)
const TERMINAL_SIGNALS = ['end', 'hangup', 'decline', 'reject', 'busy', 'missed'];

function callPacket(myKeys, peerId, encrypted, signalType, opts = {}) {
  const sig = signalType === 'ice-candidate' ? 'ice' : signalType;
  const negotiation = sig === 'offer' || sig === 'answer' || sig === 'ice';
  const packet = {
    to_id: peerId,
    ciphertext: 'msg|' + myKeys.pubB64 + '|' + encrypted,
    ephemeral: !negotiation,
    call_signal: negotiation,
    call_terminal: TERMINAL_SIGNALS.includes(sig),
  };
  if (opts.callKind) packet.call_kind = opts.callKind;
  if (opts.callHint) packet.call_hint = opts.callHint;
  if (opts.callerLabel) packet.caller_label = opts.callerLabel;
  return packet;
}

// The ringing offer brings our signed prekeys: whoever answers from the lock
// screen needs no lookup first.
function ringKeys(opts) {
  const keys = opts.callKind ? lsStore('myBundle') : null;
  return keys ? { keys } : {};
}
function encryptCall(myKeys, peerId, pub, payload, opts) {
  return encryptControl(peerId, pub, payload, myKeys, () => controlBundle(peerId, pub, CALL_BUNDLE_MS),
    { call: true, ring: !!opts.callKind, live: !!opts.live });
}

function encodeCallData(data) {
  if (data == null) return '';
  return typeof data === 'string' ? data : JSON.stringify(data);
}

export function sendGroupCallSignal(ws, myKeys, myId, peerId, contacts, signalType, data, groupId, members, opts = {}) {
  const contact = contacts[peerId];
  if (!contact?.publicKey || !myKeys) return;
  const sig = signalType === 'ice-candidate' ? 'ice' : signalType;
  const payload = JSON.stringify({
    type: 'call',
    sig,
    signal: sig,
    data: encodeCallData(data),
    senderId: myId,
    ts: Date.now(),
    isGroupCall: true,
    groupId,
    groupMembers: members,
    ...ringKeys(opts),
  });
  encryptCall(myKeys, peerId, contact.publicKey, payload, opts).then((encrypted) => {
    wsSend(ws, callPacket(myKeys, peerId, encrypted, sig, opts), contact.publicKey, { callKey: opts.callKey });
  }).catch((e) => console.warn('[gcall] Failed to send signal:', e));
}

export function sendCallSignal(ws, myKeys, myId, peerId, contacts, signalType, data, opts = {}) {
  const contact = contacts[peerId];
  if (!contact?.publicKey || !myKeys) return;
  const sig = signalType === 'ice-candidate' ? 'ice' : signalType === 'hangup' ? 'end' : signalType;
  const payload = JSON.stringify({
    type: 'call',
    sig,
    signal: sig,
    data: encodeCallData(data),
    senderId: myId,
    ts: Date.now(),
    ...ringKeys(opts),
  });
  encryptCall(myKeys, peerId, contact.publicKey, payload, opts).then((encrypted) => {
    // The ringing offer carries the caller hint (lock-screen name, see callHintFor).
    const o = sig === 'offer' && opts.callKind ? { ...opts, callHint: callHintFor(myId, peerId) } : opts;
    wsSend(ws, callPacket(myKeys, peerId, encrypted, sig, o), contact.publicKey, { callKey: opts.callKey });
  }).catch((e) => console.warn('[call] Failed to send signal:', e));
}
