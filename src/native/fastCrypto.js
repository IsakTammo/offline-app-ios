/**
 * P-256 in the phone's own crypto library (CryptoKit, SecureStore in
 * CallKitModule.swift) instead of JavaScript.
 *
 * Every packet needs several P-256 operations, and a call sends many packets
 * at once. In JavaScript they are slow and hold up everything else, most of
 * all on a locked phone. The results are byte for byte the same; without the
 * native side (or if its self-test fails) callers use the JavaScript version.
 */
import { NativeModules } from 'react-native';
import { b64, unb64 } from '../utils/helpers';

// RFC 5903, section 8.1 (256-bit random ECP group).
const TEST_PRIV = 'c88f01f510d9ac3f70a292daa2316de544e9aab8afe84049c62a9c57862d1433';
const TEST_PUB = '04d12dfb5289c8d4f81208b70270398c342296970a0bccb74c736fc7554494bf63'
  + '56fbf3ca366cc23e8157854c13c58d6aac23f046ada30f8353e74f33039872ab';
const TEST_X = 'd6840f6b42f6edafd13116e0e12565202fef8e9ece7dce03812464d04b9442de';

const fromHex = (h) => new Uint8Array(h.match(/../g).map((x) => parseInt(x, 16)));
const toHex = (a) => Array.from(a).map((x) => x.toString(16).padStart(2, '0')).join('');

let mod; // undefined = not checked yet, null = not usable

function rawEcdh(m, priv, pub) {
  const out = m.p256Ecdh(b64(priv), b64(pub));
  const x = out ? new Uint8Array(unb64(out)) : null;
  return x && x.length === 32 ? x : null;
}

function native() {
  if (mod !== undefined) return mod;
  mod = null;
  try {
    const m = NativeModules && NativeModules.SecureStore;
    if (m && m.p256Ecdh && m.p256Keypair && m.p256Sign) {
      const x = rawEcdh(m, fromHex(TEST_PRIV), fromHex(TEST_PUB));
      if (x && toHex(x) === TEST_X) mod = m;
    }
  } catch (e) {}
  return mod;
}

export function nativeCryptoActive() { return !!native(); }

/** X coordinate of the shared point, or null (use the JavaScript version). */
export function ecdhP256(priv, pub65) {
  const m = native();
  if (!m) return null;
  try { return rawEcdh(m, priv, pub65); } catch (e) { return null; }
}

/** New key pair { priv: 32 bytes, pub: 65 bytes }, or null. */
export function keypairP256() {
  const m = native();
  if (!m) return null;
  try {
    const [a, b] = String(m.p256Keypair() || '').split('.');
    const priv = new Uint8Array(unb64(a));
    const pub = new Uint8Array(unb64(b));
    return priv.length === 32 && pub.length === 65 && pub[0] === 4 ? { priv, pub } : null;
  } catch (e) { return null; }
}

/** ECDSA over SHA-256(message bytes), compact r||s, or null. */
export function signP256(priv, messageBytes) {
  const m = native();
  if (!m) return null;
  try {
    const sig = new Uint8Array(unb64(m.p256Sign(b64(priv), b64(messageBytes)) || ''));
    return sig.length === 64 ? sig : null;
  } catch (e) { return null; }
}
