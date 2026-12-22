// TURN credentials, the Signal way: the app holds no TURN secret.
// The server signs short-lived coturn REST credentials (HMAC with a secret
// only it knows) and hands them out at /turn-credentials. They carry no
// user id and expire after about 12 hours.
import { API_BASE } from './api';
import { ls } from './storage';

const CACHE_KEY = 'turn_creds_v1';
const REFRESH_MARGIN = 2 * 60 * 60; // refetch when less than 2 h validity remains
const FETCH_TIMEOUT = 4000;

let mem = null;
let inflight = null;

function now() { return Math.floor(Date.now() / 1000); }

function valid(c, margin) {
  return !!(c && c.username && c.credential && Array.isArray(c.uris) && c.uris.length
    && c.expires && c.expires - now() > margin);
}

function readCache() {
  if (valid(mem, 60)) return mem;
  try {
    const c = ls(CACHE_KEY);
    if (valid(c, 60)) { mem = c; return c; }
  } catch (_) {}
  return null;
}

async function fetchCreds() {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const t = setTimeout(() => { try { ctrl && ctrl.abort(); } catch (_) {} }, FETCH_TIMEOUT);
  try {
    const res = await fetch(API_BASE + '/turn-credentials', {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: ctrl ? ctrl.signal : undefined,
    });
    if (!res.ok) throw new Error('turn-credentials ' + res.status);
    const j = await res.json();
    const ttl = Number(j.ttl) || 0;
    const c = {
      username: String(j.username || ''),
      credential: String(j.credential || j.password || ''),
      uris: Array.isArray(j.uris) ? j.uris.filter((u) => typeof u === 'string') : [],
      expires: now() + ttl,
    };
    if (!valid(c, 60)) throw new Error('turn-credentials invalid');
    mem = c;
    try { ls(CACHE_KEY, c); } catch (_) {}
    return c;
  } finally {
    clearTimeout(t);
  }
}

/** Fetch fresh credentials in the background if the cached ones are old. */
export function prefetchTurnCredentials() {
  const c = readCache();
  if (valid(c, REFRESH_MARGIN)) return Promise.resolve(c);
  if (!inflight) {
    inflight = fetchCreds().catch(() => null).finally(() => { inflight = null; });
  }
  return inflight;
}

/**
 * ICE config for every call. Through our own relay only, always: a direct
 * connection would show each person's IP address to the other. No outside
 * servers (STUN) either. If the relay can't be reached the call fails; it
 * never falls back to going direct.
 */
export async function getIceConfig() {
  let c = readCache();
  if (valid(c, 15 * 60)) {
    prefetchTurnCredentials(); // still good: use now, renew in the background
  } else {
    const fresh = await prefetchTurnCredentials();
    if (fresh) c = fresh;
  }
  if (!valid(c, 60)) throw new Error('no relay');
  return {
    iceTransportPolicy: 'relay',
    iceServers: c.uris.filter((u) => u.startsWith('turn:') || u.startsWith('turns:'))
      .map((u) => ({ urls: u, username: c.username, credential: c.credential })),
    // Everything travels over one connection, so one prepared set of routes is
    // enough (ten meant ten times the relay logins and candidates).
    bundlePolicy: 'max-bundle',
    iceCandidatePoolSize: 1,
  };
}

export default { getIceConfig, prefetchTurnCredentials };
