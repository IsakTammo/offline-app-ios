/**
 * MessageActions — the overlay shown when a message is tapped or held.
 *
 * The chat dims, the message is lifted out where it sat, a row of quick
 * reactions springs in above it and the actions (reply, copy, …) open below.
 * "+" swaps the actions for the full emoji grid. Tapping the reaction you
 * already gave removes it.
 */
import React, { useEffect, useRef, useState } from 'react';
import { View, Text, Pressable, Animated, Dimensions, StyleSheet, ScrollView, Easing } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Modal } from './AppLock';
import { EMOJIS, QUICK_REACTIONS } from '../utils/constants';
import { LOCKED_LABEL, timeLocked } from '../utils/format';
import { ImageIcon, LockIcon, MicIcon, VideoIcon } from './Icons';

const PILL_H = 52;
const ROW_H = 46;
const GAP = 10;
const MENU_W = 230;

// What a message without text is called while it is lifted out.
function mediaLabel(m, isMine) {
  if (!isMine && timeLocked(m)) return { Icon: LockIcon, label: LOCKED_LABEL };
  if (m.type === 'video') return { Icon: VideoIcon, label: 'Video' };
  if (m.image && !m.text) return { Icon: ImageIcon, label: 'Photo' };
  if (m.type === 'voice') return { Icon: MicIcon, label: 'Voice message' };
  return null;
}

export default function MessageActions({ visible, message, anchor, isMine, myReaction, onReact, actions = [], onClose, colors, typography }) {
  const insets = useSafeAreaInsets();
  const [grid, setGrid] = useState(false);
  const fade = useRef(new Animated.Value(0)).current;
  const pop = useRef(new Animated.Value(0)).current;
  const emojiAnims = useRef(QUICK_REACTIONS.map(() => new Animated.Value(0))).current;

  useEffect(() => {
    if (!visible) return;
    setGrid(false);
    fade.setValue(0); pop.setValue(0);
    emojiAnims.forEach((a) => a.setValue(0));
    Animated.parallel([
      Animated.timing(fade, { toValue: 1, duration: 160, easing: Easing.out(Easing.quad), useNativeDriver: true }),
      Animated.spring(pop, { toValue: 1, friction: 7, tension: 140, useNativeDriver: true }),
      Animated.stagger(28, emojiAnims.map((a) => Animated.spring(a, { toValue: 1, friction: 5, tension: 180, useNativeDriver: true }))),
    ]).start();
  }, [visible, fade, pop, emojiAnims]);

  if (!visible || !message) return null;

  const win = Dimensions.get('window');
  const top = insets.top + 8;
  const bottom = win.height - insets.bottom - 8;
  const a = anchor || { x: 16, y: win.height / 3, width: win.width * 0.6, height: 44 };
  const bubbleH = Math.min(a.height, 220);
  const menuH = grid ? 260 : actions.length * ROW_H + 8;

  // Where the lifted bubble sits: where it was, nudged so the pill fits above
  // and the menu below.
  let y = a.y;
  if (y - PILL_H - GAP < top) y = top + PILL_H + GAP;
  if (y + bubbleH + GAP + menuH > bottom) y = Math.max(top + PILL_H + GAP, bottom - menuH - GAP - bubbleH);
  const side = isMine ? { right: Math.max(8, win.width - (a.x + a.width)) } : { left: Math.max(8, a.x) };
  const bubbleW = Math.min(a.width, win.width * 0.8);
  const media = mediaLabel(message, isMine);
  const textStyle = { fontFamily: typography.mono, fontSize: 14, lineHeight: 20 };

  const bubbleBg = isMine ? colors.accent : colors.bg3;
  const textColor = isMine ? '#041006' : colors.fg;
  const scale = pop.interpolate({ inputRange: [0, 1], outputRange: [0.92, 1] });

  const close = () => {
    Animated.timing(fade, { toValue: 0, duration: 120, useNativeDriver: true }).start(() => onClose && onClose());
  };
  const react = (e) => { onReact && onReact(e === myReaction ? '' : e); close(); };
  const run = (fn) => { close(); setTimeout(() => fn && fn(), 160); };

  return (
    <Modal transparent visible animationType="none" onRequestClose={close} statusBarTranslucent>
      <Animated.View style={[StyleSheet.absoluteFill, { opacity: fade }]}>
        <Pressable style={[StyleSheet.absoluteFill, { backgroundColor: 'rgba(0,0,0,0.72)' }]} onPress={close} />

        {/* Quick reactions */}
        <Animated.View
          style={[st.pill, side, {
            top: y - PILL_H - GAP,
            backgroundColor: colors.bg2,
            borderColor: colors.lineStrong,
            transform: [{ scale }],
          }]}
        >
          {QUICK_REACTIONS.map((e, i) => {
            const on = e === myReaction;
            return (
              <Animated.View key={e} style={{ transform: [{ scale: emojiAnims[i] }] }}>
                <Pressable
                  onPress={() => react(e)}
                  hitSlop={4}
                  style={({ pressed }) => [st.emojiBtn, on && { backgroundColor: colors.accentSubtle, borderColor: colors.accent }, pressed && { transform: [{ scale: 1.25 }] }]}
                >
                  <Text style={st.emoji}>{e}</Text>
                </Pressable>
              </Animated.View>
            );
          })}
          <Pressable onPress={() => setGrid((g) => !g)} style={[st.plus, { backgroundColor: colors.bg3 }]} hitSlop={4}>
            <Text style={{ color: colors.fgDim, fontSize: 20, lineHeight: 22, fontFamily: typography.mono }}>{grid ? '×' : '+'}</Text>
          </Pressable>
        </Animated.View>

        {/* The message, lifted */}
        <Animated.View
          pointerEvents="none"
          style={[st.bubble, side, {
            top: y,
            maxWidth: media ? win.width * 0.8 : bubbleW + 4,
            // Cover the voice bubble it stands for.
            ...(message.type === 'voice' ? { minWidth: bubbleW, minHeight: bubbleH, justifyContent: 'center' } : {}),
            maxHeight: bubbleH + 4,
            backgroundColor: bubbleBg,
            borderColor: isMine ? 'transparent' : colors.line,
            transform: [{ scale }],
          }, isMine ? { borderBottomRightRadius: 4 } : { borderBottomLeftRadius: 4 }]}
        >
          {media ? (
            <View style={st.media}>
              <media.Icon size={16} color={textColor} />
              <Text numberOfLines={1} style={[textStyle, { color: textColor, marginLeft: 9 }]}>{media.label}</Text>
            </View>
          ) : (
            <Text numberOfLines={8} style={[textStyle, { color: textColor }]}>{message.text || ''}</Text>
          )}
        </Animated.View>

        {/* Actions or the full emoji grid */}
        <Animated.View
          style={[st.menu, side, {
            top: y + Math.min(bubbleH, 220) + GAP,
            width: grid ? win.width - 16 : MENU_W,
            backgroundColor: colors.bg2,
            borderColor: colors.lineStrong,
            transform: [{ scale }],
          }, grid && { left: 8, right: undefined }]}
        >
          {grid ? (
            <ScrollView style={{ maxHeight: 250 }} contentContainerStyle={st.grid}>
              {EMOJIS.map((e, i) => (
                <Pressable key={e + i} onPress={() => react(e)} style={({ pressed }) => [st.gridCell, (pressed || e === myReaction) && { backgroundColor: colors.accentSubtle }]}>
                  <Text style={{ fontSize: 26 }}>{e}</Text>
                </Pressable>
              ))}
            </ScrollView>
          ) : (
            actions.map((o, i) => {
              const Icon = o.Icon;
              const col = o.destructive ? colors.danger : colors.fg;
              return (
                <Pressable
                  key={o.label}
                  onPress={() => run(o.onPress)}
                  style={({ pressed }) => [st.row, i > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.line }, pressed && { backgroundColor: colors.accentSubtle }]}
                >
                  <Text style={{ color: col, fontFamily: typography.mono, fontSize: 14, flex: 1 }}>{o.label}</Text>
                  {Icon ? <Icon size={16} color={col} /> : null}
                </Pressable>
              );
            })
          )}
        </Animated.View>
      </Animated.View>
    </Modal>
  );
}

/** Reaction summary under a bubble: up to 3 emojis + total, ours highlighted. */
export function ReactionChips({ reactions, myId, isMine, onPress, colors, typography }) {
  const list = (reactions || []).filter((r) => (r.users || []).length > 0 || r.count > 0);
  if (!list.length) return null;
  const total = list.reduce((n, r) => n + ((r.users && r.users.length) || r.count || 0), 0);
  const mine = list.some((r) => (r.users || []).includes(myId));
  return (
    <Pressable
      onPress={onPress}
      hitSlop={6}
      style={[st.chips, {
        alignSelf: isMine ? 'flex-end' : 'flex-start',
        backgroundColor: colors.bg2,
        borderColor: mine ? colors.accent : colors.lineStrong,
      }, isMine ? { marginRight: 10 } : { marginLeft: 10 }]}
    >
      {list.slice(0, 3).map((r) => <Text key={r.emoji} style={st.chipEmoji}>{r.emoji}</Text>)}
      {total > 1 ? <Text style={{ color: colors.fgDim, fontFamily: typography.mono, fontSize: 11, marginLeft: 3 }}>{total}</Text> : null}
    </Pressable>
  );
}

const st = StyleSheet.create({
  pill: {
    position: 'absolute', height: PILL_H, flexDirection: 'row', alignItems: 'center',
    paddingHorizontal: 6, borderRadius: PILL_H / 2, borderWidth: 1,
    shadowColor: '#000', shadowOpacity: 0.45, shadowRadius: 16, shadowOffset: { width: 0, height: 6 },
  },
  emojiBtn: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: 'transparent' },
  emoji: { fontSize: 26 },
  plus: { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center', marginLeft: 4 },
  bubble: {
    position: 'absolute', paddingHorizontal: 13, paddingVertical: 9, borderRadius: 16, borderWidth: 1, overflow: 'hidden',
    shadowColor: '#000', shadowOpacity: 0.5, shadowRadius: 20, shadowOffset: { width: 0, height: 8 },
  },
  media: { flexDirection: 'row', alignItems: 'center' },
  menu: {
    position: 'absolute', borderRadius: 14, borderWidth: 1, overflow: 'hidden', paddingVertical: 4,
    shadowColor: '#000', shadowOpacity: 0.45, shadowRadius: 18, shadowOffset: { width: 0, height: 8 },
  },
  row: { height: ROW_H, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', padding: 6 },
  gridCell: { width: '12.5%', aspectRatio: 1, alignItems: 'center', justifyContent: 'center', borderRadius: 10 },
  chips: {
    flexDirection: 'row', alignItems: 'center', marginTop: -7, paddingHorizontal: 6, paddingVertical: 2,
    borderRadius: 12, borderWidth: 1, zIndex: 2,
  },
  chipEmoji: { fontSize: 14, marginHorizontal: 1 },
});
