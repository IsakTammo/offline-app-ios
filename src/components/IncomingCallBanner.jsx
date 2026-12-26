/**
 * IncomingCallBanner — one compact row (avatar, name, round decline and
 * accept buttons) on top of any screen while a call is ringing in-app
 * (status 'incoming').
 * When the phone is locked / the app is in the background, CallKit shows the
 * system call UI instead.
 */

import React, { useEffect, useRef } from 'react';
import { View, Text, Pressable, StyleSheet, Animated, Easing } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../theme';
import { shortId } from '../utils/helpers';
import callSession from '../services/callSession';
import Avatar from './Avatar';
import { PhoneIcon, PhoneOffIcon, VideoIcon } from './Icons';

export default function IncomingCallBanner({ call, contacts }) {
  const { colors, typography } = useTheme();
  const insets = useSafeAreaInsets();
  // Appears in place (fade + small drop) — sliding in from above the screen
  // edge looked cut off under the status bar / Dynamic Island.
  const slide = useRef(new Animated.Value(0)).current;
  const visible = !!call && call.status === 'incoming';

  useEffect(() => {
    if (!visible) { slide.setValue(0); return undefined; }
    slide.setValue(0);
    Animated.timing(slide, { toValue: 1, duration: 220, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start();
    return undefined;
  }, [visible, slide]);

  if (!visible) return null;

  const caller = contacts?.[call.callerId] || {};
  const callerName = caller.name || caller.alias || shortId(call.callerId || call.peerId);
  const title = call.isGroup ? (call.groupName || 'Group') : callerName;
  const video = call.type === 'video';
  const kind = video ? 'video call' : 'voice call';
  const subtitle = call.isGroup ? `${callerName} · ${kind}` : video ? 'Video call' : 'Voice call';
  const AcceptIcon = video ? VideoIcon : PhoneIcon;

  return (
    <Animated.View
      style={[
        styles.card,
        {
          top: insets.top + 6,
          backgroundColor: colors.bg4 || colors.bg3,
          borderColor: colors.line,
          opacity: slide,
          transform: [
            { translateY: slide.interpolate({ inputRange: [0, 1], outputRange: [-10, 0] }) },
            { scale: slide.interpolate({ inputRange: [0, 1], outputRange: [0.97, 1] }) },
          ],
        },
      ]}
    >
      <Avatar name={title} id={call.isGroup ? call.groupId : call.callerId || call.peerId} size={48} isGroup={!!call.isGroup} />
      <View style={styles.info}>
        <Text numberOfLines={1} style={[styles.name, { color: colors.fg, fontFamily: typography.bold }]}>{title}</Text>
        <Text numberOfLines={1} style={[styles.sub, { color: colors.fgDim, fontFamily: typography.mono }]}>{subtitle}</Text>
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Decline call"
        hitSlop={6}
        onPress={() => callSession.declineIncoming()}
        style={({ pressed }) => [styles.btn, { backgroundColor: '#ff4d4d', opacity: pressed ? 0.75 : 1 }]}
      >
        <PhoneOffIcon size={24} color="#fff" />
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Accept ${kind}`}
        hitSlop={6}
        onPress={() => callSession.acceptIncoming()}
        style={({ pressed }) => [styles.btn, styles.accept, { opacity: pressed ? 0.75 : 1 }]}
      >
        <AcceptIcon size={21} color="#041006" />
      </Pressable>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  card: {
    position: 'absolute',
    left: 12,
    right: 12,
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    borderRadius: 28,
    paddingVertical: 12,
    paddingHorizontal: 13,
    zIndex: 1000,
    elevation: 20,
    shadowColor: '#000',
    shadowOpacity: 0.5,
    shadowRadius: 20,
    shadowOffset: { width: 0, height: 10 },
  },
  info: { flex: 1, marginHorizontal: 12 },
  name: { fontSize: 17 },
  sub: { fontSize: 12, marginTop: 3 },
  btn: { width: 48, height: 48, borderRadius: 24, alignItems: 'center', justifyContent: 'center' },
  // Always green, in every theme: that is what answering looks like.
  accept: { backgroundColor: '#2ecc4d', marginLeft: 16 },
});
