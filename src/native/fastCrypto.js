/**
 * What is too slow in JavaScript and needs no secret (SecureStore in
 * CallKitModule.swift). Everything with a secret key is in the key room
 * (src/services/vault.js).
 */
import { NativeModules } from 'react-native';
import { b64, unb64 } from '../utils/helpers';

/**
 * SHA-512 of `first`, then again and again over (last result + key), `rounds`
 * times in all. 64 bytes, or null.
 */
export function sha512Rounds(first, key, rounds) {
  const m = NativeModules && NativeModules.SecureStore;
  if (!m || !m.sha512Rounds) return null;
  try {
    const h = new Uint8Array(unb64(m.sha512Rounds(b64(first), b64(key), String(rounds)) || ''));
    return h.length === 64 ? h : null;
  } catch (e) { return null; }
}
