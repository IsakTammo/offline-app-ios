/**
 * Offline E2E encryption module.
 *
 * Crypto stack:
 *   - Double Ratchet v7 (DR7): P-256 ECDH + ML-KEM-768 + AES-256-GCM, opened
 *     with a PQXDH handshake: root = HKDF(ECDH(identities) || ML-KEM-768
 *     secret || X25519(eph, signed prekey) || X25519(eph, one-time prekey)).
 *     A fresh ML-KEM secret goes into the root again on every round trip, so
 *     the session also heals against a quantum attacker. Classical and
 *     post-quantum parts must both be broken (ML-KEM: FIPS 203).
 *   - Groups: every group message goes to each member through the 1:1 Double
 *     Ratchet session with that member. There is no shared group key.
 *   - PQXDH v2: signed, rotating X25519 + ML-KEM-768 prekeys and one-time
 *     X25519 prekeys, verified against the identity key before use.
 *   - CT1: control packets (receipts, typing, online status, call set-up,
 *     cover traffic). Their keys come from the ratchet, or from a PQXDH
 *     handshake of their own; always with ML-KEM-768, never without.
 *   - SEALED2: authenticated sealed sender. Layer 1 (ephemeral ECDH and
 *     ML-KEM-768) hides who sent it from the server; layer 2 mixes in
 *     sender-static x recipient-static ECDH, so only the holder of the
 *     sender's identity key can produce it.
 *   - Padding to power-of-4 buckets (hides message length)
 *   - Cover traffic (DUMMY_MARKER)
 */
import { ls } from './storage';
import { b64, unb64 } from '../utils/helpers';
import { ecdhP256, keypairP256, signP256 } from '../native/fastCrypto';
import { p256 } from '@noble/curves/p256';
import { gcm } from '@noble/ciphers/aes';
import { sha256 } from '@noble/hashes/sha256';
import { hmac } from '@noble/hashes/hmac';
import { randomBytes as nobleRandomBytes } from '@noble/hashes/utils';

// ============ RANDOM BYTES ============

// RNG via the react-native-get-random-values polyfill (imported first in
// index.js), with an @noble/hashes fallback. react-native-quick-crypto was
// removed: its createHmac truncated keys at the first NUL byte
// (GHSA-wrf3-fwx3-8jrv).
function getRandomBytes(n) {
  const arr = new Uint8Array(n);
  if (typeof globalThis !== 'undefined' && globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
    // getRandomValues refuses more than 65,536 bytes per call. Padding a
    // photo or voice note needs far more, which made those sends throw.
    for (let off = 0; off < n; off += 65536) {
      globalThis.crypto.getRandomValues(arr.subarray(off, Math.min(n, off + 65536)));
    }
    return arr;
  }
  return nobleRandomBytes(n);
}

export const crypto = {
  getRandomValues: (arr) => { getRandomBytes(arr.length).forEach((b, i) => { arr[i] = b; }); return arr; },
  randomUUID: () => {
    const b = getRandomBytes(16);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`;
  },
  subtle: (typeof globalThis !== 'undefined' && globalThis.crypto) ? globalThis.crypto.subtle : null,
};

export function isCryptoAvailable() { return true; }

/** Random hex string from the system RNG (ids must not be guessable). */
export function randomHex(nBytes = 8) {
  return Array.from(getRandomBytes(nBytes)).map((b) => b.toString(16).padStart(2, '0')).join('');
}
export function getCryptoError() { return null; }

// ============ CONSTANTS ============

const RATCHET_INFO = 'offline-double-ratchet-v1';
const RATCHET_MAX_SKIP = 1000;
const DUMMY_MARKER = '\0DUMMY\0';
const PAD_BUCKETS = [1024, 4096, 16384, 65536, 262144, 1048576];

const P256_SPKI_HEADER = new Uint8Array([
  0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01,
  0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
]);

function spkiToRaw(spkiBytes) {
  const arr = new Uint8Array(spkiBytes);
  if (arr.length === 65 && arr[0] === 0x04) return arr;
  if (arr.length === 91) return arr.slice(26);
  throw new Error('unexpected SPKI length: ' + arr.length);
}

function rawToSpki(rawBytes) {
  const arr = new Uint8Array(rawBytes);
  if (arr.length === 91 && arr[0] === 0x30) return arr;
  const out = new Uint8Array(26 + arr.length);
  out.set(P256_SPKI_HEADER, 0);
  out.set(arr, 26);
  return out;
}

function pkcs8ToRawPriv(pkcs8Bytes) {
  const arr = new Uint8Array(pkcs8Bytes);
  if (arr.length === 32) return arr;
  if (arr.length >= 68 && arr[34] === 0x04 && arr[35] === 0x20) return arr.slice(36, 68);
  for (let i = 4; i < arr.length - 33; i++) {
    if (arr[i] === 0x04 && arr[i + 1] === 0x20) return arr.slice(i + 2, i + 34);
  }
  throw new Error('cannot parse pkcs8 P-256 private key');
}

export function privB64ToScalar(privB64) {
  const raw = new Uint8Array(unb64(privB64));
  if (raw.length === 32) return raw;
  return pkcs8ToRawPriv(raw);
}

// ============ NOBLE ECDH HELPERS ============

function ecdhX(myPrivBytes, theirPubBytes) {
  const pub = theirPubBytes.length === 91 ? spkiToRaw(theirPubBytes) : new Uint8Array(theirPubBytes);
  const fast = ecdhP256(myPrivBytes, pub);
  if (fast) return fast;
  const shared = p256.getSharedSecret(myPrivBytes, pub, false);
  return shared.slice(1, 33);
}

// Fresh one-time key pair for an envelope.
function freshP256() {
  const k = keypairP256();
  if (k) return k;
  const priv = p256.utils.randomPrivateKey();
  return { priv, pub: p256.getPublicKey(priv, false) };
}

// ============ NOBLE AES-GCM HELPERS ============

function aesGcmEncrypt(keyBytes, plaintext, aad) {
  const iv = getRandomBytes(12);
  const cipher = aad ? gcm(keyBytes, iv, aad) : gcm(keyBytes, iv);
  const ct = cipher.encrypt(plaintext);
  const packed = new Uint8Array(12 + ct.length);
  packed.set(iv, 0);
  packed.set(ct, 12);
  return packed;
}

function aesGcmDecrypt(keyBytes, packed, aad) {
  const iv = packed.slice(0, 12);
  const ct = packed.slice(12);
  const cipher = aad ? gcm(keyBytes, iv, aad) : gcm(keyBytes, iv);
  return cipher.decrypt(ct);
}

// ============ ML-KEM-768 (POST-QUANTUM) ============

import { ml_kem768 } from '@noble/post-quantum/ml-kem';
import { x25519 } from '@noble/curves/ed25519';

/** ECDSA P-256 signature (compact r||s, base64) with our identity key. */
export function signWithIdentity(message, privateKey) {
  const priv = privateKey instanceof Uint8Array ? privateKey : privB64ToScalar(b64(privateKey));
  const bytes = new TextEncoder().encode(message);
  const fast = signP256(priv, bytes);
  if (fast) return b64(fast);
  const sig = p256.sign(sha256(bytes), priv);
  return b64(sig.toCompactRawBytes());
}

// ============ KEY MANAGEMENT ============

export async function generateKeypair() {
  const privBytes = p256.utils.randomPrivateKey();
  const pubPoint = p256.getPublicKey(privBytes, false);
  const pubSpkiB64 = b64(rawToSpki(pubPoint));
  return { privateKey: privBytes, publicKey: pubPoint, pubB64: pubSpkiB64 };
}

export async function saveKeypair(keypair) {
  const pubSpkiB64 = b64(rawToSpki(keypair.publicKey));
  ls('pub', pubSpkiB64);
  ls('priv', b64(keypair.privateKey));
}

export async function loadKeypair() {
  const pubB64 = ls('pub');
  const privB64 = ls('priv');
  if (!pubB64 || !privB64) return null;
  const privBytes = privB64ToScalar(privB64);
  const newPrivB64 = b64(privBytes);
  if (newPrivB64 !== privB64) ls('priv', newPrivB64);
  const pubBytes = spkiToRaw(new Uint8Array(unb64(pubB64)));

  return { privateKey: privBytes, publicKey: pubBytes, pubB64 };
}

// ============ SEALED SENDER (SEALED2, authenticated, post-quantum) ============
// Wire: "SEALED2\n" + E + "\n" + c0 + "\n" + K + "\n" + c1 + "\n" + c2
//   E  = ephemeral P-256 public key (SPKI, base64)
//   c0 = AES-GCM(k0, tag of the recipient's ML-KEM key),  k0 = HKDF(DH(e, R))
//   K  = ML-KEM-768 ciphertext to that key, giving the secret ss
//   c1 = AES-GCM(k1, senderId "\n" senderPub),  k1 = HKDF(DH(e, R) || ss)
//   c2 = AES-GCM(k2, ts "\n" payload),          k2 = HKDF(DH(e, R) || DH(S, R) || ss)
// The relay sees only that something is for this recipient: nothing about the
// sender, not even with a quantum computer later on. The recipient reads the
// claimed sender from c1, checks that key against its own records
// (resolveSender), and only then can open c2, which could only have been made
// with the sender's identity PRIVATE key. Forgeries fail here, before any
// session state is touched. The earlier form without ML-KEM (4 lines) is
// refused, so nobody can force it back.
const S3_K0 = new TextEncoder().encode('offline-sealed3-k0');
const S3_K1 = new TextEncoder().encode('offline-sealed3-k1');
const S3_K2 = new TextEncoder().encode('offline-sealed3-k2');
const DK_RE = /^[A-Za-z0-9+/=]{16,64}$/;
const TAG_RE = /^[A-Za-z0-9+/]{12}$/;

/** Short name of an ML-KEM public key. */
export function kemTag(kemPubB64) {
  return b64(sha256(new Uint8Array(unb64(kemPubB64))).slice(0, 9));
}

/** A fresh secret for the holder of an ML-KEM key: { tag, ct, ss }. */
export function makeCapsule(kemPubB64) {
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(new Uint8Array(unb64(kemPubB64)));
  return { tag: kemTag(kemPubB64), ct: b64(new Uint8Array(cipherText)), ss: new Uint8Array(sharedSecret) };
}

// The packets of one call share a capsule: opened once, forgotten soon.
const opened = new Map(); // ct -> { tag, ss, at }, oldest first
const OPENED_MAX = 60;
const OPENED_MS = 10 * 60 * 1000;
const tags = new Map(); // our own ML-KEM public key -> tag
function openCapsule(tag, ctB64) {
  for (const [k, v] of opened) {
    if (opened.size <= OPENED_MAX && Math.abs(Date.now() - v.at) < OPENED_MS) break;
    opened.delete(k);
  }
  const have = opened.get(ctB64);
  if (have && have.tag === tag) return have.ss;
  const mine = pkStore().kem.find((e) => {
    if (!tags.has(e.pub)) { if (tags.size > 20) tags.clear(); tags.set(e.pub, kemTag(e.pub)); }
    return tags.get(e.pub) === tag;
  });
  if (!mine) throw new Error('sealed to a key we no longer have');
  const ss = new Uint8Array(ml_kem768.decapsulate(new Uint8Array(unb64(ctB64)), new Uint8Array(unb64(mine.priv))));
  opened.set(ctB64, { tag, ss, at: Date.now() });
  return ss;
}

/**
 * capsule: makeCapsule() of the recipient's ML-KEM prekey. extra.dk is our
 * delivery key, extra.tag the tag of the ML-KEM key we have published, so the
 * recipient notices at once when we have a new one (new phone).
 */
export async function encryptSealed2(senderId, senderPrivKey, senderPubB64, recipientPubB64, capsule, payload, ts, extra = {}) {
  if (!capsule || !capsule.ct || !capsule.ss || capsule.ss.length !== 32) throw new Error('no post-quantum key for recipient');
  const { priv: ephPriv, pub: ephPub } = freshP256();
  const E = b64(rawToSpki(ephPub));
  const R = spkiToRaw(new Uint8Array(unb64(recipientPubB64)));
  const sPriv = senderPrivKey instanceof Uint8Array ? senderPrivKey : privB64ToScalar(b64(senderPrivKey));
  const dh1 = ecdhX(ephPriv, R);
  const dh2 = ecdhX(sPriv, R);
  const enc = new TextEncoder();
  const k0 = await hkdf(dh1, S3_K0, 'k0|' + E + '|' + recipientPubB64, 32);
  const h0 = E + '|' + b64(aesGcmEncrypt(k0, enc.encode(capsule.tag), enc.encode('SEALED2|' + E))) + '|' + capsule.ct;
  const k1 = await hkdf(concatBytes(dh1, capsule.ss), S3_K1, 'k1|' + E + '|' + recipientPubB64, 32);
  const h1 = h0 + '|' + b64(aesGcmEncrypt(k1, enc.encode(senderId + '\n' + senderPubB64), enc.encode('SEALED2|' + h0)));
  const k2 = await hkdf(concatBytes(dh1, dh2, capsule.ss), S3_K2, 'k2|' + E + '|' + senderPubB64 + '|' + recipientPubB64, 32);
  const t = Math.floor(ts || Date.now() / 1000);
  // "ts;delivery key;key tag": the recipient can then send to us anonymously.
  const dk = typeof extra.dk === 'string' && DK_RE.test(extra.dk) ? extra.dk : '';
  const tag = typeof extra.tag === 'string' && TAG_RE.test(extra.tag) ? extra.tag : '';
  const c2 = aesGcmEncrypt(k2, enc.encode(t + ';' + dk + ';' + tag + '\n' + payload), enc.encode('SEALED2|' + h1));
  return ['SEALED2', ...h1.split('|'), b64(c2)].join('\n');
}

/**
 * Open a SEALED2 envelope. resolveSender(id, pubB64) must resolve true only if
 * pubB64 is the key we trust for id (the saved contact key, or the server's
 * record for someone new). Returns { senderId, senderPubB64, ts, payload,
 * envId, deliveryKey, keyTag }.
 */
export async function decryptSealed2(myPrivKey, myPubB64, envelope, resolveSender) {
  const parts = envelope.split('\n');
  if (parts[0] !== 'SEALED2' || parts.length !== 6) throw new Error('not a SEALED2 envelope');
  const [, E, c0B64, ctB64, c1B64, c2B64] = parts;
  const myPriv = myPrivKey instanceof Uint8Array ? myPrivKey : privB64ToScalar(b64(myPrivKey));
  const enc = new TextEncoder();
  const text = (u8) => new TextDecoder().decode(u8);
  const dh1 = ecdhX(myPriv, spkiToRaw(new Uint8Array(unb64(E))));
  const k0 = await hkdf(dh1, S3_K0, 'k0|' + E + '|' + myPubB64, 32);
  const capTag = text(aesGcmDecrypt(k0, new Uint8Array(unb64(c0B64)), enc.encode('SEALED2|' + E)));
  const ss = openCapsule(capTag, ctB64);
  const h0 = E + '|' + c0B64 + '|' + ctB64;
  const k1 = await hkdf(concatBytes(dh1, ss), S3_K1, 'k1|' + E + '|' + myPubB64, 32);
  const head = text(aesGcmDecrypt(k1, new Uint8Array(unb64(c1B64)), enc.encode('SEALED2|' + h0)));
  const nl = head.indexOf('\n');
  if (nl < 1) throw new Error('bad sealed header');
  const senderId = head.slice(0, nl);
  const senderPubB64 = head.slice(nl + 1);
  if (!(await resolveSender(senderId, senderPubB64))) throw new Error('untrusted sender key');
  const dh2 = ecdhX(myPriv, spkiToRaw(new Uint8Array(unb64(senderPubB64))));
  const k2 = await hkdf(concatBytes(dh1, dh2, ss), S3_K2, 'k2|' + E + '|' + senderPubB64 + '|' + myPubB64, 32);
  const body = text(aesGcmDecrypt(k2, new Uint8Array(unb64(c2B64)), enc.encode('SEALED2|' + h0 + '|' + c1B64)));
  const nl2 = body.indexOf('\n');
  if (nl2 < 1) throw new Error('bad sealed body');
  const [tsStr, dk, tag] = body.slice(0, nl2).split(';');
  const ts = parseInt(tsStr, 10);
  if (!(ts > 0)) throw new Error('bad sealed time');
  return {
    senderId, senderPubB64, ts, payload: body.slice(nl2 + 1), envId: E.slice(-32),
    deliveryKey: DK_RE.test(dk || '') ? dk : null,
    keyTag: TAG_RE.test(tag || '') ? tag : null,
  };
}

// ============ HMAC-SHA256 / HKDF ============

export async function hmacSha256(keyBytes, dataBytes) {
  // Pure-JS HMAC-SHA256 via @noble/hashes (audited). The previous
  // react-native-quick-crypto path truncated the key at the first NUL byte
  // (GHSA-wrf3-fwx3-8jrv) and has been removed.
  return hmac(sha256, new Uint8Array(keyBytes), new Uint8Array(dataBytes));
}

export async function hkdf(ikm, salt, info, lengthBytes) {
  const prk = await hmacSha256(salt, ikm);
  const infoBytes = typeof info === 'string' ? new TextEncoder().encode(info) : info;
  const blocks = [];
  let prev = new Uint8Array(0);
  const needed = Math.ceil(lengthBytes / 32);
  for (let i = 1; i <= needed; i++) {
    const input = new Uint8Array(prev.length + infoBytes.length + 1);
    input.set(prev, 0);
    input.set(infoBytes, prev.length);
    input[prev.length + infoBytes.length] = i;
    prev = await hmacSha256(prk, input);
    blocks.push(prev);
  }
  const full = new Uint8Array(needed * 32);
  blocks.forEach((blk, i) => full.set(blk, i * 32));
  return full.slice(0, lengthBytes);
}

export async function kdfChain(chainKey) {
  const messageKey = await hmacSha256(chainKey, new Uint8Array([0x01]));
  const newChainKey = await hmacSha256(chainKey, new Uint8Array([0x02]));
  return { messageKey, newChainKey };
}

export async function kdfRoot(rootKey, dhOutput) {
  const out = await hkdf(dhOutput, rootKey, RATCHET_INFO, 64);
  return { newRootKey: out.slice(0, 32), newChainKey: out.slice(32, 64) };
}

/** Root step that also mixes in an ML-KEM secret, bound to its key and ciphertext. */
async function kdfRootKem(rootKey, dhOutput, kem) {
  if (!kem) return kdfRoot(rootKey, dhOutput);
  const bind = sha256(concatBytes(kem.ct, kem.ek));
  const out = await hkdf(concatBytes(new Uint8Array(dhOutput), kem.ss, bind), rootKey, RATCHET_INFO + '|kem', 64);
  return { newRootKey: out.slice(0, 32), newChainKey: out.slice(32, 64) };
}

// ============ ECDH BITS ============

export async function ecdhBits(myPriv, theirPubB64) {
  const privBytes = myPriv instanceof Uint8Array ? myPriv : privB64ToScalar(b64(myPriv));
  const theirPubBytes = typeof theirPubB64 === 'string'
    ? new Uint8Array(unb64(theirPubB64))
    : new Uint8Array(theirPubB64);
  return ecdhX(privBytes, theirPubBytes);
}

// ============ DH RATCHET KEYPAIR HELPERS ============

async function newDhKeypair() {
  const { priv, pub } = freshP256();
  return { privateKey: priv, publicKey: pub };
}

async function exportDhPub(keypair) { return b64(rawToSpki(keypair.publicKey)); }
async function exportDhPriv(keypair) { return b64(keypair.privateKey); }
async function importDhPriv(privB64) { return privB64ToScalar(privB64); }

// ============ PADDING ============

export function padToBucket(plainTextBytes) {
  const needed = 4 + plainTextBytes.length;
  let target = plainTextBytes.length;
  for (const bkt of PAD_BUCKETS) {
    if (needed <= bkt) { target = bkt - 4; break; }
  }
  const out = new Uint8Array(4 + target);
  out[0] = plainTextBytes.length & 0xff;
  out[1] = (plainTextBytes.length >>> 8) & 0xff;
  out[2] = (plainTextBytes.length >>> 16) & 0xff;
  out[3] = (plainTextBytes.length >>> 24) & 0xff;
  out.set(plainTextBytes, 4);
  if (target > plainTextBytes.length) out.set(getRandomBytes(target - plainTextBytes.length), 4 + plainTextBytes.length);
  return out;
}

export function unpadFromBucket(paddedBytes) {
  if (paddedBytes.length < 4) throw new Error('padded bytes too short');
  const len = paddedBytes[0] | (paddedBytes[1] << 8) | (paddedBytes[2] << 16) | (paddedBytes[3] << 24);
  if (len < 0 || len > paddedBytes.length - 4) throw new Error('invalid pad length');
  return paddedBytes.slice(4, 4 + len);
}

// ============ DUMMY / COVER TRAFFIC ============

export function isDummyMessage(plaintext) {
  return typeof plaintext === 'string' && plaintext.startsWith(DUMMY_MARKER);
}
export { DUMMY_MARKER };

// ============ PQXDH v2 PREKEYS ============
// Like Signal's PQXDH: a signed X25519 prekey and a signed ML-KEM-768 prekey,
// both rotated weekly (old private halves kept 35 days for messages still in
// the server queue, then deleted), plus one-time X25519 prekeys that the
// server hands out once and we delete after first use. The bundle is signed
// with the identity key and every client checks that signature before use,
// so the server cannot swap in keys of its own.
const PK_STORE = 'prekeys2';
const PK_ROTATE_S = 7 * 86400;
const PK_KEEP_S = 35 * 86400;
const PQXDH_SALT = new TextEncoder().encode('offline-pqxdh-v2');
const PQXDH_EARLY_SALT = new TextEncoder().encode('offline-pqxdh-v2-early');

function nowS() { return Math.floor(Date.now() / 1000); }
function pkStore() {
  const s = ls(PK_STORE);
  return s && typeof s === 'object' ? s : { spk: [], kem: [], opk: {}, next: 1 };
}
function pkSave(s) { ls(PK_STORE, s); }

/** Make sure we have a fresh signed prekey + KEM prekey. Returns true if they changed. */
export function ensurePrekeys() {
  const s = pkStore();
  const t = nowS();
  let changed = false;
  const newest = (arr) => arr.reduce((a, b) => (!a || b.ts > a.ts ? b : a), null);
  const ns = newest(s.spk);
  if (!ns || t - ns.ts > PK_ROTATE_S) {
    const sk = x25519.utils.randomPrivateKey();
    s.spk.push({ id: s.next++, pub: b64(x25519.getPublicKey(sk)), priv: b64(sk), ts: t });
    changed = true;
  }
  const nk = newest(s.kem);
  if (!nk || t - nk.ts > PK_ROTATE_S) {
    const kp = ml_kem768.keygen();
    s.kem.push({ id: s.next++, pub: b64(kp.publicKey), priv: b64(kp.secretKey), ts: t });
    changed = true;
  }
  // Forget old private halves: messages to them can no longer be opened,
  // which is the point (forward secrecy for first messages).
  const keepNewest = (arr) => {
    const n = newest(arr);
    return arr.filter((e) => e === n || t - e.ts <= PK_KEEP_S);
  };
  // After a long time away the previous ML-KEM key stays one more turn: what
  // is still in the server queue was sealed to it.
  const previous = newest(s.kem.filter((e) => e !== newest(s.kem)));
  const kem = keepNewest(s.kem);
  s.kem = previous && !kem.includes(previous) ? [previous, ...kem] : kem;
  s.spk = keepNewest(s.spk);
  pkSave(s);
  return changed;
}

/** The public half of our current bundle. */
export function currentBundle() {
  const s = pkStore();
  const newest = (arr) => arr.reduce((a, b) => (!a || b.ts > a.ts ? b : a), null);
  const sp = newest(s.spk);
  const km = newest(s.kem);
  if (!sp || !km) return null;
  return { spk_id: sp.id, spk: sp.pub, kem_id: km.id, kem: km.pub };
}

/** Make n one-time prekeys; keeps the private halves, returns the public ones. */
export function makeOneTimePrekeys(n) {
  const s = pkStore();
  const out = [];
  for (let i = 0; i < n; i++) {
    const sk = x25519.utils.randomPrivateKey();
    const id = s.next++;
    s.opk[id] = b64(sk);
    out.push({ id, key: b64(x25519.getPublicKey(sk)) });
  }
  // Never keep more than 300 unused private halves around.
  const ids = Object.keys(s.opk).map(Number).sort((a, b) => a - b);
  for (const id of ids.slice(0, Math.max(0, ids.length - 300))) delete s.opk[id];
  pkSave(s);
  return out;
}

export function dropAllOneTimePrekeys() {
  const s = pkStore();
  s.opk = {};
  pkSave(s);
}

function useOneTimePrekey(id) {
  const s = pkStore();
  if (s.opk[id]) { delete s.opk[id]; pkSave(s); }
}

export function bundleSigMessage(userId, b, ts) {
  return ['offline-keys-v2', userId, b.spk_id, b.spk, b.kem_id, b.kem, ts].join('|');
}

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
    const msg = bundleSigMessage(userId, b, info.keys_ts);
    const pub = spkiToRaw(new Uint8Array(unb64(identityPubB64)));
    const ok = p256.verify(new Uint8Array(unb64(info.keys_sig)), sha256(new TextEncoder().encode(msg)), pub);
    if (!ok) return null;
    // A bundle older than its rotation window + grace is stale: don't start a
    // session with it. (Envelopes may: the owner keeps the newest key.)
    if (!anyAge && nowS() - Number(info.keys_ts) > PK_KEEP_S) return null;
    return { ...b, ts: Number(info.keys_ts) };
  } catch (e) {
    return null;
  }
}

/** Initiator half: returns the new root and the field the peer needs. */
async function pqxdhInit(rootB64, bundle, opk, salt) {
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(new Uint8Array(unb64(bundle.kem)));
  const xsk = x25519.utils.randomPrivateKey();
  const x1 = x25519.getSharedSecret(xsk, new Uint8Array(unb64(bundle.spk)));
  const x2 = opk ? x25519.getSharedSecret(xsk, new Uint8Array(unb64(opk.key))) : new Uint8Array(0);
  const opkId = opk ? String(opk.id) : '-';
  const info = 'pqxdh2|' + bundle.spk_id + '|' + bundle.kem_id + '|' + opkId;
  const root = await hkdf(concatBytes(new Uint8Array(unb64(rootB64)), new Uint8Array(sharedSecret), x1, x2), salt, info, 32);
  const field = ['P2', bundle.spk_id, bundle.kem_id, opkId, b64(new Uint8Array(cipherText)), b64(x25519.getPublicKey(xsk))].join(',');
  return { rootB64: b64(root), field };
}

/** Responder half: rebuild the root from the field with our private prekeys. */
async function pqxdhAccept(rootB64, field, salt) {
  const p = String(field).split(',');
  if (p.length !== 6 || p[0] !== 'P2') throw new Error('bad handshake');
  const [, spkId, kemId, opkId, ctB64, xEphB64] = p;
  const s = pkStore();
  const spk = s.spk.find((e) => String(e.id) === spkId);
  const kem = s.kem.find((e) => String(e.id) === kemId);
  if (!spk || !kem) throw new Error('prekey expired');
  const opkPriv = opkId === '-' ? null : s.opk[opkId];
  if (opkId !== '-' && !opkPriv) throw new Error('one-time prekey already used');
  const ss = ml_kem768.decapsulate(new Uint8Array(unb64(ctB64)), new Uint8Array(unb64(kem.priv)));
  const xEph = new Uint8Array(unb64(xEphB64));
  const x1 = x25519.getSharedSecret(new Uint8Array(unb64(spk.priv)), xEph);
  const x2 = opkPriv ? x25519.getSharedSecret(new Uint8Array(unb64(opkPriv)), xEph) : new Uint8Array(0);
  const info = 'pqxdh2|' + spkId + '|' + kemId + '|' + opkId;
  const root = await hkdf(concatBytes(new Uint8Array(unb64(rootB64)), new Uint8Array(ss), x1, x2), salt, info, 32);
  return { rootB64: b64(root), opkId: opkId === '-' ? null : opkId };
}

// ============ RATCHET STATE ============

export async function bootstrapRootKey(myLongPriv, peerLongPubB64) {
  const dhBits = await ecdhBits(myLongPriv, peerLongPubB64);
  const salt = new TextEncoder().encode('offline-ratchet-init-v1');
  return hkdf(dhBits, salt, RATCHET_INFO, 32);
}

// One live ratchet object per contact, independent of which copy of the
// contact object a caller holds. React state replaces contact objects on every
// update (typing, unread, new message…), so a ratchet created or advanced on an
// older copy used to be lost — the next message then re-bootstrapped the chain
// and the peer could no longer decrypt until the chat was reset.
const ratchetCache = {};

// Each session is also stored under its own key, on every step. `seq` tells
// which copy is newest, so an old copy inside a saved contact never wins, and
// group members who are not contacts have sessions too.
const RT = 'rt:';
const RT_IDS = 'rtIds';
function storeRatchet(id, r) {
  r.seq = (r.seq || 0) + 1;
  ls(RT + id, r);
  const ids = ls(RT_IDS) || [];
  if (!ids.includes(id)) ls(RT_IDS, [...ids, id]);
}

function ratchetValid(r) {
  return !!(r && r.rootKeyB64 && r.version === RATCHET_VERSION);
}

/** The identity key a stored session belongs to (pinned), if we have one. */
export function sessionPeerKey(contactId) {
  const r = ratchetCache[contactId] || ls(RT + contactId);
  return ratchetValid(r) && r.peerPubB64 ? r.peerPubB64 : null;
}

/** Forget sessions with people who are neither contacts nor in our groups. */
export function sweepRatchets(keep) {
  for (const id of ls(RT_IDS) || []) if (!keep(id)) dropRatchet(id);
}

export function getCachedRatchet(contactId) {
  return ratchetCache[contactId] || null;
}

export function dropRatchet(contactId) {
  delete ratchetCache[contactId];
  retireControlKeys(contactId);
  ls(RT + contactId, null);
  const ids = ls(RT_IDS) || [];
  if (ids.includes(contactId)) ls(RT_IDS, ids.filter((x) => x !== contactId));
}

export function clearRatchetCache() {
  for (const k of Object.keys(ratchetCache)) delete ratchetCache[k];
  ctlOut.clear();
  opened.clear();
  tags.clear();
  ctlIn.clear();
}

/*
 * Ratchet v7.
 *
 * Both sides start from root0 = HKDF(ECDH(identity A, identity B)), which
 * binds the session to both identities. Roles are fixed by comparing public
 * keys, so two people writing "hi" at the same moment don't break it:
 *   - the initiator (smaller key) opens the session with PQXDH v2 against the
 *     peer's SIGNED prekey bundle (+ a one-time prekey when the server has
 *     one), then a normal Double Ratchet step.
 *   - the responder may write before it has heard anything; those messages use
 *     a one-way "early" chain from its OWN PQXDH handshake against the
 *     initiator's bundle, so they too have forward secrecy and PQ protection.
 *     Its first reply after hearing the initiator is a normal ratchet step.
 * Each side repeats its handshake field until the other answers, so a lost
 * first message can't leave the two roots apart. No classical-only fallback.
 *
 * POST-QUANTUM RATCHET. PQXDH protects the start; after it, ML-KEM keeps
 * turning with the DH ratchet. Every chain of the responder carries a fresh
 * ML-KEM-768 public key; the initiator answers in its next chain with a
 * ciphertext to that key, and the shared secret goes into the root together
 * with the ECDH output. So each round trip brings a new post-quantum secret:
 * someone who once copied the session is locked out again, also with a
 * quantum computer. The field is in every message of a chain (any of them may
 * arrive first) and is authenticated. A new chain without it is refused.
 */
const RATCHET_VERSION = 7;
export const DR_TAG = 'DR7';
const KEM_PUB_LEN = 1184;
const KEM_CT_LEN = 1088;
// n, pn and the post-quantum field together are always this many characters,
// so a packet's size does not tell which kind of field it carries.
const DR_VAR_LEN = 1623;

function padPqField(pq, n, pn) {
  return pq + '.'.repeat(Math.max(0, DR_VAR_LEN - pq.length - String(n).length - String(pn).length));
}

function kemFieldBytes(field, tag, len) {
  if (!String(field).startsWith(tag + ',')) throw new Error('post-quantum ratchet field missing');
  const b = new Uint8Array(unb64(String(field).slice(2)));
  if (b.length !== len) throw new Error('bad post-quantum ratchet field');
  return b;
}
const EARLY_SALT = new TextEncoder().encode('offline-early-chain-v1');

function isInitiator(myPubB64, peerPubB64) {
  return myPubB64 < peerPubB64;
}

async function earlyChainKey(earlyRootB64, senderPubB64) {
  return hkdf(new Uint8Array(unb64(earlyRootB64)), EARLY_SALT, 'early|' + senderPubB64, 32);
}

function concatBytes(...parts) {
  const len = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

async function newRatchet(peerPubB64, myKeys) {
  const rootKey = b64(await bootstrapRootKey(myKeys.privateKey, peerPubB64));
  return {
    version: RATCHET_VERSION,
    initiator: isInitiator(myKeys.pubB64, peerPubB64),
    root0B64: rootKey,
    rootKeyB64: rootKey,
    sendChainKeyB64: null,
    recvChainKeyB64: null,
    sendDhPubB64: myKeys.pubB64,
    sendDhPrivB64: b64(myKeys.privateKey),
    peerDhPubB64: null,
    sendCount: 0,
    recvCount: 0,
    prevSendCount: 0,
    skippedKeysB64: {},
    earlySendCkB64: null,
    earlySendN: 0,
    earlyRecvCkB64: null,
    earlyRecvN: 0,
    pqInit: null, // initiator: PQXDH field repeated until the peer answers
    earlyPq: null, // responder: PQXDH field of its early chain
    kemSeedB64: null, // responder: secret of the ML-KEM key in our current chain
    kemField: null, // what our current chain carries: 'K,<key>' or 'C,<ciphertext>'
    answered: false,
    pqBootstrapped: false,
    peerPubB64,
    hsMain: null, // which handshake of theirs this session began with
    hsEarly: null, // ... and their early chain
    born: 0, // when they sent it (their clock)
    bornHere: 0, // ... and when it got here (ours)
    lastMain: 0, // their newest ordinary message (their clock)
  };
}

export async function getOrCreateRatchet(contactId, contacts, myKeys, saveContacts) {
  const contact = contacts[contactId];
  if (!contact || !contact.publicKey) return null;
  const cached = ratchetCache[contactId];
  if (ratchetValid(cached) && (!cached.peerPubB64 || cached.peerPubB64 === contact.publicKey)) {
    contact.ratchet = cached;
    return cached;
  }
  if (cached) delete ratchetCache[contactId];
  // Newest valid copy: the session's own record, or the one in the contact.
  const best = [ls(RT + contactId), contact.ratchet]
    .filter((x) => ratchetValid(x) && (!x.peerPubB64 || x.peerPubB64 === contact.publicKey))
    .sort((x, y) => (y.seq || 0) - (x.seq || 0))[0];
  if (best) {
    contact.ratchet = best;
    ratchetCache[contactId] = best;
    return best;
  }
  if (contact.ratchet) delete contact.ratchet;

  contact.ratchet = await newRatchet(contact.publicKey, myKeys);
  ratchetCache[contactId] = contact.ratchet;
  if (saveContacts) saveContacts();
  return contact.ratchet;
}

/** Is the session with this contact post-quantum protected? */
export function ratchetIsPQ(contactId) {
  const r = ratchetCache[contactId];
  return !!(r && r.pqBootstrapped);
}

export async function dhRatchetStep(ratchet, newPeerDhPubB64, peerField) {
  // Responder: the peer's new chain answers the ML-KEM key we offered. (Its
  // very first chain has the PQXDH handshake instead.)
  let recvKem = null;
  let peerEk = null;
  if (ratchet.initiator) {
    peerEk = kemFieldBytes(peerField, 'K', KEM_PUB_LEN);
  } else if (ratchet.kemSeedB64) {
    const ct = kemFieldBytes(peerField, 'C', KEM_CT_LEN);
    const kp = ml_kem768.keygen(new Uint8Array(unb64(ratchet.kemSeedB64)));
    recvKem = { ct, ek: kp.publicKey, ss: ml_kem768.decapsulate(ct, kp.secretKey) };
  }

  ratchet.prevSendCount = ratchet.sendCount;
  ratchet.sendCount = 0;
  ratchet.recvCount = 0;
  ratchet.peerDhPubB64 = newPeerDhPubB64;

  const sendPriv = await importDhPriv(ratchet.sendDhPrivB64);
  let dhOutput = await ecdhBits(sendPriv, newPeerDhPubB64);
  let { newRootKey, newChainKey } = await kdfRootKem(unb64(ratchet.rootKeyB64), dhOutput, recvKem);
  ratchet.rootKeyB64 = b64(newRootKey);
  ratchet.recvChainKeyB64 = b64(newChainKey);
  await noteControlKey(ratchet, newRootKey, true);

  const newSendKp = await newDhKeypair();
  ratchet.sendDhPubB64 = await exportDhPub(newSendKp);
  ratchet.sendDhPrivB64 = await exportDhPriv(newSendKp);
  dhOutput = await ecdhBits(newSendKp.privateKey, newPeerDhPubB64);

  let sendKem = null;
  if (ratchet.initiator) {
    const e = ml_kem768.encapsulate(peerEk);
    sendKem = { ct: e.cipherText, ek: peerEk, ss: e.sharedSecret };
    ratchet.kemField = 'C,' + b64(e.cipherText);
  } else {
    const seed = getRandomBytes(64);
    ratchet.kemSeedB64 = b64(seed); // replaces the old one: that secret is gone
    ratchet.kemField = 'K,' + b64(ml_kem768.keygen(seed).publicKey);
  }
  ({ newRootKey, newChainKey } = await kdfRootKem(unb64(ratchet.rootKeyB64), dhOutput, sendKem));
  ratchet.rootKeyB64 = b64(newRootKey);
  ratchet.sendChainKeyB64 = b64(newChainKey);
  await noteControlKey(ratchet, newRootKey, false);
}

const SKIP_KEEP_S = 30 * 86400;
const SKIP_MAX = 2000;

function skippedValue(v) {
  const i = String(v).indexOf('|');
  return i < 0 ? String(v) : String(v).slice(0, i);
}

/** Drop skipped keys older than 30 days, and the oldest beyond 2000. */
function pruneSkipped(r) {
  const t = nowS();
  const entries = Object.entries(r.skippedKeysB64 || {});
  const kept = entries
    .map(([k, v]) => [k, v, parseInt(String(v).split('|')[1] || String(t), 10)])
    .filter(([, , ts]) => t - ts <= SKIP_KEEP_S)
    .sort((a, b) => b[2] - a[2])
    .slice(0, SKIP_MAX);
  r.skippedKeysB64 = {};
  for (const [k, v] of kept) r.skippedKeysB64[k] = v;
}

export async function skipMessageKeys(ratchet, until) {
  if (ratchet.recvCount + RATCHET_MAX_SKIP < until) throw new Error('too many skipped messages');
  if (!ratchet.recvChainKeyB64) return;
  const t = nowS();
  while (ratchet.recvCount < until) {
    const ck = unb64(ratchet.recvChainKeyB64);
    const { messageKey, newChainKey } = await kdfChain(ck);
    ratchet.skippedKeysB64[ratchet.peerDhPubB64 + ':' + ratchet.recvCount] = b64(messageKey) + '|' + t;
    ratchet.recvChainKeyB64 = b64(newChainKey);
    ratchet.recvCount++;
  }
}

async function trySkippedMessageKey(ratchet, peerDhPubB64, n, ciphertextPacked, ad) {
  const key = peerDhPubB64 + ':' + n;
  const v = ratchet.skippedKeysB64[key];
  if (!v) return null;
  const mk = new Uint8Array(unb64(skippedValue(v)));
  const pt = aesGcmDecrypt(mk, ciphertextPacked, ad); // throws on a bad message: key kept
  delete ratchet.skippedKeysB64[key];
  return new TextDecoder().decode(unpadFromBucket(new Uint8Array(pt)));
}

// ============ DR ENCRYPT ============

function needBundle(contact) {
  if (!contact || !contact.bundle) {
    const e = new Error('The contact has no valid post-quantum keys yet (they need the latest version of Offline).');
    e.code = 'NO_BUNDLE';
    throw e;
  }
  return contact.bundle;
}

/** Take the one-time prekey fetched for this contact (single use). */
function takeOpk(contact) {
  const o = contact && contact.opk ? contact.opk : null;
  if (contact) delete contact.opk;
  return o;
}

async function openSession(ratchet, contact) {
  // PQXDH v2 (initiator): signed X25519 + ML-KEM prekeys, optional one-time prekey.
  const bundle = needBundle(contact);
  const hs = await pqxdhInit(ratchet.rootKeyB64, bundle, takeOpk(contact), PQXDH_SALT);
  ratchet.rootKeyB64 = hs.rootB64;
  ratchet.pqInit = hs.field;
  ratchet.pqBootstrapped = true;
  const kp = await newDhKeypair();
  ratchet.sendDhPubB64 = await exportDhPub(kp);
  ratchet.sendDhPrivB64 = await exportDhPriv(kp);
  ratchet.peerDhPubB64 = contact.publicKey;
  const dh = await ecdhBits(kp.privateKey, contact.publicKey);
  const { newRootKey, newChainKey } = await kdfRoot(unb64(ratchet.rootKeyB64), dh);
  ratchet.rootKeyB64 = b64(newRootKey);
  ratchet.sendChainKeyB64 = b64(newChainKey);
  await noteControlKey(ratchet, newRootKey, false);
}

export async function encryptMessageDR(contactId, plaintext, contacts, myKeys, saveContacts) {
  const ratchet = await getOrCreateRatchet(contactId, contacts, myKeys, saveContacts);
  if (!ratchet) throw new Error('no ratchet -- peer pubkey unknown');
  const contact = contacts[contactId];

  let mode = 'm';
  let dhPub, n, pn, messageKey;
  if (!ratchet.sendChainKeyB64 && ratchet.initiator) await openSession(ratchet, contact);

  if (ratchet.sendChainKeyB64) {
    const r = await kdfChain(unb64(ratchet.sendChainKeyB64));
    ratchet.sendChainKeyB64 = b64(r.newChainKey);
    messageKey = r.messageKey;
    n = ratchet.sendCount++;
    pn = ratchet.prevSendCount;
    dhPub = ratchet.sendDhPubB64;
  } else {
    // Responder writing before hearing anything: a one-way early chain from
    // its OWN fresh PQXDH handshake against the initiator's prekeys, so these
    // messages get forward secrecy and PQ protection too.
    mode = 'e';
    if (!ratchet.earlySendCkB64) {
      const hs = await pqxdhInit(ratchet.root0B64, needBundle(contact), takeOpk(contact), PQXDH_EARLY_SALT);
      ratchet.earlyPq = hs.field;
      ratchet.earlySendCkB64 = b64(await earlyChainKey(hs.rootB64, myKeys.pubB64));
      await noteControlKey(ratchet, unb64(hs.rootB64), false);
    }
    const r = await kdfChain(unb64(ratchet.earlySendCkB64));
    ratchet.earlySendCkB64 = b64(r.newChainKey);
    messageKey = r.messageKey;
    n = ratchet.earlySendN++;
    pn = 0;
    dhPub = myKeys.pubB64;
  }
  storeRatchet(contactId, ratchet);
  if (saveContacts) saveContacts();

  // Early chain and the initiator's first chain carry their PQXDH handshake,
  // every later chain its ML-KEM ratchet field.
  let pq = mode === 'e' ? ratchet.earlyPq
    : (ratchet.initiator && !ratchet.answered) ? ratchet.pqInit : ratchet.kemField;
  if (!pq) throw new Error('no post-quantum field'); // never send without it
  pq = padPqField(pq, n, pn);
  const ad = new TextEncoder().encode([DR_TAG, mode, dhPub, n, pn, pq].join('|'));
  const data = padToBucket(new TextEncoder().encode(plaintext));
  const packed = aesGcmEncrypt(new Uint8Array(messageKey), data, ad);
  return [DR_TAG, mode, dhPub, n, pn, pq, b64(packed)].join('\n');
}

// ============ DR DECRYPT ============
// Everything runs on a COPY of the session. Only a message that decrypts and
// authenticates is allowed to change the real state, so a damaged or forged
// packet can never move the ratchet, burn a key or reset the session.

function cloneRatchet(r) { return JSON.parse(JSON.stringify(r)); }
function commitRatchet(r, w) {
  pruneSkipped(w);
  for (const k of Object.keys(r)) delete r[k];
  Object.assign(r, w);
}

/**
 * They started over (new phone, or a session that was lost): their message
 * brings a handshake we have not seen. Only the holder of their identity key
 * can make one, so it is accepted at once and replaces the old session, as in
 * Signal. One that is older than the session we have is a straggler: refused,
 * the sender's outbox sends that message again.
 */
async function sessionFor(ratchet, mode, hs, sentAt, myKeys) {
  const w = cloneRatchet(ratchet);
  // An early message after ordinary ones: they no longer have the session.
  const lostIt = w.answered && w.lastMain && sentAt > w.lastMain;
  const begun = mode === 'e' ? !!(w.earlyRecvCkB64 || lostIt) : !!w.pqBootstrapped;
  if (!hs || !begun || hs === (mode === 'e' ? w.hsEarly : w.hsMain)) return w;
  if (isStraggler(w, sentAt)) throw staleError();
  if (mode === 'e' && !w.answered) {
    // Our own new session may still be on its way to them: keep that part.
    w.earlyRecvCkB64 = null;
    w.earlyRecvN = 0;
    for (const k of Object.keys(w.skippedKeysB64)) if (k.startsWith('E:')) delete w.skippedKeysB64[k];
    return w;
  }
  return { ...(await newRatchet(ratchet.peerPubB64, myKeys)), seq: ratchet.seq };
}

// Only for a while: later than that, it is their clock that was set back.
const STRAGGLER_S = 600;
function isStraggler(r, sentAt) {
  return !!(sentAt && r.born && sentAt < r.born
    && Math.abs(Date.now() / 1000 - (r.bornHere || 0)) < STRAGGLER_S);
}

function staleError() {
  const e = new Error('from before the current session');
  e.code = 'STALE';
  return e;
}

export async function decryptMessageDR(senderId, envelope, contacts, myKeys, saveContacts, sentAt = 0) {
  try {
    return await openMessageDR(senderId, envelope, contacts, myKeys, saveContacts, sentAt);
  } catch (e) {
    // Written before they started over: no reason to reset the new session.
    const r = ratchetCache[senderId];
    if (r && isStraggler(r, sentAt)) throw staleError();
    throw e;
  }
}

async function openMessageDR(senderId, envelope, contacts, myKeys, saveContacts, sentAt) {
  const parts = envelope.split('\n');
  if (parts[0] !== DR_TAG || parts.length !== 7) throw new Error('not a ' + DR_TAG + ' envelope');
  const [, mode, peerDhPubB64, nStr, pnStr, pqPadded, ctB64] = parts;
  const pq = pqPadded.replace(/\.+$/, '');
  const n = parseInt(nStr, 10);
  const pn = parseInt(pnStr, 10);
  if (!(n >= 0) || !(pn >= 0)) throw new Error('bad counters');
  const ctPacked = new Uint8Array(unb64(ctB64));
  const ad = new TextEncoder().encode([DR_TAG, mode, peerDhPubB64, n, pn, pqPadded].join('|'));

  const ratchet = await getOrCreateRatchet(senderId, contacts, myKeys, saveContacts);
  if (!ratchet) throw new Error('no ratchet for sender');
  const hs = pq.startsWith('P2,') ? b64(sha256(new TextEncoder().encode(pq))) : null;
  const w = await sessionFor(ratchet, mode, hs, sentAt, myKeys);
  let usedOpk = null;

  const open = (mk) => new TextDecoder().decode(unpadFromBucket(new Uint8Array(aesGcmDecrypt(new Uint8Array(mk), ctPacked, ad))));
  const finish = (out) => {
    commitRatchet(ratchet, w);
    storeRatchet(senderId, ratchet);
    if (usedOpk) useOneTimePrekey(usedOpk);
    if (saveContacts) saveContacts();
    return out;
  };

  if (mode === 'e') {
    // Early message from a responder: separate chain, main ratchet untouched.
    if (!w.initiator) throw new Error('early message from initiator');
    const key = 'E:' + n;
    if (w.skippedKeysB64[key]) {
      const out = open(unb64(skippedValue(w.skippedKeysB64[key])));
      delete w.skippedKeysB64[key];
      return finish(out);
    }
    if (n < w.earlyRecvN) throw new Error('early key already used');
    if (n - w.earlyRecvN > RATCHET_MAX_SKIP) throw new Error('too many skipped messages');
    let ck;
    if (w.earlyRecvCkB64) {
      ck = unb64(w.earlyRecvCkB64);
    } else {
      const hx = await pqxdhAccept(w.root0B64, pq, PQXDH_EARLY_SALT);
      usedOpk = hx.opkId;
      ck = await earlyChainKey(hx.rootB64, contacts[senderId].publicKey);
      await noteControlKey(w, unb64(hx.rootB64), true);
      w.hsEarly = hs;
      w.born = sentAt;
      w.bornHere = Date.now() / 1000;
    }
    let i = w.earlyRecvN;
    let mk = null;
    const t = nowS();
    const skippedNow = {};
    while (i <= n) {
      const r = await kdfChain(ck);
      ck = r.newChainKey;
      if (i === n) mk = r.messageKey;
      else skippedNow['E:' + i] = b64(r.messageKey) + '|' + t;
      i++;
    }
    const out = open(mk);
    Object.assign(w.skippedKeysB64, skippedNow);
    w.earlyRecvN = i;
    w.earlyRecvCkB64 = b64(ck);
    return finish(out);
  }
  if (mode !== 'm') throw new Error('unknown mode');

  // Responder: finish the PQXDH handshake before the first ratchet step.
  if (!w.initiator && !w.peerDhPubB64 && !w.pqBootstrapped) {
    const hx = await pqxdhAccept(w.rootKeyB64, pq, PQXDH_SALT);
    w.rootKeyB64 = hx.rootB64;
    w.pqBootstrapped = true;
    w.hsMain = hs;
    w.born = sentAt;
    w.bornHere = Date.now() / 1000;
    usedOpk = hx.opkId;
  }

  try {
    const skipped = await trySkippedMessageKey(w, peerDhPubB64, n, ctPacked, ad);
    if (skipped !== null) return finish(skipped);
  } catch (e) { /* not that key: carry on with the chain */ }

  if (w.peerDhPubB64 !== peerDhPubB64) {
    if (w.peerDhPubB64) await skipMessageKeys(w, pn);
    await dhRatchetStep(w, peerDhPubB64, pq);
    if (w.initiator) { w.answered = true; w.pqInit = null; }
  }

  await skipMessageKeys(w, n);
  const r = await kdfChain(unb64(w.recvChainKeyB64));
  const out = open(r.messageKey);
  w.recvChainKeyB64 = b64(r.newChainKey);
  w.recvCount++;
  w.lastMain = Math.max(w.lastMain || 0, sentAt);
  return finish(out);
}

// ============ CONTROL PACKETS (CT1) ============
/*
 * Receipts, typing, online status, call set-up, cover traffic and the like.
 * They are often dropped (nobody online) and must not wait for each other, so
 * they don't take a step in the ratchet. Each has its own key, made from a
 * control key that is post-quantum protected in one of two ways:
 *
 *   1. From the ratchet. Every turn gives a control key next to its message
 *      keys, so it heals and is forgotten together with them. A packet uses
 *      the newest one the peer is known to have.
 *   2. One-shot, where there is no session yet and for calls (which must work
 *      even if the session is broken): PQXDH against the peer's signed
 *      prekeys, as at the start of a session. The handshake travels in the
 *      packet, so any packet can be opened by itself, in any order. The peer
 *      answers with the same key.
 *
 * Wire: CT1 \n keyId \n salt \n handshake or '-' \n ciphertext
 * There is no other format: nothing leaves this phone without ML-KEM.
 */
export const CTL_TAG = 'CT1';
const CTL_SALT = new TextEncoder().encode('offline-ctl-v1');
const CTL_PQXDH_SALT = new TextEncoder().encode('offline-ctl-pqxdh-v1');
const CTL_RATCHET_KEYS = 6; // three turns: packets already on their way still open
// Makes a packet exactly as long as a short Double Ratchet message.
const CTL_FIELD_LEN = 1710;
const CTL_REPLY_MS = 2 * 60 * 1000; // how long a one-shot key of theirs is used to answer
const CTL_ONCE_MS = 60 * 60 * 1000; // how long one of ours is used

async function controlKeyFrom(root, info) {
  const k = await hkdf(new Uint8Array(root), CTL_SALT, info, 32);
  const id = b64(sha256(concatBytes(new TextEncoder().encode('offline-ctl-id|'), k))).slice(0, 16);
  return { id, k: b64(k) };
}

/** A turn of the ratchet: `heard` = the peer made this root, so it surely has it. */
async function noteControlKey(ratchet, root, heard) {
  const c = await controlKeyFrom(root, 'ratchet');
  ratchet.ctl = [{ ...c, heard }, ...(ratchet.ctl || [])].slice(0, CTL_RATCHET_KEYS);
}

function ratchetControlKeys(peerId, peerPubB64) {
  const r = ratchetCache[peerId] || ls(RT + peerId);
  return ratchetValid(r) && r.peerPubB64 === peerPubB64 && Array.isArray(r.ctl) ? r.ctl : [];
}

// One-shot keys, in memory only. { id, k, pub, made, last, dead?, field?, kem? }
const ctlOut = new Map(); // peerId -> keys we made, newest first
const ctlIn = new Map(); // peerId -> keys they made, most recently used first

function keepKey(map, peerId, key) {
  const list = [key, ...(map.get(peerId) || []).filter((x) => x.id !== key.id)].slice(0, 4);
  map.delete(peerId);
  map.set(peerId, list);
  if (map.size > 300) map.delete(map.keys().next().value);
}

/** After a reset the peer may be a new phone: open with the old keys, never send with them. */
function retireControlKeys(peerId) {
  for (const map of [ctlOut, ctlIn]) for (const x of map.get(peerId) || []) x.dead = true;
}

const making = new Map(); // several packets at once share one new key
function oneShotKey(peerId, peerPubB64, bundle, myKeys) {
  const have = (ctlOut.get(peerId) || []).find((x) => !x.dead && x.pub === peerPubB64
    && x.kem === bundle.kem && Date.now() - x.made < CTL_ONCE_MS);
  if (have) { have.last = Date.now(); return Promise.resolve(have); }
  const tag = peerId + '|' + peerPubB64 + '|' + bundle.kem;
  if (!making.has(tag)) {
    making.set(tag, makeOneShotKey(peerId, peerPubB64, bundle, myKeys).finally(() => making.delete(tag)));
  }
  return making.get(tag);
}

async function makeOneShotKey(peerId, peerPubB64, bundle, myKeys) {
  const root0 = b64(await bootstrapRootKey(myKeys.privateKey, peerPubB64));
  const hs = await pqxdhInit(root0, bundle, null, CTL_PQXDH_SALT);
  const c = await controlKeyFrom(unb64(hs.rootB64), 'once|' + myKeys.pubB64 + '|' + peerPubB64);
  const key = { ...c, field: hs.field, kem: bundle.kem, pub: peerPubB64, made: Date.now(), last: Date.now() };
  keepKey(ctlOut, peerId, key);
  return key;
}

/**
 * The key for the next control packet to someone. getBundle() gives their
 * signed prekeys and is only asked when a new one-shot key is needed.
 *   call  part of a call: the ratchet is only used if nothing else works
 *   ring  the start of a call: always from their current prekeys
 *   live  we are connected to them, so they still hold the call's key
 */
async function controlKeyTo(peerId, peerPubB64, myKeys, getBundle, { call, ring, live } = {}) {
  const ratchetKey = () => {
    const l = ratchetControlKeys(peerId, peerPubB64);
    return l.find((x) => x.heard) || l[0] || null;
  };
  if (!call) {
    const r = ratchetKey();
    if (r) return r;
  }
  if (ring) {
    // A new call: whatever was used before may be gone (their app was closed,
    // or they have a new phone). Also for the packets right behind this one.
    for (const map of [ctlOut, ctlIn]) for (const x of map.get(peerId) || []) x.last = 0;
  } else {
    const t = Date.now();
    const theirs = (ctlIn.get(peerId) || []).find((x) => !x.dead && x.pub === peerPubB64 && (live || t - x.last < CTL_REPLY_MS));
    const ours = call
      ? (ctlOut.get(peerId) || []).find((x) => !x.dead && x.pub === peerPubB64 && (live || t - x.last < CTL_ONCE_MS))
      : null;
    if (theirs && (!ours || theirs.last >= ours.last)) return theirs;
    if (ours) return ours;
  }
  const bundle = await getBundle();
  if (bundle) return oneShotKey(peerId, peerPubB64, bundle, myKeys);
  const r = ratchetKey();
  if (r) return r;
  const e = new Error('no post-quantum key for this person yet');
  e.code = 'NO_BUNDLE';
  throw e;
}

function lengthPrefixed(bytes) {
  const n = bytes.length;
  return concatBytes(new Uint8Array([n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff]), bytes);
}

/**
 * Encrypt a control packet. Everything but call set-up is filled up to exactly
 * the size of a short message, so on the network they look the same. Call
 * packets are marked as calls for the relay anyway, and must be quick.
 */
export async function encryptControl(peerId, peerPubB64, plaintext, myKeys, getBundle, opts = {}) {
  const key = await controlKeyTo(peerId, peerPubB64, myKeys, getBundle, opts);
  // Theirs is answered with its id alone: the handshake was theirs.
  const field = key.field || '-';
  const salt = getRandomBytes(16);
  const head = [
    CTL_TAG, key.id, b64(salt),
    opts.call ? field : field + '.'.repeat(Math.max(0, CTL_FIELD_LEN - field.length)),
  ].join('\n');
  const mk = await hkdf(new Uint8Array(unb64(key.k)), salt, 'packet|' + myKeys.pubB64, 32);
  const bytes = new TextEncoder().encode(plaintext);
  const ct = aesGcmEncrypt(mk, opts.call ? lengthPrefixed(bytes) : padToBucket(bytes), new TextEncoder().encode(head));
  return head + '\n' + b64(ct);
}

/** Open a control packet from someone the sealed envelope has already proven. */
export async function decryptControl(senderId, senderPubB64, envelope, myKeys) {
  const parts = String(envelope).split('\n');
  if (parts[0] !== CTL_TAG || parts.length !== 5) throw new Error('not a control packet');
  const [, id, saltB64, fieldPadded, ctB64] = parts;
  const field = fieldPadded.replace(/\.+$/, '');
  const mine = (x) => x.id === id && (!x.pub || x.pub === senderPubB64);
  let key = ratchetControlKeys(senderId, senderPubB64).find(mine)
    || (ctlOut.get(senderId) || []).find(mine);
  let theirs = key ? null : (ctlIn.get(senderId) || []).find(mine);
  if (!key && !theirs) {
    if (field === '-') throw new Error('unknown control key');
    const root0 = b64(await bootstrapRootKey(myKeys.privateKey, senderPubB64));
    const hs = await pqxdhAccept(root0, field, CTL_PQXDH_SALT);
    theirs = { ...(await controlKeyFrom(unb64(hs.rootB64), 'once|' + senderPubB64 + '|' + myKeys.pubB64)), pub: senderPubB64, made: Date.now() };
    if (theirs.id !== id) throw new Error('bad control handshake');
  }
  key = key || theirs;
  const head = parts.slice(0, 4).join('\n');
  const mk = await hkdf(new Uint8Array(unb64(key.k)), new Uint8Array(unb64(saltB64)), 'packet|' + senderPubB64, 32);
  const pt = aesGcmDecrypt(mk, new Uint8Array(unb64(ctB64)), new TextEncoder().encode(head));
  // Only a packet that opened may bring in a key or keep one in use.
  if (theirs) { theirs.last = Date.now(); keepKey(ctlIn, senderId, theirs); }
  return new TextDecoder().decode(unpadFromBucket(new Uint8Array(pt)));
}

// ============ UTILITIES ============

export async function fingerprint(pubKeyB64) {
  const buf = unb64(pubKeyB64);
  const hash = sha256(new Uint8Array(buf));
  return Array.from(hash).slice(0, 6).map((b) => b.toString(16).padStart(2, '0')).join(':');
}

/**
 * Safety number for a conversation: SHA-256 over both identity keys (sorted,
 * so both phones get the same result), shown as 6 groups of 5 digits
 * (about 100 bits). Each group comes from 5 bytes of the hash, mod 100000.
 */
export function safetyNumber(pubA, pubB) {
  const [x, y] = [String(pubA), String(pubB)].sort();
  const enc = new TextEncoder();
  const h = sha256(new Uint8Array([...enc.encode('offline-safety-v1|'), ...new Uint8Array(unb64(x)), ...new Uint8Array(unb64(y))]));
  const groups = [];
  for (let g = 0; g < 6; g++) {
    let n = 0;
    for (let i = 0; i < 5; i++) n = n * 256 + h[g * 5 + i];
    groups.push(String(n % 100000).padStart(5, '0'));
  }
  return groups.join(' ');
}

const _pubKeyToUserIdCache = new Map();

export async function pubKeyToUserId(pubKeyB64) {
  if (_pubKeyToUserIdCache.has(pubKeyB64)) return _pubKeyToUserIdCache.get(pubKeyB64);
  const buf = unb64(pubKeyB64);
  const hash = sha256(new Uint8Array(buf));
  const hex = Array.from(hash).map((b) => b.toString(16).padStart(2, '0')).join('');
  _pubKeyToUserIdCache.set(pubKeyB64, hex);
  return hex;
}

export function generateSessionId() {
  const arr = getRandomBytes(24);
  return Array.from(arr).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ============ SIGN-IN CODE (move identity to another phone) ============
// OFFLINE4: the identity key and id, encrypted with AES-256-GCM under a key
// derived from a random 16-character password (80 bits) that the app shows
// next to the code. The code alone is useless, so it can be copied, AirDropped
// or end up on a synced clipboard without giving the keys away.
const SIGNIN_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const SIGNIN_SALT = new TextEncoder().encode('offline-signin-v4');

function normalizePassword(p) {
  return String(p || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

async function signInKey(password, salt) {
  return hkdf(new TextEncoder().encode(normalizePassword(password)), concatBytes(SIGNIN_SALT, salt), 'signin-key', 32);
}

/** Returns { code, password }: show both; the password must be typed on the other phone. */
export async function exportAccountForMobile(myKeys) {
  if (!myKeys) throw new Error('No keys to export');
  const pubB64 = ls('pub');
  const privB64 = ls('priv');
  if (!pubB64 || !privB64) throw new Error('Keys not found in storage');
  const myId = ls('myId') || '';
  const rnd = getRandomBytes(16);
  let pw = '';
  for (let i = 0; i < 16; i++) pw += SIGNIN_ALPHABET[rnd[i] & 31];
  const password = pw.match(/.{4}/g).join('-');
  const salt = getRandomBytes(16);
  const key = await signInKey(password, salt);
  const body = new TextEncoder().encode(JSON.stringify({ pub: pubB64, priv: privB64, id: myId }));
  const ct = aesGcmEncrypt(key, body, new TextEncoder().encode('OFFLINE4'));
  return { code: 'OFFLINE4:' + b64(salt) + ':' + b64(ct), password };
}

function sameBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function b64Bytes(v, what) {
  try { return new Uint8Array(unb64(v)); } catch { throw new Error('Damaged code (' + what + ')'); }
}

/** Does this sign-in code need a password (OFFLINE4)? */
export function signInCodeNeedsPassword(text) {
  return /^OFFLINE4:/.test(String(text || '').replace(/\s+/g, ''));
}

/**
 * Read and fully check a sign-in code BEFORE anything is written. OFFLINE4
 * needs its password; codes from older builds (OFFLINE1/2/3) are still read,
 * but only their identity key and id are used. Checks that the private key
 * really belongs to the public key.
 */
export async function parseSignInCode(text, password) {
  const code = String(text || '').replace(/\s+/g, '');
  const m = /^OFFLINE([1234]):(.*)$/.exec(code);
  if (!m) throw new Error('This is not an Offline sign-in code');
  const v = m[1];
  const parts = m[2].split(':');
  const out = { pubB64: '', privB64: '', myId: '' };
  if (v === '4') {
    if (parts.length !== 2) throw new Error('The code is incomplete');
    if (!normalizePassword(password)) throw new Error('Enter the password shown next to the code');
    let obj;
    try {
      const key = await signInKey(password, b64Bytes(parts[0], 'salt'));
      const pt = aesGcmDecrypt(key, b64Bytes(parts[1], 'data'), new TextEncoder().encode('OFFLINE4'));
      obj = JSON.parse(new TextDecoder().decode(pt));
    } catch (e) {
      throw new Error('Wrong password, or the code is damaged');
    }
    out.pubB64 = obj.pub || '';
    out.privB64 = obj.priv || '';
    out.myId = obj.id || '';
  } else {
    if (parts.length < 2) throw new Error('The code is incomplete');
    out.pubB64 = parts[0];
    out.privB64 = parts[1];
    out.myId = (v === '1' ? parts[2] : v === '2' ? parts[4] : parts[6]) || '';
  }
  if (!out.pubB64 || !out.privB64) throw new Error('The code is incomplete');

  let priv;
  try { priv = privB64ToScalar(out.privB64); } catch { throw new Error('Damaged code (identity key)'); }
  let pubRaw;
  try { pubRaw = spkiToRaw(b64Bytes(out.pubB64, 'identity key')); } catch { throw new Error('Damaged code (identity key)'); }
  if (!sameBytes(p256.getPublicKey(priv, false), pubRaw)) throw new Error('Damaged code: keys do not match');
  out.pubB64 = b64(rawToSpki(pubRaw));
  out.privB64 = b64(priv);
  if (out.myId && !/^[A-Za-z0-9_-]{6,80}$/.test(out.myId)) throw new Error('Damaged code (id)');
  return out;
}

/** Write a checked sign-in code into storage (see parseSignInCode). */
export function storeSignInCode(c) {
  ls('pub', c.pubB64);
  ls('priv', c.privB64);
  // This phone makes its own prekeys; the server's old one-time prekeys
  // (whose private halves stay on the other phone) are cleared on publish.
  ls(PK_STORE, null);
  ls('keysPublished', null);
  ls('opkReset', 1);
}

// ============ MEDIA (video) ============
// A video is encrypted once with its own random AES-256-GCM key, piece by
// piece; the key travels inside the Double-Ratchet message that announces
// the video (the Signal attachment model). AAD binds each piece to its video
// id and position, so pieces can't be swapped or reordered.
export function newMediaKey() { return getRandomBytes(32); }
export function mediaSeal(keyBytes, bytes, aad) {
  return aesGcmEncrypt(keyBytes, bytes, new TextEncoder().encode(aad));
}
export function mediaOpen(keyBytes, packed, aad) {
  return aesGcmDecrypt(keyBytes, packed, new TextEncoder().encode(aad));
}
