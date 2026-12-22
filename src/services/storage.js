/**
 * Offline persistent key/value storage.
 *
 * Synchronous JSON-serialising wrapper over react-native-mmkv. All call
 * sites use `ls` synchronously (no await), so the backing store MUST be
 * synchronous — MMKV is. A pure-JS Map fallback keeps non-RN contexts
 * (tests, node tooling) working.
 *
 * API (as used across the app):
 *   ls(key)            -> value | undefined     (get, JSON-parsed)
 *   ls(key, value)     -> value                 (set, JSON-serialised)
 *   ls(key, null)      -> undefined             (delete)
 *
 * Values may be strings, numbers, arrays or plain objects (see usage in
 * crypto.js / messages.js / useAppBoot.js). Stored as JSON so reads round-trip.
 *
 * NOTE: reconstructed from usage (import `{ ls } from './storage'`).
 * Backing store and semantics inferred, not recovered verbatim.
 */

import { blogError } from '../bootlog';

let _mmkv = null;
try {
  // react-native-mmkv v2 API: new MMKV().getString/set/delete
  const { MMKV } = require('react-native-mmkv');
  const { NativeModules } = require('react-native');
  // The store is encrypted with a key kept only in the iOS Keychain
  // (SecureStore in CallKitModule.swift). A store from an older build is
  // encrypted in place the first time.
  const meta = new MMKV({ id: 'offline.meta' });
  let key = null;
  try { key = NativeModules.SecureStore && NativeModules.SecureStore.getStorageKey ? NativeModules.SecureStore.getStorageKey() : null; } catch (e) { key = null; }
  if (key) {
    if (meta.getString('enc') === '1') {
      _mmkv = new MMKV({ id: 'offline.store', encryptionKey: key });
    } else {
      _mmkv = new MMKV({ id: 'offline.store' });
      _mmkv.recrypt(key);
      meta.set('enc', '1');
    }
  } else if (meta.getString('enc') === '1') {
    // Keychain not available yet (phone not unlocked since a restart): don't
    // touch the encrypted store; work from memory until the next launch.
    _mmkv = null;
  } else {
    _mmkv = new MMKV({ id: 'offline.store' });
  }
} catch (e) {
  // Not running under React Native (tests / tooling) — fall back to memory.
  _mmkv = null;
}

const _mem = new Map();

function _rawGet(key) {
  if (_mmkv) return _mmkv.getString(key);
  return _mem.has(key) ? _mem.get(key) : undefined;
}

function _rawSet(key, str) {
  if (_mmkv) { _mmkv.set(key, str); return; }
  _mem.set(key, str);
}

function _rawDelete(key) {
  if (_mmkv) { _mmkv.delete(key); return; }
  _mem.delete(key);
}

/**
 * Local storage get/set/delete.
 * @param {string} key
 * @param  {...any} rest  omit to GET; pass a value to SET; pass null to DELETE.
 */
export function ls(key, ...rest) {
  // GET
  if (rest.length === 0) {
    const raw = _rawGet(key);
    if (raw === undefined || raw === null) return undefined;
    try {
      return JSON.parse(raw);
    } catch (e) {
      // Legacy raw (non-JSON) string — return as-is.
      return raw;
    }
  }

  const value = rest[0];

  // DELETE
  if (value === null || value === undefined) {
    _rawDelete(key);
    return undefined;
  }

  // SET
  try {
    _rawSet(key, JSON.stringify(value));
  } catch (e) {
    blogError(e);
  }
  return value;
}

export function clearAll() {
  if (_mmkv && typeof _mmkv.clearAll === 'function') _mmkv.clearAll();
  else _mem.clear();
}

export default { ls, clearAll };
