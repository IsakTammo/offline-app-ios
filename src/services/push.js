/**
 * Push tokens (APNs alert + PushKit VoIP).
 *
 * They come from the native CallManager (via PushModule / CallKitModule) and
 * go to our gate, and to nobody else: only it wakes this phone (wake.js). It is
 * told each time we connect, and at once when iOS hands out a new one.
 *
 * Incoming VoIP pushes / CallKit answer & end are routed to callSession by
 * useAppBoot. All paths are safe no-ops without the native modules.
 */
import { NativeModules } from 'react-native';
import { CallKit } from '../native/CallKitModule';
import { ls } from './storage';
import { tokensChanged } from './wake';
import { blogError } from '../bootlog';

const Native = NativeModules.PushModule || null;

function note(kind, token) {
  const known = ls('pushTokens') || {};
  if (!token || known[kind] === token) return;
  ls('pushTokens', { ...known, [kind]: token });
  tokensChanged();
}

export async function registerPushToken() {
  if (!Native) return;
  try {
    if (Native.getAlertToken) note('alert', await Native.getAlertToken().catch(() => null));
    if (Native.getVoipToken) note('voip', await Native.getVoipToken().catch(() => null));
  } catch (e) {
    blogError(e);
  }
}

/** iOS changes a token. Returns an unsubscribe function. */
export const watchPushTokens = () => CallKit.on('pushToken', (e) => { if (e && e.token) note(e.kind === 'voip' ? 'voip' : 'alert', e.token); });

export default { registerPushToken, watchPushTokens };
