/**
 * The way to everything that needs a secret key (see cryptoCore.js).
 *
 * On the phone this is Swift (ios/OfflineApp/Vault.swift): the keys never
 * enter JavaScript. There is nothing to fall back on: without the Swift side
 * the app stops, rather than do the same thing less safely. Only tests, where
 * there is no phone, bring the JavaScript version (useCore). It is not part of
 * the app that is built.
 */
import { NativeModules } from 'react-native';

const native = (NativeModules && NativeModules.Vault) || null;

let core = null;
export const useCore = (c) => { core = c; };

function askNative(op, args) {
  const out = JSON.parse(native.call(op, JSON.stringify(args)));
  if (out.error) throw Object.assign(new Error(out.error), out.code ? { code: out.code } : {});
  return out;
}

export const inSwift = !!native;
export const call = (op, args = {}) => {
  if (native) return askNative(op, args);
  if (core) return core.call(op, args);
  throw new Error('the key room is missing');
};
