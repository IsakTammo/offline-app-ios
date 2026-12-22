/**
 * Audio session / in-call audio routing bridge.
 *
 * Backed by react-native-incall-manager (already a project dependency) with a
 * thin, app-specific surface. Safe no-ops if the lib is unavailable.
 *
 * API (pinned by usage in webrtc.js / groupWebrtc.js):
 *   AudioSession.startCall(hasVideo)
 *   AudioSession.stopCall()
 *   AudioSession.setSpeaker(enabled)
 *   AudioSession.setKeepScreenOn(enabled)
 *
 * NOTE: reconstructed from usage.
 */

import { blog } from '../bootlog';

let InCall = null;
try {
  const mod = require('react-native-incall-manager');
  InCall = mod && mod.default ? mod.default : mod;
} catch (e) {
  InCall = null;
}

export const AudioSession = {
  startCall(hasVideo) {
    if (InCall) {
      InCall.start({ media: hasVideo ? 'video' : 'audio', auto: true, ringback: '' });
      InCall.setForceSpeakerphoneOn(!!hasVideo); // video defaults to speaker
    } else {
      blog('[AudioSession noop] startCall', hasVideo);
    }
  },
  stopCall() {
    if (InCall) InCall.stop();
  },
  setSpeaker(enabled) {
    if (InCall) InCall.setForceSpeakerphoneOn(!!enabled);
  },
  setKeepScreenOn(enabled) {
    if (InCall && InCall.setKeepScreenOn) InCall.setKeepScreenOn(!!enabled);
  },
};

export default { AudioSession };
