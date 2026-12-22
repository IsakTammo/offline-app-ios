/**
 * screencapture — JS wrapper around the native ScreenCaptureModule (iOS).
 *
 * Detects screenshots (UIApplication.userDidTakeScreenshotNotification) and
 * screen recording (UIScreen.isCaptured) and surfaces them as listeners.
 * Degrades to no-ops if the native module is missing (e.g. Android, or before
 * a rebuild that includes the module).
 *
 *   addScreenshotListener(fn)      -> unsubscribe
 *   addRecordingListener(fn)       -> unsubscribe (fn receives boolean)
 *   isScreenRecording()            -> Promise<boolean>
 */

import { NativeModules, NativeEventEmitter, Platform } from 'react-native';

const native = NativeModules.ScreenCaptureModule || null;
let emitter = null;
if (native && Platform.OS === 'ios') {
  try { emitter = new NativeEventEmitter(native); } catch (e) { emitter = null; }
}

export function addScreenshotListener(fn) {
  if (!emitter) return () => {};
  const sub = emitter.addListener('screenshotTaken', () => { try { fn(); } catch (e) {} });
  return () => { try { sub.remove(); } catch (e) {} };
}

export function addRecordingListener(fn) {
  if (!emitter) return () => {};
  const sub = emitter.addListener('screenRecordingChanged', (e) => {
    try { fn(!!(e && e.recording)); } catch (err) {}
  });
  return () => { try { sub.remove(); } catch (e) {} };
}

export async function isScreenRecording() {
  if (!native || !native.isScreenRecording) return false;
  try { return !!(await native.isScreenRecording()); } catch (e) { return false; }
}

export default { addScreenshotListener, addRecordingListener, isScreenRecording };
