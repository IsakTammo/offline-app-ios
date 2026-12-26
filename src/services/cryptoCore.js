/**
 * The key room: everything that touches a secret key.
 *
 * The app never holds a secret key. It asks for things to be done ("sign
 * this", "encrypt this for that person") and gets the result. On the phone
 * that is Swift (ios/OfflineApp/Vault.swift), where the keys lie in files
 * locked with a key from the Secure Enclave. This file does the same thing in
 * JavaScript: it is what the Swift side is tested against, byte for byte, and
 * what runs where there is no phone (tests).
 *
 * call(op, args) takes and returns plain JSON values. Binary is base64.
 * Errors are thrown with a `code` where the caller needs to tell them apart.
 */
import { p256 } from '@noble/curves/p256';
import { x25519, ed25519 } from '@noble/curves/ed25519';
import { gcm } from '@noble/ciphers/aes';
import { sha256 } from '@noble/hashes/sha256';
import { hmac } from '@noble/hashes/hmac';
import { randomBytes as nobleRandomBytes } from '@noble/hashes/utils';
import { ml_kem768 } from './mlkem';
import { b64, unb64 } from '../utils/helpers';
import { wireOps } from './cryptoWire';
import { groupOps } from './cryptoGroup';

// ============ BYTES ============

const utf8 = (s) => new TextEncoder().encode(s);
const text = (b) => new TextDecoder().decode(b);
const bytes = (s) => new Uint8Array(unb64(s));

export function randomBytes(n) {
  const arr = new Uint8Array(n);
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
    // At most 65,536 bytes per call.
    for (let off = 0; off < n; off += 65536) globalThis.crypto.getRandomValues(arr.subarray(off, Math.min(n, off + 65536)));
    return arr;
  }
  return nobleRandomBytes(n);
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

function fail(message, code) {
  const e = new Error(message);
  if (code) e.code = code;
  return e;
}

const nowS = () => Math.floor(Date.now() / 1000);

// ============ P-256 KEYS ============

const SPKI_HEAD = new Uint8Array([
  0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01,
  0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
]);

function rawPub(b) {
  if (b.length === 65 && b[0] === 4) return b;
  if (b.length === 91) return b.slice(26);
  throw fail('unexpected key length: ' + b.length);
}
const pubOf = (s) => rawPub(bytes(s));
const spkiOf = (raw) => b64(concat(SPKI_HEAD, raw));

/** The 32 secret bytes, also out of the PKCS8 form of the oldest builds. */
function scalarOf(b) {
  if (b.length === 32) return b;
  for (let i = 4; i < b.length - 33; i++) if (b[i] === 4 && b[i + 1] === 0x20) return b.slice(i + 2, i + 34);
  throw fail('cannot read the private key');
}

const dh = (priv, pubRaw) => p256.getSharedSecret(priv, pubRaw, false).slice(1, 33);
function freshPair() {
  const priv = p256.utils.randomPrivateKey();
  return { priv, pub: p256.getPublicKey(priv, false) };
}

// ============ AES-GCM, HMAC, HKDF ============

function lock(key, plain, aad) {
  const iv = randomBytes(12);
  return concat(iv, gcm(key, iv, aad).encrypt(plain));
}
const unlock = (key, packed, aad) => gcm(key, packed.slice(0, 12), aad).decrypt(packed.slice(12));

const mac = (key, data) => hmac(sha256, key, data);
function hkdf(ikm, salt, info, len = 32) {
  const prk = mac(salt, ikm);
  const inf = typeof info === 'string' ? utf8(info) : info;
  let prev = new Uint8Array(0);
  const out = [];
  for (let i = 1; i <= Math.ceil(len / 32); i++) { prev = mac(prk, concat(prev, inf, new Uint8Array([i]))); out.push(prev); }
  return concat(...out).slice(0, len);
}

// ============ PADDING ============

const BUCKETS = [1024, 4096, 16384, 65536, 262144, 1048576];

function pad(plain) {
  const n = plain.length;
  const size = BUCKETS.find((b) => 4 + n <= b) || 4 + n;
  return concat(new Uint8Array([n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255]), plain, randomBytes(size - 4 - n));
}
function unpad(b) {
  if (b.length < 4) throw fail('padded bytes too short');
  const n = b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24);
  if (n < 0 || n > b.length - 4) throw fail('invalid pad length');
  return b.slice(4, 4 + n);
}

// ============ WHERE THE SECRETS LIE ============
// The app sets its own store here (tests: memory). Swift has its own.

let store = new Map();
let disk = null; // { get(name), set(name, value|null) }
export function useStore(d) { disk = d; store = new Map(); }

function get(name) {
  if (!disk) return store.has(name) ? JSON.parse(store.get(name)) : undefined;
  return disk.get(name);
}
function set(name, value) {
  if (!disk) { if (value === null) store.delete(name); else store.set(name, JSON.stringify(value)); return; }
  disk.set(name, value);
}

// ============ IDENTITY ============

let pending = null; // made or read from a sign-in code, not yet ours

function identity() {
  const k = get('id');
  if (!k) throw fail('no identity', 'NO_IDENTITY');
  return { pub: k.pub, priv: bytes(k.priv) };
}

const sign = (priv, msg) => b64(p256.sign(sha256(utf8(msg)), priv).toCompactRawBytes());

const SIGNIN_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const SIGNIN_SALT = utf8('offline-signin-v4');
const cleanPassword = (p) => String(p || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const signInKey = (password, salt) => hkdf(utf8(cleanPassword(password)), concat(SIGNIN_SALT, salt), 'signin-key');

function codePart(v, what) {
  try { return bytes(v); } catch (e) { throw fail('Damaged code (' + what + ')'); }
}

function readSignInCode(raw, password) {
  const code = String(raw || '').replace(/\s+/g, '');
  const m = /^OFFLINE([1234]):(.*)$/.exec(code);
  if (!m) throw fail('This is not an Offline sign-in code');
  const v = m[1];
  const parts = m[2].split(':');
  let pub = '', priv = '', id = '';
  if (v === '4') {
    if (parts.length !== 2) throw fail('The code is incomplete');
    if (!cleanPassword(password)) throw fail('Enter the password shown next to the code');
    try {
      const o = JSON.parse(text(unlock(signInKey(password, bytes(parts[0])), bytes(parts[1]), utf8('OFFLINE4'))));
      pub = o.pub || ''; priv = o.priv || ''; id = o.id || '';
    } catch (e) { throw fail('Wrong password, or the code is damaged'); }
  } else {
    if (parts.length < 2) throw fail('The code is incomplete');
    [pub, priv] = parts;
    id = (v === '1' ? parts[2] : v === '2' ? parts[4] : parts[6]) || '';
  }
  if (!pub || !priv) throw fail('The code is incomplete');
  let scalar, point;
  try { scalar = scalarOf(codePart(priv, 'identity key')); point = rawPub(codePart(pub, 'identity key')); } catch (e) { throw fail('Damaged code (identity key)'); }
  if (b64(p256.getPublicKey(scalar, false)) !== b64(point)) throw fail('Damaged code: keys do not match');
  if (id && !/^[A-Za-z0-9_-]{6,80}$/.test(id)) throw fail('Damaged code (id)');
  return { pub: spkiOf(point), priv: b64(scalar), id };
}

// ============ PREKEYS ============

const ROTATE_S = 7 * 86400;
const KEEP_S = 35 * 86400;
const NO_ID_FROM = 2 ** 40; // see VaultCore.swift
const newest = (arr) => arr.reduce((a, b) => (!a || b.ts > a.ts ? b : a), null);
const prekeys = () => get('prekeys') || { spk: [], kem: [], opk: {}, next: 1 };

function ensurePrekeys(t) {
  const s = prekeys();
  let changed = false;
  if (s.next < NO_ID_FROM) s.next += NO_ID_FROM;
  const ns = newest(s.spk);
  if (!ns || t - ns.ts > ROTATE_S || ns.id < NO_ID_FROM) {
    const sk = x25519.utils.randomPrivateKey();
    s.spk.push({ id: s.next++, pub: b64(x25519.getPublicKey(sk)), priv: b64(sk), ts: t });
    changed = true;
  }
  const nk = newest(s.kem);
  if (!nk || t - nk.ts > ROTATE_S) {
    const kp = ml_kem768.keygen();
    s.kem.push({ id: s.next++, pub: b64(kp.publicKey), priv: b64(kp.secretKey), ts: t });
    changed = true;
  }
  // Forget old private halves: messages to them can no longer be opened,
  // which is the point (forward secrecy for first messages).
  const keep = (arr) => { const n = newest(arr); return arr.filter((e) => e === n || t - e.ts <= KEEP_S); };
  // After a long time away the previous ML-KEM key stays one more turn: what
  // is still in the server queue was sealed to it.
  const last = newest(s.kem);
  const before = newest(s.kem.filter((e) => e !== last));
  const kem = keep(s.kem);
  s.kem = before && !kem.includes(before) ? [before, ...kem] : kem;
  s.spk = keep(s.spk);
  set('prekeys', s);
  return changed;
}

function oneTimePrekeys(n) {
  const s = prekeys();
  const out = [];
  for (let i = 0; i < n; i++) {
    const sk = x25519.utils.randomPrivateKey();
    const id = s.next++;
    s.opk[id] = b64(sk);
    out.push({ id, key: b64(x25519.getPublicKey(sk)) });
  }
  // Never more than 300 unused ones.
  const ids = Object.keys(s.opk).map(Number).sort((a, b) => a - b);
  for (const id of ids.slice(0, Math.max(0, ids.length - 300))) delete s.opk[id];
  set('prekeys', s);
  return out;
}

const kemTag = (kemPub) => b64(sha256(bytes(kemPub)).slice(0, 9));

// ============ PQXDH ============

const PQXDH_SALT = utf8('offline-pqxdh-v2');
const PQXDH_EARLY_SALT = utf8('offline-pqxdh-v2-early');
const NONE = new Uint8Array(0);

function handshake(root, bundle, opk, salt) {
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(bytes(bundle.kem));
  const sk = x25519.utils.randomPrivateKey();
  const x1 = x25519.getSharedSecret(sk, bytes(bundle.spk));
  const x2 = opk ? x25519.getSharedSecret(sk, bytes(opk.key)) : NONE;
  const opkId = opk ? String(opk.id) : '-';
  const next = hkdf(concat(root, sharedSecret, x1, x2), salt, 'pqxdh2|' + bundle.spk_id + '|' + bundle.kem_id + '|' + opkId);
  return { root: next, field: ['P2', bundle.spk_id, bundle.kem_id, opkId, b64(cipherText), b64(x25519.getPublicKey(sk))].join(',') };
}

function answerHandshake(root, field, salt) {
  const p = String(field).split(',');
  if (p.length !== 6 || p[0] !== 'P2') throw fail('bad handshake');
  const [, spkId, kemId, opkId, ct, eph] = p;
  const s = prekeys();
  const spk = s.spk.find((e) => String(e.id) === spkId);
  const kem = s.kem.find((e) => String(e.id) === kemId);
  if (!spk || !kem) throw fail('prekey expired');
  const opk = opkId === '-' ? null : s.opk[opkId];
  if (opkId !== '-' && !opk) throw fail('one-time prekey already used');
  const ss = ml_kem768.decapsulate(bytes(ct), bytes(kem.priv));
  const x1 = x25519.getSharedSecret(bytes(spk.priv), bytes(eph));
  const x2 = opk ? x25519.getSharedSecret(bytes(opk), bytes(eph)) : NONE;
  return { root: hkdf(concat(root, ss, x1, x2), salt, 'pqxdh2|' + spkId + '|' + kemId + '|' + opkId), opk: opkId === '-' ? null : opkId };
}

// ============ ENVELOPES (SEALED2) ============

const S_K0 = utf8('offline-sealed3-k0');
const S_K1 = utf8('offline-sealed3-k1');
const S_K2 = utf8('offline-sealed3-k2');
const DK_RE = /^[A-Za-z0-9+/=]{16,64}$/;
const TAG_RE = /^[A-Za-z0-9+/]{12}$/;
// "gate.name.line.number.theirs", see gates.js
const WAY_RE = /^\d{1,3}\.[A-Za-z0-9+/]{22}==\.[a-z0-9]{8}\.\d{1,9}\.(?:[a-z0-9]{8}|-[a-z0-9]{7})?$/;
const LOG_RE = /^\d{10}\.[A-Za-z0-9+/]{43}=\.\d{10}\.[A-Za-z0-9+/]{86}==$/;

const capsules = new Map(); // ct -> { tag, ss }, made by us, for the packets of one call
const opened = new Map(); // ct -> { tag, ss, at }, made for us
const OPENED_MS = 10 * 60 * 1000;
const tagOf = new Map(); // our ML-KEM public key -> tag

function makeCapsule(kem) {
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(bytes(kem));
  const c = { tag: kemTag(kem), ct: b64(cipherText) };
  capsules.set(c.ct, { tag: c.tag, ss: sharedSecret });
  if (capsules.size > 400) capsules.delete(capsules.keys().next().value);
  return c;
}

function openCapsule(tag, ct) {
  for (const [k, v] of opened) {
    if (opened.size <= 60 && Math.abs(Date.now() - v.at) < OPENED_MS) break;
    opened.delete(k);
  }
  const have = opened.get(ct);
  if (have && have.tag === tag) return have.ss;
  const mine = prekeys().kem.find((e) => {
    if (!tagOf.has(e.pub)) { if (tagOf.size > 20) tagOf.clear(); tagOf.set(e.pub, kemTag(e.pub)); }
    return tagOf.get(e.pub) === tag;
  });
  if (!mine) throw fail('sealed to a key we no longer have', 'OLD_KEY');
  const ss = ml_kem768.decapsulate(bytes(ct), bytes(mine.priv));
  opened.set(ct, { tag, ss, at: Date.now() });
  return ss;
}

// ============ MARKS ============
/*
 * What goes on the relay's board (board.js) has no address on it: everyone
 * gets all of it, and only the person it is for knows it again. A mark is the
 * first 8 bytes of HMAC-SHA256 over what it says. The key is one that nobody
 * else has: made from our identity and their id, and given to them inside our
 * envelopes. It says nothing about the identity key and signs nothing.
 */
const MK_RE = /^[A-Za-z0-9+/]{43}=$/;
const S_MARK = utf8('offline-marks-v1');
const markKey = (id) => hkdf(identity().priv, S_MARK, 'marks for|' + id);
const marks = (key, texts) => texts.map((t) => b64(mac(key, utf8(t)).slice(0, 8)));

// ============ HELLO ============
/*
 * The first word to somebody who does not know us stands on the board too, but
 * they have no key of ours that would make a mark. A hello is a new X25519 key
 * and a tag. With their signed prekey it gives a secret: whoever has the private
 * half gets the same, tries the tag, and knows that it is for them. Everyone else,
 * the relay too, sees 40 bytes that could be for anybody. The secret says where
 * the message lies and hides the envelope (pairLine.js). It does not protect
 * what is written: that is the envelope's own work, with ML-KEM.
 */
const S_HELLO = utf8('offline-hello-v1');
function helloKeys(z, e, spk) {
  const out = hkdf(z, S_HELLO, e + '|' + spk, 40);
  return { s: out.slice(0, 32), tag: out.slice(32) };
}

// Every short message is as long as the longest of them, and fits in one packet
// (pairLine.js). Longer ones go up in steps. Without this the length says how
// many digits a counter has.
const SHORT = 3648, STEP = 512;
const filler = (n) => '0'.repeat(n <= SHORT ? SHORT - n : (STEP - (n % STEP)) % STEP);

function sealEnvelope({ from, to, toId, ct, once, payload, ts, dk, tag, log, way, fill }) {
  const cap = capsules.get(ct);
  if (!cap) throw fail('no post-quantum key for recipient');
  if (once) capsules.delete(ct);
  const me = identity();
  const e = freshPair();
  const E = spkiOf(e.pub);
  const R = pubOf(to);
  const dh1 = dh(e.priv, R);
  const dh2 = dh(me.priv, R);
  const k0 = hkdf(dh1, S_K0, 'k0|' + E + '|' + to);
  const h0 = E + '|' + b64(lock(k0, utf8(cap.tag), utf8('SEALED2|' + E))) + '|' + ct;
  const k1 = hkdf(concat(dh1, cap.ss), S_K1, 'k1|' + E + '|' + to);
  const h1 = h0 + '|' + b64(lock(k1, utf8(from + '\n' + me.pub), utf8('SEALED2|' + h0)));
  const k2 = hkdf(concat(dh1, dh2, cap.ss), S_K2, 'k2|' + E + '|' + me.pub + '|' + to);
  // "time;delivery key;key tag;newest head of the key log;key for our marks;1 if we have theirs;where we are reached;filler"
  const head = [Math.floor(ts), DK_RE.test(dk || '') ? dk : '', TAG_RE.test(tag || '') ? tag : ''];
  if (LOG_RE.test(log || '') || toId) head.push(LOG_RE.test(log || '') ? log : '');
  if (toId) head.push(b64(markKey(toId)), (get('marks') || {})[toId] ? '1' : '', WAY_RE.test(way || '') ? way : '');
  const body = utf8(payload);
  if (toId && fill) head.push(filler(head.join(';').length + 2 + body.length));
  const c2 = lock(k2, concat(utf8(head.join(';') + '\n'), body), utf8('SEALED2|' + h1));
  return ['SEALED2', ...h1.split('|'), b64(c2)].join('\n');
}

const halfOpen = new Map(); // number -> what the second step needs
const marksAt = new Map();  // id -> when the envelope was sent that their key for marks came from
let halfNo = 0;

/** Who does it say it is from? The app decides if it trusts that key for that id. */
function openEnvelope(envelope) {
  const p = String(envelope).split('\n');
  if (p[0] !== 'SEALED2' || p.length !== 6) throw fail('not a SEALED2 envelope');
  const [, E, c0, ct, c1, c2] = p;
  const me = identity();
  const dh1 = dh(me.priv, pubOf(E));
  const tag = text(unlock(hkdf(dh1, S_K0, 'k0|' + E + '|' + me.pub), bytes(c0), utf8('SEALED2|' + E)));
  const ss = openCapsule(tag, ct);
  const h0 = E + '|' + c0 + '|' + ct;
  const head = text(unlock(hkdf(concat(dh1, ss), S_K1, 'k1|' + E + '|' + me.pub), bytes(c1), utf8('SEALED2|' + h0)));
  const nl = head.indexOf('\n');
  if (nl < 1) throw fail('bad sealed header');
  const o = { E, dh1, ss, h: h0 + '|' + c1, c2, id: head.slice(0, nl), pub: head.slice(nl + 1) };
  halfNo += 1;
  halfOpen.set(halfNo, o);
  if (halfOpen.size > 200) halfOpen.delete(halfOpen.keys().next().value);
  return { no: halfNo, id: o.id, pub: o.pub };
}

function finishEnvelope(no) {
  const o = halfOpen.get(no);
  halfOpen.delete(no);
  if (!o) throw fail('nothing to finish');
  const me = identity();
  const dh2 = dh(me.priv, pubOf(o.pub));
  const body = text(unlock(hkdf(concat(o.dh1, dh2, o.ss), S_K2, 'k2|' + o.E + '|' + o.pub + '|' + me.pub), bytes(o.c2), utf8('SEALED2|' + o.h)));
  const nl = body.indexOf('\n');
  if (nl < 1) throw fail('bad sealed body');
  const [t, dk, tag, log, mk, have, way] = body.slice(0, nl).split(';');
  const ts = parseInt(t, 10);
  if (!(ts > 0)) throw fail('bad sealed time');
  if (MK_RE.test(mk || '')) {
    const all = get('marks') || {};
    // One from their old phone can come after the first one from their new phone.
    if (all[o.id] === undefined || ts >= (marksAt.get(o.id) || 0)) { marksAt.set(o.id, ts); if (all[o.id] !== mk) set('marks', { ...all, [o.id]: mk }); }
  }
  return {
    marks: MK_RE.test(mk || '') && have === '1', // they know ours
    id: o.id, pub: o.pub, ts, payload: body.slice(nl + 1), envId: o.E.slice(-32),
    dk: DK_RE.test(dk || '') ? dk : null, tag: TAG_RE.test(tag || '') ? tag : null, log: LOG_RE.test(log || '') ? log : null,
    way: WAY_RE.test(way || '') ? way : null,
  };
}

// ============ DOUBLE RATCHET (DR7) ============
/*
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
const VERSION = 7;
const DR = 'DR7';
const RATCHET_INFO = 'offline-double-ratchet-v1';
const EARLY_SALT = utf8('offline-early-chain-v1');
const MAX_SKIP = 1000;
const SKIP_KEEP_S = 30 * 86400;
const SKIP_MAX = 2000;
const KEM_PUB = 1184;
const KEM_CT = 1088;
// n, pn and the post-quantum field together are always this many characters,
// so a packet's size does not tell which kind of field it carries.
const VAR_LEN = 1623;
const STRAGGLER_S = 600;

const valid = (r) => !!(r && r.rootKeyB64 && r.version === VERSION);
const session = (id) => { const r = get('rt:' + id); return valid(r) ? r : null; };

function startRoot(me, peerPub) {
  return hkdf(dh(me.priv, pubOf(peerPub)), utf8('offline-ratchet-init-v1'), RATCHET_INFO);
}

function newSession(me, peerPub) {
  const root = b64(startRoot(me, peerPub));
  return {
    version: VERSION, initiator: me.pub < peerPub, root0B64: root, rootKeyB64: root,
    sendChainKeyB64: null, recvChainKeyB64: null,
    sendDhPubB64: me.pub, sendDhPrivB64: b64(me.priv), peerDhPubB64: null,
    sendCount: 0, recvCount: 0, prevSendCount: 0, skippedKeysB64: {},
    earlySendCkB64: null, earlySendN: 0, earlyRecvCkB64: null, earlyRecvN: 0,
    pqInit: null, // initiator: PQXDH field repeated until the peer answers
    toKem: null, // ... and the tag of the ML-KEM prekey it was made for
    earlyPq: null, // responder: PQXDH field of its early chain
    kemSeedB64: null, // responder: secret of the ML-KEM key in our current chain
    kemField: null, // what our current chain carries: 'K,<key>' or 'C,<ciphertext>'
    answered: false, pqBootstrapped: false, peerPubB64: peerPub,
    hsMain: null, // which handshake of theirs this session began with
    hsEarly: null, // ... and their early chain
    born: 0, // when they sent it (their clock)
    bornHere: 0, // ... and when it got here (ours)
    lastMain: 0, // their newest ordinary message (their clock)
    ctl: [],
  };
}

function sessionWith(id, pub, me) {
  const r = session(id);
  return r && (!r.peerPubB64 || r.peerPubB64 === pub) ? r : newSession(me, pub);
}
function keep(id, r) {
  r.seq = (r.seq || 0) + 1;
  set('rt:' + id, r);
  const ids = get('ids') || [];
  if (!ids.includes(id)) set('ids', [...ids, id]);
}
/**
 * The session before this one. What was written in it can still be on its way
 * when they (or we) start over, and the phone that wrote it may be gone, so
 * nobody could send it again. Kept as long as skipped keys are. Only the last.
 */
const before = (id) => { const o = get('ro:' + id); return o && valid(o.s) && nowS() - o.at <= SKIP_KEEP_S ? o : null; };
function setAside(id) {
  const r = session(id);
  if (!r) return;
  retireControlKeys(id);
  set('ro:' + id, { at: nowS(), s: r });
  set('rt:' + id, null);
}
function sweepBefore() {
  for (const id of get('ids') || []) {
    if (!get('ro:' + id) || before(id)) continue;
    set('ro:' + id, null);
    if (!session(id)) drop(id);
  }
}
function drop(id) {
  retireControlKeys(id);
  set('rt:' + id, null);
  set('ro:' + id, null);
  const ids = get('ids') || [];
  if (ids.includes(id)) set('ids', ids.filter((x) => x !== id));
}

const chain = (ck) => ({ mk: mac(ck, new Uint8Array([1])), next: mac(ck, new Uint8Array([2])) });

/** Root step; with an ML-KEM secret it is bound to its key and ciphertext. */
function rootStep(root, dhOut, kem) {
  const out = kem
    ? hkdf(concat(dhOut, kem.ss, sha256(concat(kem.ct, kem.ek))), root, RATCHET_INFO + '|kem', 64)
    : hkdf(dhOut, root, RATCHET_INFO, 64);
  return { root: out.slice(0, 32), ck: out.slice(32, 64) };
}

function kemField(field, tag, len) {
  if (!String(field).startsWith(tag + ',')) throw fail('post-quantum ratchet field missing');
  const b = bytes(String(field).slice(2));
  if (b.length !== len) throw fail('bad post-quantum ratchet field');
  return b;
}

const earlyChain = (root, senderPub) => hkdf(root, EARLY_SALT, 'early|' + senderPub);

function openSession(r, peerPub, bundle, opk) {
  if (!bundle) throw fail('The contact has no valid post-quantum keys yet (they need the latest version of Offline).', 'NO_BUNDLE');
  const hs = handshake(bytes(r.rootKeyB64), bundle, opk, PQXDH_SALT);
  r.pqInit = hs.field;
  r.toKem = kemTag(bundle.kem);
  r.pqBootstrapped = true;
  const kp = freshPair();
  r.sendDhPubB64 = spkiOf(kp.pub);
  r.sendDhPrivB64 = b64(kp.priv);
  r.peerDhPubB64 = peerPub;
  const s = rootStep(hs.root, dh(kp.priv, pubOf(peerPub)));
  r.rootKeyB64 = b64(s.root);
  r.sendChainKeyB64 = b64(s.ck);
  noteControlKey(r, s.root, false);
}

function encryptDR({ id, pub, bundle, opk, text: plain }) {
  const me = identity();
  const r = sessionWith(id, pub, me);
  let usedOpk = false;
  // We began a session they never answered, and now they have other prekeys:
  // a new phone can't open it. Begin again, and keep what they wrote.
  if (r.initiator && r.sendChainKeyB64 && !r.answered && bundle && r.toKem && r.toKem !== kemTag(bundle.kem)) {
    r.sendChainKeyB64 = null;
    r.rootKeyB64 = r.root0B64;
    r.sendCount = 0;
  }
  if (!r.sendChainKeyB64 && r.initiator) { openSession(r, pub, bundle, opk); usedOpk = true; }
  let mode = 'm', dhPub, n, pn, mk;
  if (r.sendChainKeyB64) {
    const c = chain(bytes(r.sendChainKeyB64));
    r.sendChainKeyB64 = b64(c.next);
    mk = c.mk; n = r.sendCount++; pn = r.prevSendCount; dhPub = r.sendDhPubB64;
  } else {
    // Responder writing before hearing anything: a one-way early chain from
    // its OWN fresh PQXDH handshake against the initiator's prekeys.
    mode = 'e';
    if (!r.earlySendCkB64) {
      if (!bundle) throw fail('The contact has no valid post-quantum keys yet (they need the latest version of Offline).', 'NO_BUNDLE');
      const hs = handshake(bytes(r.root0B64), bundle, opk, PQXDH_EARLY_SALT);
      usedOpk = true;
      r.earlyPq = hs.field;
      r.earlySendCkB64 = b64(earlyChain(hs.root, me.pub));
      noteControlKey(r, hs.root, false);
    }
    const c = chain(bytes(r.earlySendCkB64));
    r.earlySendCkB64 = b64(c.next);
    mk = c.mk; n = r.earlySendN++; pn = 0; dhPub = me.pub;
  }
  // Early chain and the initiator's first chain carry their PQXDH handshake,
  // every later chain its ML-KEM ratchet field.
  let pq = mode === 'e' ? r.earlyPq : (r.initiator && !r.answered) ? r.pqInit : r.kemField;
  if (!pq) throw fail('no post-quantum field'); // never send without it
  pq += '.'.repeat(Math.max(0, VAR_LEN - pq.length - String(n).length - String(pn).length));
  const ct = lock(mk, pad(utf8(plain)), utf8([DR, mode, dhPub, n, pn, pq].join('|')));
  keep(id, r);
  return { env: [DR, mode, dhPub, n, pn, pq, b64(ct)].join('\n'), usedOpk };
}

function dhStep(r, peerDh, field) {
  // Responder: the peer's new chain answers the ML-KEM key we offered. (Its
  // very first chain has the PQXDH handshake instead.)
  let recvKem = null, peerEk = null;
  if (r.initiator) {
    peerEk = kemField(field, 'K', KEM_PUB);
  } else if (r.kemSeedB64) {
    const ct = kemField(field, 'C', KEM_CT);
    const kp = ml_kem768.keygen(bytes(r.kemSeedB64));
    recvKem = { ct, ek: kp.publicKey, ss: ml_kem768.decapsulate(ct, kp.secretKey) };
  }
  r.prevSendCount = r.sendCount;
  r.sendCount = 0;
  r.recvCount = 0;
  r.peerDhPubB64 = peerDh;
  let s = rootStep(bytes(r.rootKeyB64), dh(bytes(r.sendDhPrivB64), pubOf(peerDh)), recvKem);
  r.recvChainKeyB64 = b64(s.ck);
  noteControlKey(r, s.root, true);
  const kp = freshPair();
  r.sendDhPubB64 = spkiOf(kp.pub);
  r.sendDhPrivB64 = b64(kp.priv);
  let sendKem = null;
  if (r.initiator) {
    const e = ml_kem768.encapsulate(peerEk);
    sendKem = { ct: e.cipherText, ek: peerEk, ss: e.sharedSecret };
    r.kemField = 'C,' + b64(e.cipherText);
  } else {
    const seed = randomBytes(64);
    r.kemSeedB64 = b64(seed); // replaces the old one: that secret is gone
    r.kemField = 'K,' + b64(ml_kem768.keygen(seed).publicKey);
  }
  s = rootStep(s.root, dh(kp.priv, pubOf(peerDh)), sendKem);
  r.rootKeyB64 = b64(s.root);
  r.sendChainKeyB64 = b64(s.ck);
  noteControlKey(r, s.root, false);
}

/** Drop skipped keys older than 30 days, and the oldest beyond 2000. */
function pruneSkipped(r) {
  const t = nowS();
  const kept = Object.entries(r.skippedKeysB64 || {})
    .map(([k, v]) => [k, v, parseInt(String(v).split('|')[1] || String(t), 10)])
    .filter(([, , ts]) => t - ts <= SKIP_KEEP_S)
    .sort((a, b) => b[2] - a[2])
    .slice(0, SKIP_MAX);
  r.skippedKeysB64 = {};
  for (const [k, v] of kept) r.skippedKeysB64[k] = v;
}

function skipTo(r, until) {
  if (r.recvCount + MAX_SKIP < until) throw fail('too many skipped messages');
  if (!r.recvChainKeyB64) return;
  const t = nowS();
  while (r.recvCount < until) {
    const c = chain(bytes(r.recvChainKeyB64));
    r.skippedKeysB64[r.peerDhPubB64 + ':' + r.recvCount] = b64(c.mk) + '|' + t;
    r.recvChainKeyB64 = b64(c.next);
    r.recvCount++;
  }
}

// Only for a while: later than that, it is their clock that was set back.
const straggler = (r, sentAt) => !!(sentAt && r.born && sentAt < r.born
  && Math.abs(Date.now() / 1000 - (r.bornHere || 0)) < STRAGGLER_S);
const stale = () => fail('from before the current session', 'STALE');

/**
 * They started over (new phone, or a session that was lost): their message
 * brings a handshake we have not seen. Only the holder of their identity key
 * can make one, so it is accepted at once and replaces the old session, as in
 * Signal. One that is older than the session we have is a straggler: refused,
 * the sender's outbox sends that message again.
 */
function sessionFor(r, mode, hs, sentAt, me) {
  // An early message after ordinary ones: they no longer have the session.
  const lostIt = r.answered && r.lastMain && sentAt > r.lastMain;
  const begun = mode === 'e' ? !!(r.earlyRecvCkB64 || lostIt) : !!r.pqBootstrapped;
  if (!hs || !begun || hs === (mode === 'e' ? r.hsEarly : r.hsMain)) return r;
  if (straggler(r, sentAt)) throw stale();
  if (mode === 'e' && !r.answered) {
    // Our own new session may still be on its way to them: keep that part.
    const skippedKeysB64 = Object.fromEntries(Object.entries(r.skippedKeysB64).filter(([k]) => !k.startsWith('E:')));
    return { ...r, earlyRecvCkB64: null, earlyRecvN: 0, skippedKeysB64 };
  }
  return { ...newSession(me, r.peerPubB64), seq: r.seq };
}

function decryptDR(a) {
  const old = before(a.id);
  const pq = String(a.env).split('\n')[5] || '';
  const hs = pq.startsWith('P2,') ? b64(sha256(utf8(pq.replace(/\.+$/, '')))) : null;
  if (old && hs && (hs === old.s.hsMain || hs === old.s.hsEarly)) return openDR(a, old);
  try {
    return openDR(a);
  } catch (e) {
    if (old && !hs) { try { return openDR(a, old); } catch (e2) { /* not from that one either */ } }
    // Written before they started over: no reason to reset the new session.
    const r = session(a.id);
    if (r && straggler(r, a.sentAt)) throw stale();
    throw e;
  }
}

// Works on a copy of the session. Only a message that decrypts and
// authenticates changes the stored one, so a damaged or forged packet can
// never move the ratchet, burn a key or reset the session.
function openDR({ id, pub, env, sentAt = 0 }, old = null) {
  const parts = String(env).split('\n');
  if (parts[0] !== DR || parts.length !== 7) throw fail('not a ' + DR + ' envelope');
  const [, mode, peerDh, nStr, pnStr, padded, ctB64] = parts;
  const pq = padded.replace(/\.+$/, '');
  const n = parseInt(nStr, 10), pn = parseInt(pnStr, 10);
  if (!(n >= 0) || !(pn >= 0)) throw fail('bad counters');
  const ct = bytes(ctB64);
  const ad = utf8([DR, mode, peerDh, n, pn, padded].join('|'));
  const me = identity();
  const hs = pq.startsWith('P2,') ? b64(sha256(utf8(pq))) : null;
  if (old && old.s.peerPubB64 !== pub) throw fail('from another key');
  const was = JSON.parse(JSON.stringify(old ? old.s : sessionWith(id, pub, me)));
  const w = old ? was : sessionFor(was, mode, hs, sentAt, me);
  let usedOpk = null;
  const open = (mk) => text(unpad(unlock(mk, ct, ad)));
  const done = (out) => {
    pruneSkipped(w);
    if (old) { set('ro:' + id, { at: old.at, s: w }); return { text: out }; }
    if (w !== was) {
      setAside(id);
      // The main part goes on in the new one: only their early chain is old.
      if (w.sendDhPrivB64 === was.sendDhPrivB64 && was.initiator && mode === 'e') set('ro:' + id, { at: nowS(), s: { ...was, rootKeyB64: was.root0B64, sendChainKeyB64: null, recvChainKeyB64: null, sendDhPrivB64: '', ctl: [] } });
    }
    keep(id, w);
    if (usedOpk) {
      const s = prekeys();
      if (s.opk[usedOpk]) { delete s.opk[usedOpk]; set('prekeys', s); }
    }
    return { text: out };
  };
  const skipped = (key) => (w.skippedKeysB64[key] ? bytes(String(w.skippedKeysB64[key]).split('|')[0]) : null);

  if (mode === 'e') {
    // Early message from a responder: separate chain, main ratchet untouched.
    if (!w.initiator) throw fail('early message from initiator');
    const late = skipped('E:' + n);
    if (late) {
      const out = open(late);
      delete w.skippedKeysB64['E:' + n];
      return done(out);
    }
    if (n < w.earlyRecvN) throw fail('early key already used');
    if (n - w.earlyRecvN > MAX_SKIP) throw fail('too many skipped messages');
    let ck;
    if (w.earlyRecvCkB64) {
      ck = bytes(w.earlyRecvCkB64);
    } else {
      const hx = answerHandshake(bytes(w.root0B64), pq, PQXDH_EARLY_SALT);
      usedOpk = hx.opk;
      ck = earlyChain(hx.root, pub);
      noteControlKey(w, hx.root, true);
      w.hsEarly = hs;
      w.born = sentAt;
      w.bornHere = Date.now() / 1000;
    }
    const t = nowS();
    const now = {};
    let mk = null;
    for (let i = w.earlyRecvN; i <= n; i++) {
      const c = chain(ck);
      ck = c.next;
      if (i === n) mk = c.mk;
      else now['E:' + i] = b64(c.mk) + '|' + t;
    }
    const out = open(mk);
    Object.assign(w.skippedKeysB64, now);
    w.earlyRecvN = n + 1;
    w.earlyRecvCkB64 = b64(ck);
    return done(out);
  }
  if (mode !== 'm') throw fail('unknown mode');

  // Responder: finish the PQXDH handshake before the first ratchet step.
  if (!w.initiator && !w.peerDhPubB64 && !w.pqBootstrapped) {
    const hx = answerHandshake(bytes(w.rootKeyB64), pq, PQXDH_SALT);
    w.rootKeyB64 = b64(hx.root);
    w.pqBootstrapped = true;
    w.hsMain = hs;
    w.born = sentAt;
    w.bornHere = Date.now() / 1000;
    usedOpk = hx.opk;
  }
  const late = skipped(peerDh + ':' + n);
  if (late) {
    let out = null;
    try { out = open(late); } catch (e) { /* not that key: carry on with the chain */ }
    if (out !== null) { delete w.skippedKeysB64[peerDh + ':' + n]; return done(out); }
  }
  if (w.peerDhPubB64 !== peerDh) {
    if (w.peerDhPubB64) skipTo(w, pn);
    dhStep(w, peerDh, pq);
    if (w.initiator) { w.answered = true; w.pqInit = null; }
  }
  skipTo(w, n);
  const c = chain(bytes(w.recvChainKeyB64));
  const out = open(c.mk);
  w.recvChainKeyB64 = b64(c.next);
  w.recvCount++;
  w.lastMain = Math.max(w.lastMain || 0, sentAt);
  return done(out);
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
const CT = 'CT1';
const CTL_SALT = utf8('offline-ctl-v1');
const CTL_PQXDH_SALT = utf8('offline-ctl-pqxdh-v1');
const CTL_KEYS = 6; // three turns: packets already on their way still open
const CTL_FIELD = 1710; // makes a packet exactly as long as a short DR7 message
const CTL_REPLY_MS = 2 * 60 * 1000; // how long a one-shot key of theirs is used to answer
const CTL_ONCE_MS = 60 * 60 * 1000; // how long one of ours is used

function controlKey(root, info) {
  const k = hkdf(root, CTL_SALT, info);
  return { id: b64(sha256(concat(utf8('offline-ctl-id|'), k))).slice(0, 16), k: b64(k) };
}

/** A turn of the ratchet: `heard` = the peer made this root, so it surely has it. */
function noteControlKey(r, root, heard) {
  r.ctl = [{ ...controlKey(root, 'ratchet'), heard }, ...(r.ctl || [])].slice(0, CTL_KEYS);
}

function ratchetKeys(id, pub) {
  const r = session(id);
  return r && r.peerPubB64 === pub && Array.isArray(r.ctl) ? r.ctl : [];
}

// One-shot keys, in memory only. { id, k, pub, made, last, dead?, field?, kem? }
const ctlOut = new Map(); // peer -> keys we made, newest first
const ctlIn = new Map(); // peer -> keys they made, most recently used first

function keepKey(map, peer, key) {
  const list = [key, ...(map.get(peer) || []).filter((x) => x.id !== key.id)].slice(0, 4);
  map.delete(peer);
  map.set(peer, list);
  if (map.size > 300) map.delete(map.keys().next().value);
}

function retireControlKeys(peer) {
  for (const map of [ctlOut, ctlIn]) for (const x of map.get(peer) || []) x.dead = true;
}

function forgetMemory() {
  ctlOut.clear(); ctlIn.clear(); opened.clear(); capsules.clear(); tagOf.clear(); halfOpen.clear(); marksAt.clear();
  pending = null;
}

/** The key for the next packet, or null: then their bundle is needed. */
function controlKeyTo(id, pub, { call, ring, live, bundle, noBundle }) {
  const fromRatchet = () => { const l = ratchetKeys(id, pub); return l.find((x) => x.heard) || l[0] || null; };
  if (!call) { const r = fromRatchet(); if (r) return r; }
  const t = Date.now();
  if (!bundle && !noBundle) {
    if (ring) {
      // A new call: whatever was used before may be gone (their app was closed,
      // or they have a new phone). Also for the packets right behind this one.
      for (const map of [ctlOut, ctlIn]) for (const x of map.get(id) || []) x.last = 0;
      return null;
    }
    const theirs = (ctlIn.get(id) || []).find((x) => !x.dead && x.pub === pub && (live || t - x.last < CTL_REPLY_MS));
    const ours = call ? (ctlOut.get(id) || []).find((x) => !x.dead && x.pub === pub && (live || t - x.last < CTL_ONCE_MS)) : null;
    if (theirs && (!ours || theirs.last >= ours.last)) return theirs;
    return ours || null;
  }
  if (bundle) {
    const have = (ctlOut.get(id) || []).find((x) => !x.dead && x.pub === pub && x.kem === bundle.kem && t - x.made < CTL_ONCE_MS);
    if (have) { have.last = t; return have; }
    const me = identity();
    const hs = handshake(startRoot(me, pub), bundle, null, CTL_PQXDH_SALT);
    const key = { ...controlKey(hs.root, 'once|' + me.pub + '|' + pub), field: hs.field, kem: bundle.kem, pub, made: t, last: t };
    keepKey(ctlOut, id, key);
    return key;
  }
  const r = fromRatchet();
  if (r) return r;
  throw fail('no post-quantum key for this person yet', 'NO_BUNDLE');
}

function encryptCT(a) {
  const key = controlKeyTo(a.id, a.pub, a);
  if (!key) return { need: 'bundle' };
  const me = identity();
  // Theirs is answered with its id alone: the handshake was theirs.
  const field = key.field || '-';
  const salt = randomBytes(16);
  const head = [CT, key.id, b64(salt), a.call ? field : field + '.'.repeat(Math.max(0, CTL_FIELD - field.length))].join('\n');
  const mk = hkdf(bytes(key.k), salt, 'packet|' + me.pub);
  const plain = utf8(a.text);
  const n = plain.length;
  // Everything but call set-up is filled up to exactly the size of a short
  // message. Call packets are marked as calls anyway, and must be quick.
  const body = a.call ? concat(new Uint8Array([n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255]), plain) : pad(plain);
  return { env: head + '\n' + b64(lock(mk, body, utf8(head))) };
}

/** Open a control packet from someone the envelope has already proven. */
function decryptCT({ id, pub, env }) {
  const p = String(env).split('\n');
  if (p[0] !== CT || p.length !== 5) throw fail('not a control packet');
  const [, keyId, salt, padded, ct] = p;
  const field = padded.replace(/\.+$/, '');
  const mine = (x) => x.id === keyId && (!x.pub || x.pub === pub);
  const me = identity();
  let key = ratchetKeys(id, pub).find(mine) || (ctlOut.get(id) || []).find(mine);
  let theirs = key ? null : (ctlIn.get(id) || []).find(mine);
  if (!key && !theirs) {
    if (field === '-') throw fail('unknown control key');
    const hs = answerHandshake(startRoot(me, pub), field, CTL_PQXDH_SALT);
    theirs = { ...controlKey(hs.root, 'once|' + pub + '|' + me.pub), pub, made: Date.now() };
    if (theirs.id !== keyId) throw fail('bad control handshake');
  }
  key = key || theirs;
  const mk = hkdf(bytes(key.k), bytes(salt), 'packet|' + pub);
  const out = unpad(unlock(mk, bytes(ct), utf8(p.slice(0, 4).join('\n'))));
  // Only a packet that opened may bring in a key or keep one in use.
  if (theirs) { theirs.last = Date.now(); keepKey(ctlIn, id, theirs); }
  return { text: text(out) };
}

// ============ WHAT THE APP CAN ASK FOR ============

const publicSession = (r) => (r ? {
  pub: r.peerPubB64, initiator: r.initiator, pq: !!r.pqBootstrapped,
  // Something can be sent without their prekeys.
  open: !!(r.initiator ? r.sendChainKeyB64 : (r.earlySendCkB64 || r.peerDhPubB64)),
  // The tag of the prekey our unanswered beginning was made for.
  to: r.initiator && !r.answered && r.sendChainKeyB64 ? r.toKem || null : null,
} : null);

export const ops = {
  // identity
  'id.make': () => { const k = freshPair(); pending = { pub: spkiOf(k.pub), priv: b64(k.priv) }; return { pub: pending.pub }; },
  'id.read': ({ code, password }) => { const c = readSignInCode(code, password); pending = { pub: c.pub, priv: c.priv }; return { pub: c.pub, id: c.id }; },
  'id.take': ({ pub, fresh }) => { // the one just made or read becomes ours. fresh: everything of the old one goes
    const k = pending;
    if (!k || k.pub !== pub) throw fail('no such identity');
    if (fresh) ops.wipe();
    set('id', k);
    pending = null;
    return { pub };
  },
  'id.put': ({ pub, priv }) => { // from a build that kept it in the app's own storage
    const scalar = scalarOf(bytes(priv));
    if (spkiOf(p256.getPublicKey(scalar, false)) !== spkiOf(pubOf(pub))) throw fail('keys do not match');
    set('id', { pub: spkiOf(pubOf(pub)), priv: b64(scalar) });
    return { pub };
  },
  'id.get': () => { const k = get('id'); return { pub: k ? k.pub : null }; },
  'id.sign': ({ msg }) => ({ sig: sign(identity().priv, msg) }),
  'id.code': ({ id }) => {
    const me = identity();
    const password = Array.from(randomBytes(16), (x) => SIGNIN_LETTERS[x & 31]).join('').match(/.{4}/g).join('-');
    const salt = randomBytes(16);
    const body = utf8(JSON.stringify({ pub: me.pub, priv: b64(me.priv), id: id || '' }));
    return { code: 'OFFLINE4:' + b64(salt) + ':' + b64(lock(signInKey(password, salt), body, utf8('OFFLINE4'))), password };
  },
  // prekeys
  'pk.ensure': () => { sweepBefore(); return { changed: ensurePrekeys(nowS()) }; },
  'pk.bundle': () => {
    const s = prekeys(), sp = newest(s.spk), km = newest(s.kem);
    return { bundle: sp && km ? { spk_id: sp.id, spk: sp.pub, kem_id: km.id, kem: km.pub } : null };
  },
  'pk.once': ({ n }) => ({ keys: oneTimePrekeys(n) }),
  'pk.dropOnce': () => { const s = prekeys(); s.opk = {}; set('prekeys', s); return {}; },
  'pk.clear': () => { set('prekeys', null); return {}; },
  'pk.put': ({ prekeys: s }) => { set('prekeys', s); return {}; },
  // envelopes
  'env.capsule': ({ kem }) => makeCapsule(kem),
  'env.seal': (a) => ({ env: sealEnvelope(a) }),
  'env.open': ({ env }) => openEnvelope(env),
  'env.finish': ({ no }) => finishEnvelope(no),
  // sessions
  'dr.encrypt': encryptDR,
  'dr.decrypt': decryptDR,
  'dr.info': ({ id }) => ({ session: publicSession(session(id)) }),
  'dr.ids': () => ({ ids: get('ids') || [] }),
  'dr.drop': ({ id, keep: some }) => { if (some) setAside(id); else drop(id); return {}; },
  // the board
  'mark.make': ({ id, texts }) => ({ marks: marks(markKey(id), texts) }),
  'mark.know': ({ id, texts }) => { const k = (get('marks') || {})[id]; return { marks: k ? marks(bytes(k), texts) : [] }; },
  'mark.drop': ({ id }) => { const all = get('marks') || {}; if (all[id]) { delete all[id]; set('marks', all); } return {}; },
  'hello.make': ({ spk }) => {
    const sk = x25519.utils.randomPrivateKey(), e = x25519.getPublicKey(sk);
    const { s, tag } = helloKeys(x25519.getSharedSecret(sk, bytes(spk)), b64(e), spk);
    return { hello: b64(concat(e, tag)), s: b64(s) };
  },
  'hello.find': ({ list }) => {
    const { spk } = prekeys(), found = [];
    list.forEach((h, i) => {
      const b = bytes(h);
      if (b.length !== 40) return;
      const e = b.slice(0, 32), tag = b.slice(32);
      for (const k of spk) {
        let x;
        try { x = helloKeys(x25519.getSharedSecret(bytes(k.priv), e), b64(e), k.pub); } catch (err) { return; }
        if (x.tag.every((v, n) => v === tag[n])) { found.push({ i, s: b64(x.s) }); return; }
      }
    });
    return { found };
  },
  // the group's chains
  ...groupOps({
    get, set, mac, hkdf, lock, unlock, sha256, randomBytes, toThem: markKey, now: nowS,
    fromThem: (id) => { const k = (get('marks') || {})[id]; return k ? bytes(k) : null; },
  }),
  'dr.put': ({ id, session: r }) => { if (valid(r)) keep(id, r); return {}; },
  // control packets
  'ct.encrypt': encryptCT,
  'ct.decrypt': decryptCT,
  // a photo or voice message inside a message, or a piece of a video: each has
  // its own key, which travels inside the encrypted message
  'box.key': () => ({ key: b64(randomBytes(32)) }),
  'box.seal': ({ key, data, text: t, aad, pad: fill }) => {
    const plain = t === undefined ? bytes(data) : utf8(t);
    return { data: b64(lock(bytes(key), fill ? pad(plain) : plain, utf8(aad))) };
  },
  'box.open': ({ key, data, aad, pad: fill, asText }) => {
    const plain = unlock(bytes(key), bytes(data), utf8(aad));
    const out = fill ? unpad(plain) : plain;
    return asText ? { text: text(out) } : { data: b64(out) };
  },
  // by way of the middle server
  ...wireOps(randomBytes),
  // everything
  'forget': () => { forgetMemory(); return {}; },
  'wipe': () => {
    for (const id of get('ids') || []) { set('rt:' + id, null); set('ro:' + id, null); }
    for (const id of get('gids') || []) set('grp:' + id, null);
    for (const n of ['ids', 'gids', 'id', 'prekeys', 'marks']) set(n, null);
    forgetMemory();
    return {};
  },
  // no secrets, only faster in Swift
  'ed.verify': ({ pub, msg, sig }) => {
    try { return { ok: ed25519.verify(bytes(sig), utf8(msg), bytes(pub)) }; } catch (e) { return { ok: false }; }
  },
  'p256.verify': ({ pub, msg, sig }) => {
    try { return { ok: p256.verify(bytes(sig), sha256(utf8(msg)), pubOf(pub)) }; } catch (e) { return { ok: false }; }
  },
};

export function call(op, args = {}) {
  const f = ops[op];
  if (!f) throw fail('unknown request: ' + op);
  return f(args);
}
