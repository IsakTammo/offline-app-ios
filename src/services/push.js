/**
 * Push registration (APNs alert + PushKit VoIP).
 *
 * Tokens come from the native CallManager (via PushModule / CallKitModule):
 *   POST /push/register         { user_id, token, platform, ts, sig }
 *   POST /push/register-voip    { user_id, token, ts, sig }
 * sig is our identity key's signature over offline-push-v1|kind|user_id|token|ts,
 * so nobody else can point our pushes at their own phone.
 * Tokens are re-registered whenever iOS hands out a new one (pushToken event).
 * Incoming VoIP pushes / CallKit answer & end are routed to callSession by
 * useAppBoot. All paths are safe no-ops without the native modules.
 */

import { NativeModules, Platform } from 'react-native';
import { API_BASE } from './api';
import { CallKit } from '../native/CallKitModule';
import { ls } from './storage';
import { blog, blogError } from '../bootlog';

const Native = NativeModules.PushModule || null;
const sent = { alert: null, voip: null };
let signer = null; // (message) => base64 signature with our identity key

export function setPushSigner(fn) { signer = fn || null; }

async function post(path, body) {
  try {
    const res = await fetch(API_BASE + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return res.ok;
  } catch (e) {
    blogError(e);
    return false;
  }
}

async function registerToken(userId, kind, token) {
  if (!userId || !token) return;
  // Remembered so that a wipe can tell the server which phone to forget.
  const known = ls('pushTokens') || {};
  if (known[kind] !== token) ls('pushTokens', { ...known, [kind]: token });
  const key = userId + ':' + token;
  if (sent[kind] === key || !signer) return;
  const ts = Math.floor(Date.now() / 1000);
  const sig = signer(['offline-push-v1', kind, userId, token, ts].join('|'));
  const ok = kind === 'voip'
    ? await post('/push/register-voip', { user_id: userId, token, ts, sig })
    : await post('/push/register', { user_id: userId, token, platform: Platform.OS, ts, sig });
  if (ok) { sent[kind] = key; blog('push ' + kind + ' token registered'); }
}

export async function registerPushToken(userId) {
  if (!userId || !Native) return;
  try {
    if (Native.getAlertToken) {
      const token = await Native.getAlertToken().catch(() => null);
      if (token) await registerToken(userId, 'alert', token);
    }
    if (Native.getVoipToken) {
      const voip = await Native.getVoipToken().catch(() => null);
      if (voip) await registerToken(userId, 'voip', voip);
    }
  } catch (e) {
    blogError(e);
  }
}

/** Re-register when iOS rotates a token. Returns an unsubscribe function. */
export function watchPushTokens(userId) {
  return CallKit.on('pushToken', (e) => {
    if (e && e.token) registerToken(userId, e.kind === 'voip' ? 'voip' : 'alert', e.token);
  });
}

export function resetPushRegistration() {
  sent.alert = null;
  sent.voip = null;
  signer = null; // set again for the next identity
}

export default { registerPushToken, watchPushTokens, resetPushRegistration };
