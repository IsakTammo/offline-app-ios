// The way calls go. Our sound and picture go to the TURN server at our own gate
// (gates.js), from there to the one at the gate of the other, and from there to
// their phone. So nobody we talk to learns our IP address, and no server sees
// that of both of us, unless both have the same gate.
//
// TURN credentials, the Signal way: the app holds no TURN secret.
// The server signs short-lived coturn REST credentials (HMAC with a secret
// only it knows) and hands them out at /turn-credentials. They carry no
// user id and expire after about 12 hours.
import { RTCPeerConnection } from 'react-native-webrtc';
import { ask, NOW } from './mix';
import { ls } from './storage';
import { callGate } from './gates';

const CACHE_KEY = 'turn_creds_v1';
const REFRESH_MARGIN = 2 * 60 * 60; // refetch when less than 2 h validity remains
const FETCH_TIMEOUT = 6000;
const ANSWER_MS = 1200; // a call server that works lets us in within this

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
  const j = await ask('GET', '/turn-credentials', null, { cls: NOW, wait: FETCH_TIMEOUT });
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
 * The same way in, at the gate we use: "turn:HOST:3478?transport=udp". Test
 * servers all have the same host and ports of their own: "HOST:PORT:TLS PORT".
 */
const atGate = (uri, turn) => {
  if (!turn) return uri;
  const [host, port, tls] = turn.split(':');
  return uri.replace(/^(turns?):(\[[^\]]*\]|[^:?]*)(:\d+)?/, (_, kind, theirs, p = '') => kind + ':' + host + (kind === 'turns' ? (tls ? ':' + tls : p) : (port ? ':' + port : p)));
};

/**
 * ICE config for every call. Through our own servers only, always: a direct
 * connection would show each person's IP address to the other. No outside
 * servers (STUN) either. If ours can't be reached the call fails; it never
 * falls back to going direct. theirs: the gate the other end goes by, 0 if we
 * don't know. bad: one that does not answer. via: the one it is for us.
 */
export async function getIceConfig(theirs = 0, bad = 0) {
  let c = readCache();
  if (valid(c, 15 * 60)) {
    prefetchTurnCredentials(); // still good: use now, renew in the background
  } else {
    const fresh = await prefetchTurnCredentials();
    if (fresh) c = fresh;
  }
  if (!valid(c, 60)) throw new Error('no relay');
  const { id: via, turn: host } = callGate(theirs, bad);
  return {
    via,
    iceTransportPolicy: 'relay',
    iceServers: c.uris.filter((u) => u.startsWith('turn:') || u.startsWith('turns:'))
      .map((u) => ({ urls: atGate(u, host), username: c.username, credential: c.credential })),
    // Everything travels over one connection, so one prepared set of routes is
    // enough (ten meant ten times the relay logins and candidates).
    bundlePolicy: 'max-bundle',
    iceCandidatePoolSize: 1,
  };
}

/** Does this call server let us in? */
async function answers(config) {
  const pc = new RTCPeerConnection({ ...config, iceCandidatePoolSize: 0 });
  try {
    pc.createDataChannel('x');
    return await new Promise((done) => {
      setTimeout(() => done(false), ANSWER_MS);
      pc.onicecandidate = (e) => { if (e.candidate && e.candidate.candidate) done(true); };
      pc.createOffer({}).then((o) => pc.setLocalDescription(o)).catch(() => done(false));
    });
  } finally { try { pc.close(); } catch (e) {} }
}

/**
 * The connection of a call broke: a call server went down, or we have another
 * network. Gives it a call server that answers. Resolves which, 0: none does.
 */
export async function findWay(pc, theirs = 0) {
  const first = await getIceConfig(theirs), second = await getIceConfig(theirs, first.via);
  const tried = [first, second].map(({ via, ...config }) => ({ via, config, ok: answers(config).catch(() => false) }));
  for (const { via, config, ok } of tried) {
    // eslint-disable-next-line no-await-in-loop
    if (await ok) { pc.setConfiguration(config); return via; }
  }
  return 0;
}

export default { getIceConfig, prefetchTurnCredentials };
