/**
 * Links to a person on Offline: https://offlineapp.org/app#<id>.<fingerprint>
 *
 * The fingerprint is a hash of their identity key (128 bits). Whoever opens the
 * link or scans the code knows from it that the key the server gives them is
 * the right one, without having to trust anybody. Links from before it, and a
 * bare id, still work; then the key log alone vouches for the key (keylog.js).
 *
 * Every Share button and QR code makes them here, and every place that reads
 * one (a tap outside the app, a scanned QR code, a pasted link, a tap in a
 * chat) reads them here. The id sits after the #, which a browser never sends
 * to the server. iOS opens the app for these links (associated domains);
 * offline://app#<id> is the button on the web page behind them.
 */
import { Linking } from 'react-native';
import { sha256 } from '@noble/hashes/sha256';
import { b64, unb64 } from '../utils/helpers';

const INVITE_BASE = 'https://offlineapp.org/app#';
const INVITE_RE = /(?:https?:\/\/(?:www\.)?offlineapp\.org\/app\/?#|offline:\/\/(?:app\/?#)?)([A-Za-z0-9_-]{6,80}(?:\.[A-Za-z0-9_-]{22}(?![A-Za-z0-9_-]))?)/i;

/** Fingerprint of someone's identity key: 22 letters. */
export function keyMark(pubB64) {
  return b64(sha256(new Uint8Array(unb64(pubB64))).slice(0, 16)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

export function inviteLink(id, pubB64) {
  return id ? INVITE_BASE + id + (pubB64 ? '.' + keyMark(pubB64) : '') : '';
}

/** "<id>.<fingerprint>" or just "<id>" -> { id, mark } */
export function splitCode(code) {
  const [id, mark] = String(code || '').split('.');
  return { id, mark: mark || '' };
}

/** The code in a link to a person (see splitCode), or '' for any other link. */
export function inviteId(url) {
  const m = String(url || '').trim().match(INVITE_RE);
  return m && m.index === 0 && m[0].length === String(url).trim().length ? m[1] : '';
}

/** The code in something pasted or scanned: a bare id, a link, or text around a link. */
export function codeFromText(text) {
  let id = String(text || '').trim();
  const link = id.match(INVITE_RE);
  if (link) return link[1];
  const hash = id.indexOf('#');
  if (hash >= 0) id = id.slice(hash + 1);
  const uuid = id.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\.[A-Za-z0-9_-]{22}(?![A-Za-z0-9_-]))?/i);
  return (uuid ? uuid[0] : id).trim();
}

let openPerson = null; // set by App.jsx

export function onInvite(fn) {
  openPerson = fn;
  return () => { if (openPerson === fn) openPerson = null; };
}

/** Open a link tapped inside the app. iOS never hands us our own links from here. */
export function openLink(url) {
  const id = inviteId(url);
  if (id && openPerson) { openPerson(id); return; }
  Linking.openURL(url).catch(() => {});
}
