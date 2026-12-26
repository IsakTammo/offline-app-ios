/**
 * ActiveCallBanner — floating "call in progress" strip shown when a call is
 * active but the user has navigated away from the call screen.
 *
 * Props (pinned by usage in App.jsx): { call, onResume, onEnd }
 *   call = { peerId, type, isGroup, status, minimized } | null  (null = hidden)
 *
 * NOTE: reconstructed from usage.
 */

import React, { useEffect, useRef, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, Animated, Easing } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import { useApp } from '../state/store';
import callSession from '../services/callSession';
import { PhoneOffIcon } from './Icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../theme';
import { shortId } from '../utils/helpers';

function useElapsed(since) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!since) return undefined;
    const id = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [since]);
  if (!since) return '00:00';
  const s = Math.max(0, Math.floor((Date.now() - since) / 1000));
  return `${Math.floor(s / 60).toString().padStart(2, '0')}:${(s % 60).toString().padStart(2, '0')}`;
}

export default function ActiveCallBanner({ call, onResume, onEnd }) {
  const { colors, typography } = useTheme();
  const insets = useSafeAreaInsets();
  const elapsed = useElapsed(call && call.status === 'connected' ? call.connectedAt || null : null);
  if (!call) return null;

  const label = call.isGroup ? (call.groupName || 'Group call') : (call.peerName || shortId(call.peerId));
  const statusText = call.status === 'connected' ? elapsed
    : call.status === 'calling' ? 'Calling…'
    : call.status === 'answering' ? 'Connecting…'
    : 'In call';

  return (
    <View style={[styles.wrap, { top: insets.top + 56 }]} pointerEvents="box-none">
      <TouchableOpacity
        activeOpacity={0.85}
        onPress={onResume}
        style={[styles.banner, { backgroundColor: colors.accentSubtle, borderColor: colors.accent }]}
      >
        <View style={{ flex: 1 }}>
          <Text numberOfLines={1} style={{ color: colors.fg, fontFamily: typography.mono, fontWeight: '600', fontSize: 13 }}>
            {label} · {call.type === 'video' ? 'Video' : 'Audio'}
          </Text>
          <Text style={{ color: colors.accent, fontFamily: typography.mono, fontSize: 11 }}>{statusText} · tap to return</Text>
        </View>
        <TouchableOpacity onPress={onEnd} style={[styles.end, { backgroundColor: colors.danger }]}>
          <Text style={{ color: '#fff', fontSize: 12, fontWeight: '700' }}>End</Text>
        </TouchableOpacity>
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { position: 'absolute', left: 0, right: 0, alignItems: 'center', zIndex: 50 },
  banner: {
    flexDirection: 'row', alignItems: 'center',
    width: '92%', paddingHorizontal: 14, paddingVertical: 10,
    borderRadius: 14, borderWidth: 1,
  },
  end: { paddingHorizontal: 14, paddingVertical: 7, borderRadius: 999, marginLeft: 10 },
});

// ── CallPill ────────────────────────────────────────────────────────────────
// Compact "back to call" pill that sits INSIDE a screen header (chat header
// between the name and the call buttons, main screen between the brand and
// the ONLINE chip). Tap → back to the call screen, red button → hang up.
export function resumeCall(navigation, call) {
  if (!call || !navigation) return;
  callSession.setMinimized(false);
  navigation.navigate(call.isGroup ? 'GroupCall' : 'Call', {
    contactId: call.peerId,
    type: call.type || 'audio',
    isGroup: call.isGroup || false,
  });
}

export function callIsResumable(call) {
  return !!call && call.status !== 'incoming' && call.status !== 'ended';
}

export function CallPill({ style }) {
  const { colors, typography } = useTheme();
  const { state } = useApp();
  const navigation = useNavigation();
  const call = state.call;
  const live = callIsResumable(call);
  const elapsed = useElapsed(live && call.status === 'connected' ? call.connectedAt || null : null);
  const pulse = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (!live) return undefined;
    const loop = Animated.loop(Animated.timing(pulse, {
      toValue: 1, duration: 1400, easing: Easing.out(Easing.ease), useNativeDriver: true,
    }));
    loop.start();
    return () => loop.stop();
  }, [live, pulse]);
  if (!live) return null;

  const text = call.status === 'connected' ? elapsed
    : call.status === 'calling' ? 'calling'
    : 'joining';

  return (
    <View style={[pill.wrap, style]}>
      <TouchableOpacity
        activeOpacity={0.8}
        onPress={() => resumeCall(navigation, call)}
        accessibilityLabel="Return to call"
        style={[pill.body, { borderColor: colors.accent, backgroundColor: colors.accentSubtle }]}
      >
        <View style={pill.dotWrap}>
          <Animated.View style={[pill.dotRing, { borderColor: colors.accent,
            opacity: pulse.interpolate({ inputRange: [0, 1], outputRange: [0.8, 0] }),
            transform: [{ scale: pulse.interpolate({ inputRange: [0, 1], outputRange: [0.6, 1.8] }) }] }]} />
          <View style={[pill.dot, { backgroundColor: colors.accent }]} />
        </View>
        <Text numberOfLines={1} style={{ color: colors.accent, fontFamily: typography.mono, fontSize: 11, fontWeight: '600' }}>{text}</Text>
      </TouchableOpacity>
      <TouchableOpacity
        onPress={() => callSession.hangup()}
        accessibilityLabel="End call"
        hitSlop={{ top: 8, bottom: 8, left: 4, right: 8 }}
        style={[pill.end, { backgroundColor: colors.danger }]}
      >
        <PhoneOffIcon size={13} color="#fff" />
      </TouchableOpacity>
    </View>
  );
}

const pill = StyleSheet.create({
  wrap: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  body: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
    height: 26, paddingLeft: 8, paddingRight: 10, borderRadius: 13, borderWidth: 1,
  },
  dotWrap: { width: 8, height: 8, alignItems: 'center', justifyContent: 'center' },
  dot: { width: 6, height: 6, borderRadius: 3 },
  dotRing: { position: 'absolute', width: 8, height: 8, borderRadius: 4, borderWidth: 1 },
  end: { width: 26, height: 26, borderRadius: 13, alignItems: 'center', justifyContent: 'center' },
});
