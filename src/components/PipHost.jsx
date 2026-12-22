/**
 * PipHost — Picture-in-Picture for a video call while you're elsewhere in
 * the app (chat, settings…). The call screens carry their own PiP-enabled
 * video view; on any other screen this tiny view stands in, so going to the
 * Home Screen still opens the floating window with their video.
 */
import React, { useEffect, useState } from 'react';
import { View, StyleSheet } from 'react-native';
import { RTCView } from 'react-native-webrtc';
import callSession from '../services/callSession';
import { PIP_OPTIONS } from '../screens/CallScreen';

function remoteVideoStream(call) {
  const m = callSession.media;
  const hasVideo = (st) => !!(st && st.getVideoTracks && st.getVideoTracks().length);
  if (!call) return null;
  if (call.isGroup) {
    const id = Object.keys(m.remotes || {}).find((pid) => hasVideo(m.remotes[pid]) && !(m.peerVideoOff || {})[pid]);
    return id ? m.remotes[id] : null;
  }
  if (hasVideo(m.remote) && !(m.peerVideoOff || {})[call.peerId]) return m.remote;
  return null;
}

export default function PipHost({ call, hidden }) {
  const [, force] = useState(0);
  useEffect(() => callSession.subscribe(() => force((n) => n + 1)), []);
  if (hidden || !call || call.status !== 'connected') return null;
  const stream = remoteVideoStream(call);
  if (!stream) return null;
  return (
    <View pointerEvents="none" style={styles.host}>
      <RTCView streamURL={stream.toURL()} style={StyleSheet.absoluteFill} objectFit="cover" iosPIP={PIP_OPTIONS} />
    </View>
  );
}

const styles = StyleSheet.create({
  // Must be on screen for iOS to start PiP automatically; 2 pt is invisible.
  host: { position: 'absolute', right: 0, bottom: 0, width: 2, height: 2, overflow: 'hidden' },
});
