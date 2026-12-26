/**
 * What goes to the relay by way of the middle server (server/wire in the
 * server's source), in JavaScript: the reference for ios/OfflineApp/Vault.swift
 * and what tests run on. See cryptoCore.js.
 *
 *   cell    a request nobody can tie to a person, and its answer: two sizes each way
 *   tunnel  the signed-in connection, in frames of one size
 *   big     a photo or a piece of a video
 *
 * All are locked to the relay's weekly key with X25519 and ML-KEM-768
 * together. The middle server can't open them.
 */
import { x25519 } from '@noble/curves/ed25519';
import { p256 } from '@noble/curves/p256';
import { gcm } from '@noble/ciphers/aes';
import { sha256 } from '@noble/hashes/sha256';
import { hkdf } from '@noble/hashes/hkdf';
import { ml_kem768 } from './mlkem';
import { b64, unb64 } from '../utils/helpers';

export const CELL = 8192, SMALL = 1368;
export const FRAME = 8192;
const HEAD = 1 + 4 + 32 + 1088; // version, key id, X25519, ML-KEM
const KEM_PUB = 1184;
const CELL_ROOM = CELL - HEAD - 16, SMALL_ROOM = SMALL - HEAD - 16;
const CELL_HEAD = 25; // kind, part, parts, time, message, length
export const CELL_DATA = CELL_ROOM - CELL_HEAD;
const BIG_HEAD = 2048;
const FRAME_ROOM = FRAME - 16;
export const FRAME_DATA = FRAME_ROOM - 3;
const WELCOME_HEAD = 32 + 1088;
/** 1 KB, or 1 KB and eight steps from each power of two to the next (wire/big.go). */
function bigSize(n) {
  if (n <= 1024) return 1024;
  const m = Math.max(n - 1024, 1024), step = 2 ** (32 - Math.clz32(m - 1) - 4);
  return 1024 + Math.ceil(m / step) * step;
}

const utf8 = (s) => new TextEncoder().encode(s);
const text = (b) => new TextDecoder().decode(b);
const bytes = (s) => new Uint8Array(unb64(s));
const ZERO = new Uint8Array(12); // every key here locks one single thing

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
const u16 = (n) => new Uint8Array([(n >>> 8) & 255, n & 255]);
const u32 = (n) => new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const r16 = (b, o) => (b[o] << 8) | b[o + 1];
const r32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;

const toHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const times = (secret, x) => p256.getSharedSecret(secret, concat(new Uint8Array([2]), x), true).slice(1);
export function stampPoint(t) {
  for (let n = 0; n < 256; n++) {
    const x = sha256(concat(utf8('offline-stamp-point-v1|' + n.toString(16).padStart(8, '0') + '|'), t));
    try { p256.ProjectivePoint.fromHex('02' + toHex(x)).assertValidity(); return x; } catch (e) {}
  }
  throw new Error('no point');
}

const derive = (ikm, salt, info) => hkdf(sha256, ikm, salt, info, 32);

export function wireOps(randomBytes) {
  const live = new Map(); // number -> keys of something under way
  let last = 0;
  const hold = (o) => {
    last += 1;
    live.set(last, o);
    if (live.size > 1500) live.delete(live.keys().next().value);
    return last;
  };
  const held = (no, kind) => {
    const o = live.get(no);
    if (!o || o.kind !== kind) throw new Error('nothing under way with that number');
    return o;
  };

  function head(keys) {
    const sk = x25519.utils.randomPrivateKey();
    const { cipherText, sharedSecret } = ml_kem768.encapsulate(bytes(keys.mlkem768));
    const h = concat(new Uint8Array([1]), u32(keys.id), x25519.getPublicKey(sk), cipherText);
    const s1 = x25519.getSharedSecret(sk, bytes(keys.x25519));
    return { sk, h, s1, s2: sharedSecret };
  }
  function seal(keys, plain, what) {
    const { h, s1, s2 } = head(keys);
    const ikm = concat(s1, s2);
    const salt = sha256(h);
    return { ikm, salt, out: concat(h, gcm(derive(ikm, salt, 'offline-' + what + '-v1'), ZERO).encrypt(plain)) };
  }
  const full = (n, ...parts) => { const b = new Uint8Array(n); b.set(concat(...parts)); return b; };
  function cell(keys, kind, part, parts, time, id, data) {
    const s = seal(keys, full(parts < 2 && data.length <= SMALL_ROOM - CELL_HEAD ? SMALL_ROOM : CELL_ROOM, new Uint8Array([kind, part, parts]), u32(time), id, u16(data.length), data), 'cell');
    return { cell: b64(s.out), key: derive(s.ikm, s.salt, 'offline-reply-v1') };
  }

  // ---- tunnel ----
  const nonce = (p) => { const n = concat(new Uint8Array(4), u32(Math.floor(p.n / 4294967296)), u32(p.n % 4294967296)); p.n += 1; return n; };

  return {
    /** "METHOD /path\nbody", cut in as many cells as it takes. data: more of the body, as bytes. */
    'cell.request': ({ keys, request, data, time }) => {
      const all = data ? concat(utf8(request), bytes(data)) : utf8(request);
      const id = randomBytes(16);
      const parts = Math.max(1, Math.ceil(all.length / CELL_DATA));
      if (parts > 255) throw new Error('too long');
      const made = [];
      for (let i = 0; i < parts; i++) made.push(cell(keys, 1, i, parts, time, id, all.slice(i * CELL_DATA, (i + 1) * CELL_DATA)));
      return { no: hold({ kind: 'cell', id, keys: made.map((m) => m.key) }), cells: made.map((m) => m.cell) };
    },
    /** The next piece of a long answer. */
    'cell.more': ({ keys, no, piece, time }) => {
      const o = held(no, 'cell');
      const m = cell(keys, 2, piece, 0, time, o.id, new Uint8Array(0));
      return { no: hold({ kind: 'cell', id: o.id, keys: [m.key] }), cells: [m.cell] };
    },
    /** raw: what came with a 200 is not text. */
    'cell.answer': ({ no, i, reply, raw }) => {
      const p = gcm(held(no, 'cell').keys[i], ZERO).decrypt(bytes(reply));
      const status = r16(p, 0), inside = p.slice(5, 5 + r16(p, 3));
      return { status, pieces: p[2], ...(raw && status === 200 ? { data: b64(inside) } : { text: text(inside) }) };
    },
    'cell.done': ({ no }) => { live.delete(no); return {}; },

    // Stamps (server/stamps.go). Points of P-256, of which only x counts.
    /** For each number its point times a secret of ours. */
    'stamp.points': ({ t, r }) => ({ x: t.map((n, i) => b64(times(bytes(r[i]), stampPoint(bytes(n))))) }),
    /** Each point times a secret. */
    'stamp.times': ({ x, r }) => ({ x: x.map((p, i) => b64(times(bytes(r[i]), bytes(p)))) }),

    'tun.hello': ({ keys }) => {
      const { sk, h, s1, s2 } = head(keys);
      const kem = ml_kem768.keygen();
      const hello = concat(h, kem.publicKey, randomBytes(FRAME - HEAD - KEM_PUB));
      return { no: hold({ kind: 'tun', sk, kem: kem.secretKey, s1, s2, hello }), frame: b64(hello) };
    },
    'tun.welcome': ({ no, frame }) => {
      const t = held(no, 'tun');
      const w = bytes(frame);
      if (w.length !== FRAME) throw new Error('bad welcome');
      const ikm = concat(t.s1, t.s2, x25519.getSharedSecret(t.sk, w.slice(0, 32)), ml_kem768.decapsulate(w.slice(32, WELCOME_HEAD), t.kem));
      const salt = sha256(concat(t.hello, w.slice(0, WELCOME_HEAD)));
      const inside = gcm(derive(ikm, salt, 'offline-tunnel-welcome-v1'), ZERO).decrypt(w.slice(WELCOME_HEAD));
      const up = { key: derive(ikm, salt, 'offline-tunnel-up-v1'), n: 0 };
      const down = { key: derive(ikm, salt, 'offline-tunnel-down-v1'), n: 0 };
      live.set(no, { kind: 'tun', up, down, out: [[], []], in: [new Uint8Array(0), new Uint8Array(0)] });
      return { text: text(inside.slice(0, inside.indexOf(10))) };
    },
    /** Puts a message in a lane (1: before everything else). */
    'tun.write': ({ no, lane, text: msg }) => {
      const t = held(no, 'tun');
      const m = utf8(msg);
      t.out[lane].push(concat(u32(m.length), m));
      return {};
    },
    /** The next frame of a lane, also when nothing waits. */
    'tun.frame': ({ no, lane }) => {
      const t = held(no, 'tun');
      const all = concat(...t.out[lane]);
      const data = all.slice(0, FRAME_DATA);
      const left = all.slice(FRAME_DATA);
      t.out[lane] = left.length ? [left] : [];
      const plain = full(FRAME_ROOM, new Uint8Array([lane]), u16(data.length), data);
      return { frame: b64(gcm(t.up.key, nonce(t.up)).encrypt(plain)), left: left.length };
    },
    'tun.read': ({ no, frame }) => {
      const t = held(no, 'tun');
      const p = gcm(t.down.key, nonce(t.down)).decrypt(bytes(frame));
      const lane = p[0];
      const n = r16(p, 1);
      if (lane > 1 || n > FRAME_DATA) throw new Error('bad frame');
      let b = concat(t.in[lane], p.slice(3, 3 + n));
      const texts = [];
      while (b.length >= 4 && b.length >= 4 + r32(b, 0)) {
        const len = r32(b, 0);
        texts.push(text(b.slice(4, 4 + len)));
        b = b.slice(4 + len);
      }
      if (b.length > 16 << 20) throw new Error('too long');
      t.in[lane] = b;
      return { texts };
    },
    'tun.close': ({ no }) => { live.delete(no); return {}; },

    /** The sealed head of a photo's way through the middle server. */
    'big.head': ({ keys, request, time }) => {
      const data = utf8(request);
      const s = seal(keys, full(BIG_HEAD - HEAD - 16, u32(time), u16(data.length), data), 'big');
      return {
        no: hold({ kind: 'big', body: derive(s.ikm, s.salt, 'offline-body-v1'), reply: derive(s.ikm, s.salt, 'offline-reply-v1') }),
        head: b64(s.out),
      };
    },
    'big.body': ({ no, data }) => {
      const b = bytes(data);
      return { data: b64(gcm(held(no, 'big').body, ZERO).encrypt(full(bigSize(4 + b.length), u32(b.length), b))) };
    },
    'big.answer': ({ no, data }) => {
      const p = gcm(held(no, 'big').reply, ZERO).decrypt(bytes(data));
      const n = r32(p, 0);
      if (n < 2 || n > p.length - 4) throw new Error('bad answer');
      live.delete(no);
      return { status: r16(p, 4), data: b64(p.slice(6, 4 + n)) };
    },
  };
}
