/**
 * Encryption, as the rest of the app sees it.
 *
 * No secret key is in here. The work is done in the key room (vault.js:
 * Swift on the phone); this file asks for it and does the parts that need no
 * secret. What the key room does is described in cryptoCore.js:
 *
 *   - Double Ratchet v7 (DR7): P-256 + ML-KEM-768 + AES-256-GCM, opened with
 *     PQXDH and with fresh ML-KEM on every round trip. In groups every
 *     message goes to each member through the session with that member.
 *   - CT1: control packets (receipts, typing, online status, call set-up).
 *   - SEALED2: the envelope around everything. Hides who sent it from the
 *     relay and proves it to the recipient.
 */
import { ls } from './storage';
import { b64, unb64 } from '../utils/helpers';
import { sha512Rounds } from '../native/fastCrypto';
import { call } from './vault';
import { sha256 } from '@noble/hashes/sha256';
import { sha512 } from '@noble/hashes/sha512';
import { randomBytes as nobleRandomBytes } from '@noble/hashes/utils';

// ============ RANDOM ============

// iOS's own generator, by way of react-native-get-random-values (imported
// first in index.js).
export function randomBytes(n) {
  const arr = new Uint8Array(n);
  if (typeof globalThis !== 'undefined' && globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
    // At most 65,536 bytes per call.
    for (let off = 0; off < n; off += 65536) globalThis.crypto.getRandomValues(arr.subarray(off, Math.min(n, off + 65536)));
    return arr;
  }
  return nobleRandomBytes(n);
}

const hex = (bytes) => Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');

export const crypto = {
  getRandomValues: (arr) => { arr.set(randomBytes(arr.length)); return arr; },
  randomUUID: () => {
    const b = randomBytes(16);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = hex(b);
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  },
};

export function isCryptoAvailable() { return true; }

/** Random hex string (ids must not be guessable). */
export function randomHex(nBytes = 8) { return hex(randomBytes(nBytes)); }
export function generateSessionId() { return randomHex(24); }

// ============ OUR IDENTITY ============

/** Our public key: 65 bytes out of the 91 bytes form, which is what we share. */
function rawKey(spkiB64) {
  const b = new Uint8Array(unb64(spkiB64));
  if (b.length === 65 && b[0] === 4) return b;
  if (b.length === 91) return b.slice(26);
  throw new Error('unexpected key length: ' + b.length);
}

/** Makes a new identity. It becomes ours with saveKeypair. */
export async function generateKeypair() { return { pubB64: call('id.make').pub }; }
export async function saveKeypair({ pubB64 }) {
  call('id.take', { pub: pubB64 });
  ls('pub', pubB64);
}

/** { pubB64 }, or null when there is no identity on this phone. */
export async function loadKeypair() {
  moveOldKeys();
  const { pub } = call('id.get');
  return pub ? { pubB64: pub } : null;
}

export const hasIdentity = () => !!call('id.get').pub;

/** ECDSA P-256 with our identity key (r and s, base64). */
export function signWithIdentity(message) { return call('id.sign', { msg: message }).sig; }

/**
 * Earlier builds kept the keys in the app's own storage, where JavaScript
 * read them. They are handed to the key room once; what is left behind is
 * erased only when it has them.
 */
function moveOldKeys() {
  const priv = ls('priv');
  if (!priv) return;
  const pub = ls('pub');
  const have = call('id.get').pub;
  if (!have) {
    if (!pub) return;
    const pk = ls('prekeys2');
    if (pk && pk.spk) call('pk.put', { prekeys: pk });
    const contacts = ls('contacts') || {};
    const newest = {};
    const see = (id, r) => { if (r && r.rootKeyB64 && (!newest[id] || (r.seq || 0) >= (newest[id].seq || 0))) newest[id] = r; };
    for (const id of Object.keys(contacts)) see(id, contacts[id] && contacts[id].ratchet);
    for (const id of ls('rtIds') || []) see(id, ls('rt:' + id));
    for (const id of Object.keys(newest)) call('dr.put', { id, session: newest[id] });
    // Last: from now on they count as moved. If the app stops before this, it
    // is done again from the start.
    call('id.put', { pub, priv });
    if (call('id.get').pub !== pub || !verifySignature(pub, 'moved', signWithIdentity('moved'))) throw new Error('the keys could not be moved');
  }
  const contacts = ls('contacts');
  if (contacts) {
    for (const id of Object.keys(contacts)) if (contacts[id]) delete contacts[id].ratchet;
    ls('contacts', contacts);
  }
  for (const id of ls('rtIds') || []) ls('rt:' + id, null);
  for (const k of ['rtIds', 'prekeys2', 'priv', 'kemPriv', 'xPriv']) ls(k, null);
}

/** Every key and session on this phone, gone. */
export function wipeKeys() { call('wipe'); }
/** Only what is in memory. */
export function forgetKeysInMemory() { call('forget'); }

export function verifySignature(pubB64, message, sigB64) {
  return call('p256.verify', { pub: pubB64, msg: message, sig: sigB64 }).ok;
}

// ============ SIGN-IN CODE (move the identity to another phone) ============
// OFFLINE4: the identity key and id, encrypted with AES-256-GCM under a key
// derived from a random 16 character password (80 bits) that the app shows
// next to the code. The code alone is useless, so it can be copied, AirDropped
// or end up on a synced clipboard without giving the keys away.

/** { code, password }: show both; the password is typed on the other phone. */
export async function exportAccountForMobile() { return call('id.code', { id: ls('myId') || '' }); }

export function signInCodeNeedsPassword(text) { return /^OFFLINE4:/.test(String(text || '').replace(/\s+/g, '')); }

/** Checks everything, stores nothing. { pubB64, myId }. Throws a plain message. */
export async function parseSignInCode(text, password) {
  const c = call('id.read', { code: String(text || ''), password: String(password || '') });
  return { pubB64: c.pub, myId: c.id };
}

/** The identity in the code just checked becomes ours. */
export function storeSignInCode(c) {
  call('id.take', { pub: c.pubB64, fresh: true });
  ls('pub', c.pubB64);
  // This phone makes its own prekeys; the server's old one-time prekeys
  // (whose private halves stay on the other phone) are cleared on publish.
  ls('keysPublished', null);
  ls('opkReset', 1);
}

// ============ PREKEYS ============

const PK_KEEP_S = 35 * 86400;

/** Make sure we have a fresh signed prekey + KEM prekey. True if they changed. */
export function ensurePrekeys() { return call('pk.ensure').changed; }
/** The public half of our current bundle. */
export function currentBundle() { return call('pk.bundle').bundle; }
/** n one-time prekeys, public halves. */
export function makeOneTimePrekeys(n) { return call('pk.once', { n }).keys; }
export function dropAllOneTimePrekeys() { call('pk.dropOnce'); }

export function bundleSigMessage(userId, b, ts) {
  return ['offline-keys-v2', userId, b.spk_id, b.spk, b.kem_id, b.kem, ts].join('|');
}

/**
 * Whose bundle has a number from here on up has an app that needs no id on what
 * is sent to it. They signed that number. If the relay says otherwise, it lies.
 */
const NO_ID_FROM = 2 ** 40; // VaultCore.swift
export const needsNoId = (bundle) => !!bundle && Number(bundle.spk_id) >= NO_ID_FROM;

/** Short name of an ML-KEM public key. */
export function kemTag(kemPubB64) { return b64(sha256(new Uint8Array(unb64(kemPubB64))).slice(0, 9)); }

/**
 * Check a bundle from the server against the identity key we trust for that
 * user. Returns a clean bundle, or null if anything is off.
 */
export function verifyBundle(identityPubB64, userId, info, anyAge = false) {
  try {
    if (!info || !info.spk || !info.kem || !info.keys_sig || !info.keys_ts) return null;
    const b = { spk_id: Number(info.spk_id), spk: info.spk, kem_id: Number(info.kem_id), kem: info.kem };
    if (!(b.spk_id > 0) || !(b.kem_id > 0)) return null;
    if (unb64(b.spk).length !== 32 || unb64(b.kem).length !== 1184) return null;
    if (!verifySignature(identityPubB64, bundleSigMessage(userId, b, info.keys_ts), info.keys_sig)) return null;
    // A bundle older than its rotation window + grace is stale: don't start a
    // session with it. (Envelopes may: the owner keeps the newest key.)
    if (!anyAge && Date.now() / 1000 - Number(info.keys_ts) > PK_KEEP_S) return null;
    return { ...b, ts: Number(info.keys_ts) };
  } catch (e) {
    return null;
  }
}

// ============ ENVELOPES (SEALED2) ============

/** A fresh secret for the holder of an ML-KEM key: { tag, ct }. The secret itself stays in the key room. */
export function makeCapsule(kemPubB64) { return call('env.capsule', { kem: kemPubB64 }); }

/**
 * once: the capsule is not used again. extra.dk is our delivery key, extra.tag
 * the tag of the ML-KEM key we have published (so the recipient notices at
 * once when we have a new one), extra.log the newest head of the key log we know, extra.way where
 * we are reached (gates.js).
 */
export async function encryptSealed2(senderId, recipientPubB64, capsule, payload, ts, { once, dk, tag, log, toId, way, fill } = {}) {
  return call('env.seal', {
    from: senderId, to: recipientPubB64, ct: capsule.ct, once: !!once, payload,
    ts: Math.floor(ts || Date.now() / 1000), dk: dk || '', tag: tag || '', log: log || '', toId: toId || '', way: way || '', fill: !!fill,
  }).env;
}

/**
 * Open an envelope. resolveSender(id, pubB64, card) must resolve true only if
 * pubB64 is the key we trust for id, or 'card' to be asked again with the card
 * that lies in it (cards.js). takeCard(payload) finds that. Nothing else of
 * what is inside is used before.
 */
export async function decryptSealed2(envelope, resolveSender, takeCard) {
  const h = call('env.open', { env: envelope });
  const known = await resolveSender(h.id, h.pub);
  if (!known) throw new Error('untrusted sender key');
  const o = call('env.finish', { no: h.no });
  const { card, payload } = takeCard ? takeCard(o.payload) : { card: null, payload: o.payload };
  if (known !== true && (await resolveSender(h.id, h.pub, card || {})) !== true) {
    dropMarks(h.id);
    throw new Error('untrusted sender key');
  }
  return { senderId: o.id, senderPubB64: o.pub, ts: o.ts, payload, envId: o.envId, deliveryKey: o.dk, keyTag: o.tag, logHead: o.log, marks: !!o.marks, way: o.way || null };
}

// ============ MARKS (board.js) ============

/** What only this person will know again. */
export const makeMarks = (id, texts) => call('mark.make', { id, texts }).marks;
/** What it looks like when this person says it. Empty: they have not given us their key yet. */
export const knowMarks = (id, texts) => call('mark.know', { id, texts }).marks;
export const dropMarks = (id) => { call('mark.drop', { id }); };

// ============ HELLO (pairLine.js) ============

/** For whoever has this prekey: { hello: what goes on the board, s: the secret it gives }. */
export const makeHello = (spk) => call('hello.make', { spk });
/** Which of these are for us: [{ i, s }]. */
export const findHellos = (list) => call('hello.find', { list }).found;

// ============ TO A GROUP (groupLine.js) ============

/** op: what is asked of cryptoGroup.js or VaultGroups.swift, without "grp.". */
export const groupKeys = (op, args) => call('grp.' + op, args);

// ============ MESSAGES (DR7) ============

export const DR_TAG = 'DR7';
export const DUMMY_MARKER = '\0DUMMY\0';
export function isDummyMessage(plaintext) { return typeof plaintext === 'string' && plaintext.startsWith(DUMMY_MARKER); }

const info = (id) => call('dr.info', { id }).session;

/** The identity key a stored session belongs to (pinned), if we have one. */
export function sessionPeerKey(id) { const s = info(id); return s ? s.pub || null : null; }
/** Can we write without asking for their prekeys first? */
export function sessionOpen(id, pub) { const s = info(id); return !!(s && s.open && (!pub || !s.pub || s.pub === pub)); }
/** The prekey we began a session with that they have not answered, or null. */
export function sessionWaitsOn(id) { const s = info(id); return (s && s.to) || null; }
/** keep: something written in it may still be on its way. */
export function dropRatchet(id, keep = false) { call('dr.drop', { id, keep }); }
/** Forget sessions with people who are neither contacts nor in our groups. */
export function sweepRatchets(keep) { for (const id of call('dr.ids').ids) if (!keep(id)) dropRatchet(id); }

export async function encryptMessageDR(id, plaintext, contacts, changed) {
  const c = contacts[id];
  if (!c || !c.publicKey) throw new Error('no ratchet -- peer pubkey unknown');
  const r = call('dr.encrypt', { id, pub: c.publicKey, bundle: c.bundle || null, opk: c.opk || null, text: plaintext });
  if (r.usedOpk && c.opk) delete c.opk; // good for once
  if (changed) changed();
  return r.env;
}

/** Throws with code STALE for a straggler from before the current session. */
export async function decryptMessageDR(id, envelope, contacts, changed, sentAt = 0) {
  const c = contacts[id];
  if (!c || !c.publicKey) throw new Error('no ratchet -- peer pubkey unknown');
  const { text } = call('dr.decrypt', { id, pub: c.publicKey, env: envelope, sentAt });
  if (changed) changed();
  return text;
}

// ============ CONTROL PACKETS (CT1) ============

export const CTL_TAG = 'CT1';

/**
 * getBundle() gives their signed prekeys and is only asked when a new key is needed.
 *   call  part of a call: the session is only used if nothing else works
 *   ring  the start of a call: always from their current prekeys
 *   live  we are connected to them, so they still hold the call's key
 */
export async function encryptControl(id, pub, plaintext, getBundle, opts = {}) {
  const args = { id, pub, text: plaintext, call: !!opts.call, ring: !!opts.ring, live: !!opts.live };
  let r = call('ct.encrypt', args);
  if (r.need) {
    const bundle = await getBundle();
    r = call('ct.encrypt', bundle ? { ...args, bundle } : { ...args, noBundle: true });
  }
  return r.env;
}

/** Open a control packet from someone the envelope has already proven. */
export async function decryptControl(id, pub, envelope) { return call('ct.decrypt', { id, pub, env: envelope }).text; }

// ============ PHOTOS, VOICE, VIDEO PIECES ============
// Each has its own random AES-256-GCM key, which travels inside the encrypted
// message (the Signal attachment model). `aad` binds the data to its place.

export function newMediaKey() { return call('box.key').key; }
/** base64 in, base64 out. */
export function mediaSeal(key, dataB64, aad) { return call('box.seal', { key, data: dataB64, aad }).data; }
export function mediaOpen(key, sealedB64, aad) { return call('box.open', { key, data: sealedB64, aad }).data; }
/** Text, filled up to one of the usual sizes. */
export function boxSeal(key, text, aad) { return call('box.seal', { key, text, aad, pad: true }).data; }
export function boxOpen(key, sealedB64, aad) { return call('box.open', { key, data: sealedB64, aad, pad: true, asText: true }).text; }

// ============ SAFETY NUMBER ============
/*
 * Made like Signal's: 60 digits, 30 for each person. A person's half comes
 * from their own identity key and id alone (SHA-512, 5200 rounds), so someone
 * in the middle would have to hit an exact number that already exists. With
 * one number over both keys they could try many keys on both sides until two
 * happened to look the same.
 */
const SAFETY_LABEL = new TextEncoder().encode('offline-safety-v2');
const SAFETY_ROUNDS = 5200;

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export function safetyHalf(keyBytes, idBytes, label = SAFETY_LABEL) {
  const first = concat(label, keyBytes, idBytes, keyBytes);
  let h = sha512Rounds(first, keyBytes, SAFETY_ROUNDS);
  if (!h) {
    h = sha512(first);
    for (let i = 1; i < SAFETY_ROUNDS; i++) h = sha512(concat(h, keyBytes));
  }
  let out = '';
  for (let g = 0; g < 6; g++) {
    let n = 0;
    for (let i = 0; i < 5; i++) n = n * 256 + h[g * 5 + i];
    out += String(n % 100000).padStart(5, '0');
  }
  return out;
}

/** Same on both phones: twelve groups of five digits. */
export function safetyNumber(idA, pubA, idB, pubB) {
  if (!idA || !idB) throw new Error('safety number needs both ids');
  const half = (id, pub) => safetyHalf(rawKey(pub), new TextEncoder().encode(String(id)));
  return [half(idA, pubA), half(idB, pubB)].sort().join('').match(/.{5}/g);
}
