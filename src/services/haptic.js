/** Vibration that follows Settings → Haptic feedback. Off = nothing vibrates. */
import { NativeModules, Vibration } from 'react-native';
import { ls } from './storage';

const Native = NativeModules.CallKitModule || null;

export function hapticsOn() {
  return (ls('settings') || {}).haptic !== false;
}

/** One short tap (new message, call connected). */
export function tap() {
  if (!hapticsOn()) return;
  try {
    if (Native && Native.haptic) Native.haptic();
    else Vibration.vibrate(40);
  } catch (e) {}
}

export default { hapticsOn, tap };
