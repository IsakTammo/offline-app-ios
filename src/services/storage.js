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
 * On the phone the store is encrypted. The key never comes here: it is made
 * from the master key of the key room (ios/OfflineApp/Vault.swift) and handed
 * straight to MMKV, which only gets told which key to ask for.
 */

import { blog, blogError } from '../bootlog';

const STORE = 'offline.store2';
const KEY = 'vault:storage-key-v1';
// Builds before the key room: this store, with a key that JavaScript read.
const OLD_STORE = 'offline.store';
const OLD_KEY = 'keychain:storage-key-v1';

let _mmkv = null;
let _meta = null; // not secret: which key the store was made with
let _vault = null;

function moveOld(MMKV, next) {
  const has = _meta.getString('enc') === '1' ? _vault.hasOldStorageKey() : 'plain';
  if (!has) throw new Error('the old storage key cannot be read now');
  if (has === 'no') return; // came here from a backup of another phone: nobody can open it
  const old = new MMKV({ id: OLD_STORE, ...(has === 'yes' ? { encryptionKey: OLD_KEY } : {}) });
  const names = old.getAllKeys();
  for (const k of names) {
    const v = old.getString(k);
    if (v !== undefined) next.set(k, v);
  }
  if (names.length) blog('[storage] moved ' + names.length + ' entries');
}

function open() {
  const { MMKV } = require('react-native-mmkv');
  const { NativeModules } = require('react-native');
  _vault = NativeModules.Vault;
  // null: the phone has not been unlocked since it was started. Work from
  // memory; Vault.swift starts the app again as soon as it is.
  const id = _vault.storageId();
  if (!id) return null;
  _meta = new MMKV({ id: 'offline.meta' });
  const made = _meta.getString('store');
  if (made === id) {
    if (_meta.getString('old') === '1') {
      _vault.dropStorage(OLD_STORE);
      _vault.forgetOldStorageKey();
      for (const k of ['old', 'enc']) _meta.delete(k);
    }
    return new MMKV({ id: STORE, encryptionKey: KEY });
  }
  // Not made yet, not finished, or with a master key that is gone.
  _vault.dropStorage(STORE);
  const store = new MMKV({ id: STORE, encryptionKey: KEY });
  if (!made) moveOld(MMKV, store);
  _meta.set('old', '1'); // is deleted at the next start, when nothing has it open
  _meta.set('store', id);
  return store;
}

try {
  _mmkv = open();
} catch (e) {
  // Never without encryption: from memory instead. (Also in tests.)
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

/** After the master key was thrown away (wipe): the store gets the new one. */
export function newStorageKey() {
  if (!_mmkv || !_meta) return;
  const id = _vault.storageId();
  _mmkv.recrypt(KEY);
  _meta.set('store', id);
}

export default { ls, clearAll, newStorageKey };
