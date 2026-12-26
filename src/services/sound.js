/**
 * Message sound — the web app's 880→440 Hz blip (bundled offline_notify.aiff),
 * played through the native tone player, plus a short vibration. Each follows
 * its own setting (Sound on new message, Haptic feedback).
 */

import { ls } from './storage';
import { Tones } from '../native/CallKitModule';
import { currentCall } from './callSession';
import { tap } from './haptic';

let last = 0;

export function playMessageSound() {
  const settings = ls('settings') || {};
  if (currentCall()) return; // never cut a ringtone / call audio
  const now = Date.now();
  if (now - last < 400) return; // a burst of messages = one blip
  last = now;
  tap();
  if (settings.sound !== false) { try { Tones.message(); } catch (e) {} }
}

export default { playMessageSound };
