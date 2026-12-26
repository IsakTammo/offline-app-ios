/**
 * VoiceMessage: plays a voice note.
 *
 * Props:
 *   { audio (see voiceSource in media.js), duration (seconds), messageId, isMine, colors, typography }
 * Also exports stopAllPlayback() to halt any current playback (used when
 * leaving a chat / starting a recording).
 *
 * The sound is played from memory (MediaFiles.swift), never from a plain file.
 */

import React, { useEffect, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { playVoice, stopVoice } from '../services/files';

let _activeId = null;
const _listeners = new Set();

function setActive(id) {
  _activeId = id;
  _listeners.forEach((fn) => fn(id));
}

export function stopAllPlayback() {
  if (_activeId) stopVoice();
  setActive(null);
}

function fmtDur(sec) {
  const s = Math.max(0, Math.round(sec || 0));
  return `${Math.floor(s / 60)}:${(s % 60).toString().padStart(2, '0')}`;
}

export default function VoiceMessage({ audio, duration, messageId, isMine, colors, typography }) {
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    const fn = (activeId) => setPlaying(activeId === messageId);
    _listeners.add(fn);
    return () => { _listeners.delete(fn); };
  }, [messageId]);

  async function toggle() {
    if (playing) { stopAllPlayback(); return; }
    if (!audio) return;
    const turn = messageId;
    setActive(turn); // starting another one stops the last (native)
    try { await playVoice(audio); } catch (e) {}
    if (_activeId === turn) setActive(null);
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
