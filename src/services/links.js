/**
 * Links to a person on Offline: https://offlineapp.org/app#<id>
 *
 * Every Share button and QR code makes them here, and every place that reads
 * one (a tap outside the app, a scanned QR code, a pasted link, a tap in a
 * chat) reads them here. The id sits after the #, which a browser never sends
 * to the server. iOS opens the app for these links (associated domains);
 * offline://app#<id> is the button on the web page behind them.
 */
import { Linking } from 'react-native';

const INVITE_BASE = 'https://offlineapp.org/app#';
const INVITE_RE = /(?:https?:\/\/(?:www\.)?offlineapp\.org\/app\/?#|offline:\/\/(?:app\/?#)?)([A-Za-z0-9_-]{6,80})/i;

export function inviteLink(id) {
  return id ? INVITE_BASE + id : '';
}

/** The id in a link to a person, or '' for any other link. */
export function inviteId(url) {
  const m = String(url || '').trim().match(INVITE_RE);
  return m && m.index === 0 && m[0].length === String(url).trim().length ? m[1] : '';
}

/** The id in something pasted or scanned: a bare id, a link, or text around a link. */
export function idFromText(text) {
  let id = String(text || '').trim();
  const link = id.match(INVITE_RE);
  if (link) return link[1];
  const hash = id.indexOf('#');
  if (hash >= 0) id = id.slice(hash + 1);
  const uuid = id.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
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
