/**
 * VoiceMessage — play a received/sent voice note (base64 m4a).
 *
 * Props (pinned by usage in ChatScreen):
 *   { audio (base64 string), duration (seconds), messageId, isMine, colors, typography }
 * Also exports stopAllPlayback() to halt any current playback (used when
 * leaving a chat / starting a recording).
 *
 * Decodes the base64 to a temp file on demand (react-native-fs) and plays it
 * with react-native-audio-recorder-player. Crash-proof if libs are missing.
 *
 * NOTE: reconstructed from usage.
 */

import React, { useEffect, useRef, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';

let AudioRecorderPlayer = null;
let RNFS = null;
try { AudioRecorderPlayer = require('react-native-audio-recorder-player').default; } catch (e) {}
try { RNFS = require('react-native-fs'); } catch (e) {}

let _player = null;
let _activeId = null;
const _listeners = new Set();

function getPlayer() {
  if (!_player && AudioRecorderPlayer) _player = new AudioRecorderPlayer();
  return _player;
}

export async function stopAllPlayback() {
  const p = getPlayer();
  if (p) {
    try { await p.stopPlayer(); p.removePlayBackListener(); } catch (e) {}
  }
  _activeId = null;
  _listeners.forEach((fn) => fn(null));
}

function fmtDur(sec) {
  const s = Math.max(0, Math.round(sec || 0));
  return `${Math.floor(s / 60)}:${(s % 60).toString().padStart(2, '0')}`;
}

export default function VoiceMessage({ audio, duration, messageId, isMine, colors, typography }) {
  const [playing, setPlaying] = useState(false);
  const pathRef = useRef(null);

  useEffect(() => {
    const fn = (activeId) => setPlaying(activeId === messageId);
    _listeners.add(fn);
    return () => { _listeners.delete(fn); };
  }, [messageId]);

  async function ensureFile() {
    if (pathRef.current) return pathRef.current;
    if (!RNFS || !audio) return null;
    // Own messages store a filesystem path (the recorded/processed clip); play
    // it directly. Received messages store base64 that we write to a temp file.
    if (typeof audio === 'string' && (audio.startsWith('/') || audio.startsWith('file:'))) {
      const plain = decodeURI(audio.replace(/^file:\/\//, ''));
      if (await RNFS.exists(plain).catch(() => false)) {
        pathRef.current = plain;
        return plain;
      }
      // The app's folder path changes after an update: look in Caches by name.
      const moved = `${RNFS.CachesDirectoryPath}/${plain.split('/').pop()}`;
      if (await RNFS.exists(moved).catch(() => false)) {
        pathRef.current = moved;
        return moved;
      }
      return null;
    }
    // Detect format from the base64 header: WAV clips start with "RIFF"
    // (base64 "UklG"); everything else is treated as AAC/m4a.
    // Opus voice notes come in a CAF container ("caff" = base64 "Y2Fm").
    const ext = typeof audio !== 'string' ? 'm4a' : audio.startsWith('UklG') ? 'wav' : audio.startsWith('Y2Fm') ? 'caf' : 'm4a';
    const path = `${RNFS.CachesDirectoryPath}/vm_${messageId}.${ext}`;
    try {
      const exists = await RNFS.exists(path);
      if (!exists) await RNFS.writeFile(path, audio, 'base64');
      pathRef.current = path;
      return path;
    } catch (e) {
      return null;
    }
  }

  async function toggle() {
    const p = getPlayer();
    if (!p) return;
    if (playing) { await stopAllPlayback(); return; }
    await stopAllPlayback();
    const path = await ensureFile();
    if (!path) return;
    _activeId = messageId;
    _listeners.forEach((f) => f(messageId));
    try {
      // The player treats a bare path as relative to Caches; give it a file:// URL.
      const url = path.startsWith('file://') ? path : 'file://' + encodeURI(path);
      await p.startPlayer(url);
      p.addPlayBackListener((e) => {
        if (e.currentPosition >= e.duration && e.duration > 0) stopAllPlayback();
      });
    } catch (e) {
      stopAllPlayback();
    }
  }

  // Own bubbles are accent-coloured, so draw on them in the dark ink colour.
  const accent = isMine ? '#041006' : colors ? colors.accent : '#3DF08B';
  const dim = isMine ? 'rgba(4,16,6,0.5)' : colors ? colors.fgDim : '#9BB0A3';
  const mono = typography ? typography.mono : 'Menlo';

  return (
    <View style={styles.row}>
      <TouchableOpacity onPress={toggle} style={[styles.btn, { borderColor: accent }]}>
        <Text style={{ color: accent, fontSize: 13 }}>{playing ? '❚❚' : '\u25B6\uFE0E'}</Text>
      </TouchableOpacity>
      <View style={styles.bars}>
        {[6, 12, 9, 16, 8, 13, 7].map((h, i) => (
          <View key={i} style={{ width: 3, height: h, borderRadius: 2, marginRight: 2, backgroundColor: playing ? accent : dim }} />
        ))}
      </View>
      <Text style={{ color: dim, fontFamily: mono, fontSize: 11, marginLeft: 6 }}>{fmtDur(duration)}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', paddingVertical: 2 },
  btn: { width: 30, height: 30, borderRadius: 15, borderWidth: 1.5, alignItems: 'center', justifyContent: 'center', marginRight: 8 },
  bars: { flexDirection: 'row', alignItems: 'center', height: 18 },
});
