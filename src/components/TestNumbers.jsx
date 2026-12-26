/**
 * Only in a test build (scripts/pins.mjs test): "TEST SERVERS" at the bottom of
 * every screen, and behind it how fast things went on this phone since the app
 * was started. Nothing of it is saved or sent.
 */
import React, { useEffect, useRef, useState } from 'react';
import { AppState, Text, TouchableOpacity, View } from 'react-native';
import { useTheme } from '../theme';
import { Modal } from './AppLock';
import { useApp } from '../state/store';
import outbox from '../services/outbox';
import mix from '../services/mix';
import ws from '../services/websocket';

const LATE = 5000; // the other one had it closed, or one of us no internet
const seen = { ticks: [], answers: [], opens: [], up: 0, down: 0 };
let begun = false;

function begin() {
  if (begun) return;
  begun = true;
  outbox.onAck((to, id) => { const at = outbox.writtenAt(to, id); if (at) seen.ticks.push(Date.now() - at); });
}

function opened() {
  const t = Date.now();
  const look = () => {
    if (ws.isConnected) seen.opens.push(Date.now() - t);
    else if (Date.now() - t < 30000 && AppState.currentState === 'active') setTimeout(look, 20);
  };
  look();
}

const line = (what, all) => {
  if (!all.length) return `${what}: none yet`;
  const s = [...all].sort((a, b) => a - b), at = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return `${what} (${s.length}): half within ${at(0.5)} ms, 9 of 10 within ${at(0.9)} ms, longest ${s[s.length - 1]} ms`;
};

export default function TestNumbers() {
  const { theme } = useTheme(), { colors } = theme, { state } = useApp();
  const [open, setOpen] = useState(false), [, again] = useState(0);
  const status = state.call ? state.call.status : '', before = useRef({ status: '', at: 0 });

  useEffect(() => {
    begin(); opened();
    const s = AppState.addEventListener('change', (x) => { if (x === 'active') opened(); });
    return () => s.remove();
  }, []);
  useEffect(() => {
    const b = before.current, now = Date.now();
    if (status === 'connected' && b.status === 'answering') seen.answers.push(now - b.at);
    if (status !== b.status) before.current = { status, at: now };
  }, [status]);
  useEffect(() => {
    if (!open) return undefined;
    const t = setInterval(() => again((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [open]);

  const text = { color: colors.fg, fontSize: 13, lineHeight: 19, marginBottom: 12 };
  const quick = seen.ticks.filter((x) => x < LATE), kb = Math.round((mix.stats.up - seen.up + mix.stats.down - seen.down) / 1024);
  const over = () => { seen.ticks = []; seen.answers = []; seen.opens = []; seen.up = mix.stats.up; seen.down = mix.stats.down; again((n) => n + 1); };
  return (
    <>
      <TouchableOpacity onPress={() => setOpen(true)} style={{ position: 'absolute', bottom: 0, alignSelf: 'center', paddingHorizontal: 12, paddingTop: 6, paddingBottom: 2 }}>
        <Text style={{ fontSize: 10, color: colors.accent }}>TEST SERVERS</Text>
      </TouchableOpacity>
      <Modal visible={open} transparent animationType="fade" onRequestClose={() => setOpen(false)}>
        <View style={{ flex: 1, justifyContent: 'center', padding: 24, backgroundColor: 'rgba(0,0,0,0.6)' }}>
          <View style={{ backgroundColor: colors.bg, borderRadius: 16, padding: 20 }}>
            <Text style={{ ...text, fontSize: 16, fontWeight: '700' }}>Since the app was started</Text>
            <Text style={text}>{line('From sent to the second tick', quick)}</Text>
            <Text style={text}>{seen.ticks.length - quick.length} came later: the other phone had the app closed, or there was no internet</Text>
            <Text style={text}>{line('From opening the app to connected', seen.opens)}</Text>
            <Text style={text}>{line('From answering a call to connected', seen.answers)}</Text>
            <Text style={text}>{kb} KB sent and fetched, without photos, videos and calls</Text>
            <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
              <TouchableOpacity onPress={over}><Text style={{ color: colors.accent, padding: 8 }}>Start over</Text></TouchableOpacity>
              <TouchableOpacity onPress={() => setOpen(false)}><Text style={{ color: colors.accent, padding: 8 }}>Close</Text></TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </>
  );
}
