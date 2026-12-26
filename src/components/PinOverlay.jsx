/**
 * PinOverlay — full-screen passcode entry (app lock).
 *
 * Props (pinned by usage in App.jsx): { title, error, onSubmit(pin), length }
 * Auto-submits once the entered pin reaches `length` (defaults to 4, matching
 * the web app). App.jsx passes the stored passcode's own length so a 4-digit
 * code unlocks with 4 digits, a 6-digit code with 6, etc. After too many wrong
 * tries the keys do nothing until the wait is over (services/passcode.js).
 *
 * NOTE: reconstructed from usage.
 */

import React, { useEffect, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { useTheme } from '../theme';
import { waitText } from '../services/passcode';

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', '⌫'];

/** The time left to wait, counting down, or null. */
export function useWaitText() {
  const [, tick] = useState(0);
  const text = waitText();
  useEffect(() => {
    const iv = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(iv);
  }, []);
  return text;
}

export default function PinOverlay({ title = 'Enter Passcode', error, onSubmit, length = 4 }) {
  const { colors, typography } = useTheme();
  const pinLength = Math.max(4, length || 4);
  const [pin, setPin] = useState('');
  const wait = useWaitText();

  useEffect(() => {
    if (pin.length === pinLength) {
      const entered = pin;
      setPin('');
      if (onSubmit) onSubmit(entered);
    }
  }, [pin, pinLength]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { if (error) setPin(''); }, [error]);

  function press(k) {
    if (waitText()) return;
    if (k === '⌫') { setPin((p) => p.slice(0, -1)); return; }
    if (k === '') return;
    setPin((p) => (p.length < pinLength ? p + k : p));
  }

  return (
    <View style={[styles.overlay, { backgroundColor: colors.bg }]} accessibilityViewIsModal>
      <Text style={{ color: colors.fg, fontFamily: typography.mono, fontSize: 18, marginBottom: 6 }}>{title}</Text>
      <Text style={{ color: colors.danger, fontFamily: typography.mono, fontSize: 12, height: 16 }}>{wait || error || ''}</Text>

      <View style={styles.dots}>
        {Array.from({ length: pinLength }).map((_, i) => (
          <View
            key={i}
            style={{
              width: 14, height: 14, borderRadius: 7, marginHorizontal: 8,
              borderWidth: 1.5, borderColor: colors.accent,
              backgroundColor: i < pin.length ? colors.accent : 'transparent',
            }}
          />
        ))}
      </View>

      <View style={styles.pad}>
        {KEYS.map((k, i) => (
          <TouchableOpacity
            key={i}
            disabled={k === ''}
            onPress={() => press(k)}
            style={[styles.key, { borderColor: k === '' ? 'transparent' : colors.line }]}
          >
            <Text style={{ color: colors.fg, fontFamily: typography.mono, fontSize: 22 }}>{k}</Text>
          </TouchableOpacity>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  overlay: { ...StyleSheet.absoluteFillObject, alignItems: 'center', justifyContent: 'center', zIndex: 100 },
  dots: { flexDirection: 'row', marginVertical: 28 },
  pad: { width: 260, flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center' },
  key: {
    width: 72, height: 72, borderRadius: 36, borderWidth: 1,
    alignItems: 'center', justifyContent: 'center', margin: 6,
  },
});
