/**
 * CallKit bridge (iOS) + generateUUID + call tones.
 *
 * Wraps the native `CallKitModule` (a thin bridge over ios/OfflineApp/
 * CallManager.swift). On Android or when the native module is absent, every
 * method is a safe no-op so JS call sites never crash.
 *
 * Events (CallKit.on):
 *   answerCall {uuid, callerId, answered}   user tapped Answer on the system UI
 *   endCall    {uuid, callerId}             user tapped Decline/End on the system UI
 *   voipPush   {uuid, callerId, hasVideo, isGroup, handle}  VoIP push woke us
 *   pushToken  {kind: 'alert'|'voip', token}
 */

import { NativeModules, NativeEventEmitter, Platform } from 'react-native';
import Clipboard from '@react-native-clipboard/clipboard';
import { crypto } from '../services/crypto';
import { blog } from '../bootlog';

const Native = NativeModules.CallKitModule || null;
const emitter = Native ? new NativeEventEmitter(Native) : null;

export function generateUUID() {
  try {
    return crypto.randomUUID().toUpperCase();
  } catch (e) {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      const v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    }).toUpperCase();
  }
}

/** Encode a WAV voice note as Opus (.caf). Resolves the new path, or null. */
export async function encodeVoiceOpus(wavPath) {
  if (!Native || !Native.encodeVoice || Platform.OS !== 'ios') return null;
  try { return await Native.encodeVoice(wavPath); } catch (e) { return null; }
}

/**
 * Copy a secret that iOS itself removes from the clipboard after `seconds`,
 * also when the app is closed or in the background by then.
 */
export function copyExpiring(text, seconds) {
  if (Native && Native.copyExpiring) { Native.copyExpiring(String(text), seconds); return; }
  Clipboard.setString(String(text));
  setTimeout(async () => {
    try { if ((await Clipboard.getString()) === text) Clipboard.setString(''); } catch (e) {}
  }, seconds * 1000);
}

/** SHA-256 of the JavaScript bundle that is running (Settings → Security). */
export function runningBundleHash() {
  const S = NativeModules.SecureStore;
  try { return S && S.bundleHash ? S.bundleHash() : null; } catch (e) { return null; }
}

/**
 * Tell the native side our delivery key and contact names (stored in the
 * Keychain, this phone only), so a wake-up push with a caller hint shows the
 * right name at once instead of "Offline". Empty string clears it.
 */
export function setCallerDirectory(json) {
  const S = NativeModules.SecureStore;
  try { if (S && S.setCallerDirectory) S.setCallerDirectory(String(json || '')); } catch (e) {}
}

export const CallKit = {
  startCall(uuid, handle, hasVideo) {
    if (Native && Native.startCall) Native.startCall(uuid, String(handle || 'Offline'), !!hasVideo);
  },
  // Turn call audio on if iOS never did (a call without a system call screen).
  ensureCallAudio() {
    if (Native && Native.ensureCallAudio) Native.ensureCallAudio();
  },
  // Where the sound of the call is: { headphones, near } (near: the phone is at the ear).
  async callSound() {
    try {
      if (Native && Native.callSound) return (await Native.callSound()) || {};
    } catch (e) {}
    return {};
  },
  reportCallConnected(uuid) {
    if (uuid && Native && Native.reportCallConnected) Native.reportCallConnected(uuid);
  },
  // Answer a ringing system call from inside the app (no answerCall echo).
  answerCall(uuid) {
    if (uuid && Native && Native.answerCall) Native.answerCall(uuid);
  },
  // End a call that WE reported (no endCall event echoes back).
  endCall(uuid) {
    if (uuid && Native && Native.endCall) Native.endCall(uuid);
  },
  // The other side ended / never answered: dismiss the system call UI.
  reportCallEnded(uuid, reason = 'remoteEnded') {
    if (uuid && Native && Native.reportCallEnded) Native.reportCallEnded(uuid, reason);
  },
  reportIncomingCall(uuid, handle, hasVideo, callerId = '') {
    if (Native && Native.reportIncomingCall) {
      Native.reportIncomingCall(uuid, String(handle || 'Offline'), !!hasVideo, String(callerId || ''));
    } else {
      blog('[CallKit noop] reportIncomingCall');
    }
  },
  // Fill in who is calling on a system call that came in by push.
  updateCall(uuid, handle, callerId, hasVideo) {
    if (uuid && Native && Native.updateCall) Native.updateCall(uuid, String(handle || 'Offline'), String(callerId || ''), !!hasVideo);
  },
  async getPendingCalls() {
    try {
      if (Native && Native.getPendingCalls) return (await Native.getPendingCalls()) || [];
    } catch (e) {}
    return [];
  },
  on(event, cb) {
    if (!emitter) return () => {};
    const sub = emitter.addListener(event, cb);
    return () => sub.remove();
  },
  get available() {
    return Platform.OS === 'ios' && !!Native;
  },
};

// Camera zoom on the device the call's capturer uses (AVCaptureDevice
// videoZoomFactor). No-op returning 1 when the native side is missing.
export const CameraZoom = {
  async set(factor, front) {
    try {
      if (Native && Native.setCameraZoom) return (await Native.setCameraZoom(Number(factor) || 1, !!front)) || 1;
    } catch (e) {}
    return 1;
  },
  async range(front) {
    try {
      if (Native && Native.getCameraZoomRange) return (await Native.getCameraZoomRange(!!front)) || { min: 1, max: 1 };
    } catch (e) {}
    return { min: 1, max: 1 };
  },
};

/**
 * Call tones — the same sounds as the web app (440 Hz pulse every 1.2 s for
 * ringing, 880→440 Hz blip for messages), bundled as audio files.
 *   Tones.ringback(speaker)  outgoing "calling…" tone, loops
 *   Tones.ringtone()         incoming in-app ring, loops, loudspeaker
 *   Tones.message()          short message blip
 *   Tones.stop()
 */
export const Tones = {
  ringback(speaker = false) {
    if (Native && Native.playTone) Native.playTone('incallmanager_ringback.mp3', true, !!speaker, 'ring');
  },
  ringtone() {
    if (Native && Native.playTone) Native.playTone('incallmanager_ringtone.mp3', true, true, 'ring');
  },
  message() {
    if (Native && Native.playTone) Native.playTone('offline_notify.aiff', false, false, 'notify');
  },
  stop() {
    if (Native && Native.stopTone) Native.stopTone();
  },
};

export default { CallKit, Tones, generateUUID };

/** Is a system screen (the photo picker) in front of the app? True when we can't tell. */
export async function isCovered() {
  try { return Native && Native.isCovered ? !!(await Native.isCovered()) : true; } catch (e) { return true; }
}

/** Resolves when no system screen is in front of the app any more, or after `most` ms. */
export async function uncovered(most = 1500) {
  for (const end = Date.now() + most; Date.now() < end && await isCovered();) await new Promise((r) => setTimeout(r, 40));
}

/** The app was locked: takes away the keyboard, and what iOS shows on top of the app (a video, the share sheet, a question). */
export function clearForLock() {
  if (Native && Native.clearForLock) Native.clearForLock();
}

/** A picture out of a picked video, as a data: address, or null. */
export async function videoStill(uri) {
  try {
    const jpeg = Native && Native.videoStill ? await Native.videoStill(String(uri)) : null;
    return jpeg ? 'data:image/jpeg;base64,' + jpeg : null;
  } catch (e) { return null; }
}

/** Re-encode a picked video for sending: { path, size, duration, width, height, thumb, tiny }. Throws, with code 'too_long' above 15 minutes. */
export async function prepareVideo(uri, maxBytes) {
  if (!Native || !Native.prepareVideo || Platform.OS !== 'ios') throw new Error('Video is not supported in this build');
  return Native.prepareVideo(String(uri), maxBytes);
}

/**
 * A picked picture made to fit in one message: { base64, type, width, height, fileSize } or throws.
 * With fullBytes also `full`: { path, type, fileSize }, the picture itself as a file.
 */
export async function fitPhoto(uri, maxBytes, fullBytes = 0) {
  if (!Native || !Native.fitPhoto || Platform.OS !== 'ios') throw new Error('Not supported in this build');
  return Native.fitPhoto(String(uri), maxBytes, fullBytes);
}

/**
 * A picked picture in the sizes it is sent in: { base64, type, width, height,
 * fileSize, tiny } with base64 of at most midBytes, tiny as in utils/tiny.js,
 * and, unless that is all of it, full: { path, type, fileSize }, a file: as it
 * is up to asItIs bytes, else made smaller, and never above fullBytes.
 */
export async function photoSet(uri, midBytes, asItIs, fullBytes) {
  if (!Native || !Native.photoSet || Platform.OS !== 'ios') throw new Error('Not supported in this build');
  return Native.photoSet(String(uri), { mid: midBytes, asItIs, full: fullBytes });
}

/** Put a picture (base64) or a video file (path) in Photos. Rejects with code 'denied' without access. */
export async function saveToPhotos(src, isVideo) {
  if (!Native || !Native.saveToPhotos || Platform.OS !== 'ios') throw new Error('Saving is not supported in this build');
  return Native.saveToPhotos(String(src), !!isVideo);
}

/** Open a local video file in the full-screen iOS player. */
export function playVideoFile(path) {
  if (Native && Native.playVideo) Native.playVideo(String(path));
}
