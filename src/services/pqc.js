/**
 * Post-quantum KEM + hybrid (PQXDH) helpers.
 *
 * ML-KEM-768 (FIPS 203) via @noble/post-quantum, combined with P-256 ECDH so
 * that BOTH the classical and the post-quantum layer must be broken to recover
 * a message. Used by crypto.js (generateKemKeypair) for the DR v4 hybrid.
 *
 * Wire format for encryptMessagePQ: "FS2\n<ephEcdhSpkiB64>\n<kemCtB64>\n<aesCtB64>".
 *
 * NOTE: `generateKemKeypair` is recovered verbatim. The file's original import
 * header and the body of encryptMessagePQ/decryptMessagePQ were truncated in
 * the recovered transcript and are reconstructed here (coherent and buildable;
 * only generateKemKeypair is actually imported elsewhere).
 */

import { ml_kem768 } from '@noble/post-quantum/ml-kem';
import { p256 } from '@noble/curves/p256';
import { gcm } from '@noble/ciphers/aes';
import { sha256 } from '@noble/hashes/sha256';
import { randomBytes } from '@noble/hashes/utils';
import { b64, unb64 } from '../utils/helpers';

function getRandomBytes(n) {
  return randomBytes(n);
}

// Match crypto.js P-256 raw<->SPKI handling so KEM-path keys interop with the
// classical path (uncompressed 65-byte point, 91-byte SPKI).
const P256_SPKI_HEADER = new Uint8Array([
  0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01,
  0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
]);
function spkiToRaw(bytes) {
  const arr = new Uint8Array(bytes);
  if (arr.length === 65 && arr[0] === 0x04) return arr;
  if (arr.length === 91) return arr.slice(26);
  throw new Error('unexpected SPKI length: ' + arr.length);
}
function rawToSpki(bytes) {
  const arr = new Uint8Array(bytes);
  if (arr.length === 91 && arr[0] === 0x30) return arr;
  const out = new Uint8Array(26 + arr.length);
  out.set(P256_SPKI_HEADER, 0);
  out.set(arr, 26);
  return out;
}

// ============ KEY GENERATION ============

/**
 * Generate a KEM keypair (ML-KEM-768).
 * @returns {{ pubKeyB64: string, privKeyB64: string }}
 */
export function generateKemKeypair() {
  const seed = getRandomBytes(64);
  const { publicKey, secretKey } = ml_kem768.keygen(seed);
  return {
    pubKeyB64: b64(publicKey),
    privKeyB64: b64(secretKey),
  };
}

// ============ HYBRID ENCRYPTION ============

function hkdfKey(ecdhBits, kemShared) {
  // Simple HKDF-ish: hash the concatenation of both shared secrets into a
  // 32-byte AES key. Both inputs are required, giving hybrid security.
  const combined = new Uint8Array(ecdhBits.length + kemShared.length);
  combined.set(ecdhBits, 0);
  combined.set(kemShared, ecdhBits.length);
  return sha256(combined); // 32 bytes
}

/**
 * PQXDH-encrypt plaintext for a recipient.
 * Uses ECDH P-256 AND ML-KEM-768 — both must be broken to decrypt.
 *
 * @param {string} recipientEcdhPubB64  Recipient ECDH public key (SPKI b64)
 * @param {string} recipientKemPubB64   Recipient ML-KEM-768 public key (b64)
 * @param {string} plaintext
 * @returns {string}  "FS2\n<ephECDH>\n<kemCt>\n<aesCt>"
 */
export function encryptMessagePQ(recipientEcdhPubB64, recipientKemPubB64, plaintext) {
  // 1. ECDH layer
  const ephPriv = p256.utils.randomPrivateKey();
  const ephPub = p256.getPublicKey(ephPriv, false); // uncompressed raw point
  const recipEcdhRaw = spkiToRaw(unb64(recipientEcdhPubB64));
  const ecdhShared = p256.getSharedSecret(ephPriv, recipEcdhRaw).slice(1); // drop 0x04 prefix byte

  // 2. KEM layer (ML-KEM-768 encapsulation)
  const { cipherText: kemCt, sharedSecret: kemShared } = ml_kem768.encapsulate(unb64(recipientKemPubB64));

  // 3. Derive AES key from both shared secrets and encrypt
  const key = hkdfKey(ecdhShared, kemShared);
  const nonce = getRandomBytes(12);
  const pt = new TextEncoder().encode(plaintext);
  const ct = gcm(key, nonce).encrypt(pt);

  const aesPacked = new Uint8Array(nonce.length + ct.length);
  aesPacked.set(nonce, 0);
  aesPacked.set(ct, nonce.length);

  return ['FS2', b64(rawToSpki(ephPub)), b64(kemCt), b64(aesPacked)].join('\n');
}

/**
 * Decrypt an "FS2" PQXDH envelope.
 * @param {string} myEcdhPrivRawB64  My ECDH private key (32-byte raw, b64)
 * @param {string} myKemPrivB64      My ML-KEM-768 secret key (b64)
 * @param {string} envelope          "FS2\n<ephECDH>\n<kemCt>\n<aesCt>"
 * @returns {string} plaintext
 */
export function decryptMessagePQ(myEcdhPrivRawB64, myKemPrivB64, envelope) {
  const parts = envelope.split('\n');
  if (parts[0] !== 'FS2' || parts.length < 4) throw new Error('not an FS2 envelope');
  const ephEcdhRaw = spkiToRaw(unb64(parts[1]));
  const kemCt = unb64(parts[2]);
  const aesPacked = unb64(parts[3]);

  const myEcdhPriv = unb64(myEcdhPrivRawB64);
  const ecdhShared = p256.getSharedSecret(myEcdhPriv, ephEcdhRaw).slice(1);
  const kemShared = ml_kem768.decapsulate(kemCt, unb64(myKemPrivB64));

  const key = hkdfKey(ecdhShared, kemShared);
  const nonce = aesPacked.slice(0, 12);
  const ct = aesPacked.slice(12);
  const pt = gcm(key, nonce).decrypt(ct);
  return new TextDecoder().decode(pt);
}

export default { generateKemKeypair, encryptMessagePQ, decryptMessagePQ };
