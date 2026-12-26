// Preview of a picked photo or video before it is sent. Picking something
// from the camera roll no longer sends it at once: a wrong tap is undone with
// Cancel, and nothing leaves the phone until you press Send.
//
// The picture is never made see-through, not even while the preview opens: if
// an animation does not run, one still sees what one is about to send.
import React, { useEffect, useRef, useState } from 'react';
import { View, Text, Image, Pressable, StyleSheet, Animated, Easing, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../theme';
import { SendIcon, VideoIcon, ImageIcon } from './Icons';
import { Modal } from './AppLock';
import { playVideoFile, videoStill } from '../native/CallKitModule';

function fmtDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}
function fmtSize(bytes) {
  const b = Number(bytes) || 0;
  if (!b) return '';
  return b >= 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB';
}

export default function MediaPreview({ asset, toName, onCancel, onSend, onPickAgain }) {
  const { colors, typography } = useTheme();
  const insets = useSafeAreaInsets();
  const win = useWindowDimensions();
  const rise = useRef(new Animated.Value(0)).current;
  const [noFile, setNoFile] = useState(null); // the asset whose own file can't be shown
  const [still, setStill] = useState(null);   // { of, uri }: a picture out of the video
  const isVideo = !!asset && String(asset.type || '').startsWith('video');

  useEffect(() => {
    if (!asset) return;
    rise.setValue(0);
    Animated.timing(rise, { toValue: 1, duration: 220, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start();
  }, [asset, rise]);

  useEffect(() => {
    if (!isVideo || !asset.uri) return undefined;
    let gone = false;
    videoStill(asset.uri).then((uri) => { if (!gone && uri) setStill({ of: asset, uri }); });
    return () => { gone = true; setStill(null); };
  }, [asset, isVideo]);

  if (!asset) return null;
  const w = Number(asset.width) || 3;
  const h = Number(asset.height) || 4;
  const maxW = Math.max(200, win.width - 32);
  const maxH = Math.max(200, win.height - insets.top - insets.bottom - 220);
  const scale = Math.min(maxW / w, maxH / h);
  const box = { width: Math.round(w * scale), height: Math.round(h * scale) };
  const copy = !isVideo && asset.base64 ? `data:${asset.type || 'image/jpeg'};base64,${asset.base64}` : null;
  const photoUri = asset.full && noFile !== asset ? 'file://' + asset.full.path : copy || asset.uri;

  return (
    <Modal visible transparent animationType="fade" onRequestClose={onCancel} statusBarTranslucent>
      <View style={[st.root, { paddingTop: insets.top + 8, paddingBottom: insets.bottom + 12 }]}>
        <View style={st.top}>
          <Pressable onPress={onCancel} hitSlop={12} style={[st.pill, { borderColor: 'rgba(255,255,255,0.18)' }]}>
            <Text style={{ color: '#fff', fontFamily: typography.bold, fontSize: 14 }}>Cancel</Text>
          </Pressable>
          <Text numberOfLines={1} style={[st.to, { fontFamily: typography.mono }]}>
            {toName ? 'To ' + toName : ''}
          </Text>
          <Pressable onPress={onPickAgain} hitSlop={12} style={[st.pill, { borderColor: 'rgba(255,255,255,0.18)' }]}>
            <Text style={{ color: '#fff', fontFamily: typography.mono, fontSize: 13 }}>Change</Text>
          </Pressable>
        </View>

        <Animated.View style={[st.center, { transform: [{ scale: rise.interpolate({ inputRange: [0, 1], outputRange: [0.96, 1] }) }] }]}>
          {isVideo ? (
            <Pressable onPress={() => asset.uri && playVideoFile(asset.uri)} style={[st.video, box, { borderColor: colors.lineStrong }]}>
              {still && still.of === asset ? (
                <>
                  <Image source={{ uri: still.uri }} style={StyleSheet.absoluteFill} resizeMode="contain" />
                  <View style={[StyleSheet.absoluteFill, st.dim]} />
                </>
              ) : null}
              <View style={[st.play, { borderColor: 'rgba(255,255,255,0.9)' }]}>
                <View style={st.triangle} />
              </View>
              <Text style={[st.tapHint, { fontFamily: typography.mono }]}>Tap to watch before sending</Text>
              <View style={st.badge}>
                <VideoIcon size={12} color="#fff" />
                <Text style={[st.badgeText, { fontFamily: typography.mono }]}>
                  {fmtDuration(asset.duration)}{asset.fileSize ? '  ·  ' + fmtSize(asset.fileSize) : ''}
                </Text>
              </View>
            </Pressable>
          ) : (
            <Image source={{ uri: photoUri }} onError={() => setNoFile(asset)} style={[st.photo, box]} resizeMode="contain" />
          )}
        </Animated.View>

        <View style={st.bottom}>
          <View style={st.kind}>
            {isVideo ? <VideoIcon size={14} color="rgba(255,255,255,0.6)" /> : <ImageIcon size={14} color="rgba(255,255,255,0.6)" />}
            <Text style={[st.kindText, { fontFamily: typography.mono }]}>
              {isVideo ? 'Video' : 'Photo'} · end-to-end encrypted
            </Text>
          </View>
          <Pressable
            onPress={onSend}
            style={({ pressed }) => [st.send, { backgroundColor: colors.accent, opacity: pressed ? 0.8 : 1 }]}
            accessibilityLabel="Send"
          >
            <Text style={{ color: colors.bg, fontFamily: typography.bold, fontSize: 15, marginRight: 8 }}>Send</Text>
            <SendIcon size={18} color={colors.bg} />
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const st = StyleSheet.create({
  root: { flex: 1, backgroundColor: 'rgba(0,0,0,0.94)' },
  top: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 14, height: 48 },
  pill: { borderWidth: 1, borderRadius: 18, paddingHorizontal: 14, paddingVertical: 7 },
  to: { flex: 1, textAlign: 'center', color: 'rgba(255,255,255,0.7)', fontSize: 13, marginHorizontal: 8 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  photo: { borderRadius: 14 },
  video: { borderRadius: 14, borderWidth: 1, backgroundColor: '#0d110d', alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  dim: { backgroundColor: 'rgba(0,0,0,0.35)' }, // so that the words on it can be read
  play: { width: 68, height: 68, borderRadius: 34, borderWidth: 2, backgroundColor: 'rgba(0,0,0,0.5)', alignItems: 'center', justifyContent: 'center' },
  triangle: {
    width: 0, height: 0, marginLeft: 6,
    borderTopWidth: 13, borderBottomWidth: 13, borderLeftWidth: 21,
    borderTopColor: 'transparent', borderBottomColor: 'transparent', borderLeftColor: '#fff',
  },
  tapHint: { color: 'rgba(255,255,255,0.6)', fontSize: 11, marginTop: 14 },
  badge: { position: 'absolute', left: 10, bottom: 10, flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: 'rgba(0,0,0,0.6)', borderRadius: 12, paddingHorizontal: 9, paddingVertical: 4 },
  badgeText: { color: '#fff', fontSize: 11 },
  bottom: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingTop: 12 },
  kind: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 6 },
  kindText: { color: 'rgba(255,255,255,0.6)', fontSize: 12 },
  send: { flexDirection: 'row', alignItems: 'center', borderRadius: 24, paddingHorizontal: 22, paddingVertical: 13 },
});
