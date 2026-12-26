import React, { useState, useCallback, useMemo, useRef, useEffect } from 'react';
import {
  View,
  Text,
  TextInput,
  Pressable,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  StyleSheet,
  ActionSheetIOS,
  Alert,
  Animated,
  Image,
  Dimensions,
  Share,
  AppState,
} from 'react-native';
import Clipboard from '@react-native-clipboard/clipboard';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { launchImageLibrary } from 'react-native-image-picker';
import { useTheme } from '../theme';
import { ThemedFlatList } from '../components/ThemedScroll';
import MediaPreview from '../components/MediaPreview';
import { Modal, useLocked } from '../components/AppLock';
import { useApp } from '../state/store';
import callSession from '../services/callSession';
import { useToast } from '../components/Toast';
import Avatar from '../components/Avatar';
import { CallPill } from '../components/ActiveCallBanner';
import { setChatTop } from '../components/PipHost';
import { BackIcon, PhoneIcon, VideoIcon, TimerIcon, EmojiIcon, ImageIcon, SendIcon, MicIcon, SearchIcon, LockIcon, EditIcon, ShieldIcon, TrashIcon, BlockIcon, ReportIcon, CopyIcon, ShareIcon, SaveIcon } from '../components/Icons';
import { Sheet, PromptModal, ConfirmModal } from '../components/Dialog';
import ReportSheet, { canReport } from '../components/ReportSheet';
import MessageActions, { ReactionChips } from '../components/MessageActions';
import GroupMembersModal from '../components/GroupMembersModal';
import { applyEffect as applyVoiceFx } from '../services/voicefx';
import { encodeVoiceOpus } from '../native/CallKitModule';
import { AVEncodingOption } from 'react-native-audio-recorder-player';
import VoiceMessage, { stopAllPlayback } from '../components/VoiceMessage';
import { formatTime, formatDateDivider, timeLocked, LOCKED_LABEL } from '../utils/format';
import { shortId, extractUrls, splitLinks, fetchLinkPreview } from '../utils/helpers';
import { inviteLink, openLink } from '../services/links';
import { EMOJIS, QUICK_REACTIONS } from '../utils/constants';
import ws from '../services/websocket';
import board from '../services/board';
import { isOnline, lastSeenOf, formatLastSeen, statusHidden } from '../services/presence';
import { readyFor, readyForGroup, sendMessage, sendGroupMessage, sendTypingIndicator, sendReceipt, sendReaction as sendReactionMsg, sendGroupReaction, saveContacts, sendScreenshotNotice, sendGroupScreenshotNotice, sendGroupUpdate, sendDeleteForEveryone, sendGroupDelete } from '../services/messages';
import { addScreenshotListener, addRecordingListener } from '../services/screencapture';
import {
  sendVideo, retryVideo, mediaPath, videoReady, saveToDevice, photoUri, preparePhoto, sendPhoto, olderApps, keepVoice, voiceSource, forgetPicked, fetchMedia,
} from '../services/media';
import { isCovered, playVideoFile, uncovered } from '../native/CallKitModule';

// ============ LINK PREVIEW ============

function LinkPreview({ url, colors, typography }) {
  const [preview, setPreview] = useState(null);
  useEffect(() => {
    let cancelled = false;
    fetchLinkPreview(url).then(p => { if (!cancelled && p && p.title) setPreview(p); });
    return () => { cancelled = true; };
  }, [url]);
  if (!preview) return null;
  return (
    <Pressable
      style={[linkStyles.container, { backgroundColor: colors.bg2, borderColor: colors.line }]}
      onPress={() => openLink(url)}
    >
      <Text style={[linkStyles.title, { color: colors.fg, fontFamily: typography.mono }]} numberOfLines={2}>
        {preview.title}
      </Text>
      {preview.description ? (
        <Text style={[linkStyles.desc, { color: colors.fgDim, fontFamily: typography.mono }]} numberOfLines={2}>
          {preview.description}
        </Text>
      ) : null}
      <Text style={[linkStyles.url, { color: colors.fgFaded, fontFamily: typography.mono }]} numberOfLines={1}>
        {url.replace(/^https?:\/\//, '').slice(0, 50)}
      </Text>
    </Pressable>
  );
}

const linkStyles = StyleSheet.create({
  container: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 8,
    marginTop: 6,
  },
  title: { fontSize: 12, fontWeight: '600', marginBottom: 2 },
  desc: { fontSize: 11, lineHeight: 15, marginBottom: 2 },
  url: { fontSize: 9 },
});

// A recording is a plain file until it is sent (and next to it, the smaller
// version of it).
function removeRecording(path) {
  if (!path) return;
  const RNFS = require('react-native-fs');
  const wav = decodeURI(String(path).replace(/^file:\/\//, ''));
  for (const p of [wav, wav.replace(/\.wav$/, '.m4a')]) RNFS.unlink(p).catch(() => {});
}

// ============ IMAGE BUBBLE ============

const SAVE_LABEL = 'Save to this device';

function ImageBubble({ message, onHold, colors, typography, radii }) {
  const insets = useSafeAreaInsets();
  const uri = message.image;
  // A big photo has a file of its own next to the smaller copy in the message.
  const [noFile, setNoFile] = useState(false);
  const fullUri = noFile ? null : photoUri(message);
  const [fullscreen, setFullscreen] = useState(false);
  // Shown on the button itself: a toast would end up behind this full screen.
  const [saveLabel, setSaveLabel] = useState(SAVE_LABEL);
  const save = async () => {
    if (saveLabel !== SAVE_LABEL) return;
    setSaveLabel('Saving…');
    try { await saveToDevice(message); setSaveLabel('Saved'); } catch (e) { setSaveLabel(e.message); }
    setTimeout(() => setSaveLabel(SAVE_LABEL), 2500);
  };
  // The picture's own shape (width / height), learnt when it loads, so the
  // bubble shows the whole picture instead of a 4:3 crop.
  const [ratio, setRatio] = useState(message.w > 0 && message.h > 0 ? message.w / message.h : 0.75);
  const win = Dimensions.get('window');
  const maxW = win.width * 0.62;
  const maxH = win.height * 0.42;
  let w = maxW;
  let h = maxW / ratio;
  if (h > maxH) { h = maxH; w = maxH * ratio; }
  return (
    <>
      <Pressable
        onPress={() => { setFullscreen(true); if (message.vstate === 'waiting') fetchMedia(message.vid); }}
        onLongPress={onHold}
        delayLongPress={280}
      >
        <Image
          source={{ uri: fullUri && message.ext === 'gif' ? fullUri : uri }}
          style={{ width: w, height: h, borderRadius: radii.sm || 8, marginTop: 4, marginBottom: 2 }}
          resizeMode="cover"
          onError={() => setNoFile(true)}
          onLoad={(e) => {
            const src = e?.nativeEvent?.source;
            if (!message.blur && src && src.width > 0 && src.height > 0) setRatio(src.width / src.height);
          }}
        />
      </Pressable>
      <Modal visible={fullscreen} transparent animationType="fade" onRequestClose={() => setFullscreen(false)}>
        <Pressable
          style={{ flex: 1, backgroundColor: '#000', justifyContent: 'center', alignItems: 'center' }}
          onPress={() => setFullscreen(false)}
        >
          {/* Whole screen, whole picture (letterboxed, never cropped). */}
          <Image
            source={{ uri }}
            style={{ width: win.width, height: win.height }}
            resizeMode="contain"
          />
          {fullUri ? (
            <Image
              source={{ uri: fullUri }}
              style={{ position: 'absolute', top: 0, left: 0, width: win.width, height: win.height }}
              resizeMode="contain"
              onError={() => setNoFile(true)}
            />
          ) : null}
          <Pressable
            onPress={save}
            hitSlop={8}
            style={({ pressed }) => [saveStyles.btn, { bottom: insets.bottom + 20, opacity: pressed ? 0.7 : 1 }]}
          >
            <SaveIcon size={16} color="#fff" />
            <Text style={{ color: '#fff', fontFamily: typography.mono, fontSize: 13, marginLeft: 9 }}>{saveLabel}</Text>
          </Pressable>
        </Pressable>
      </Modal>
    </>
  );
}

const saveStyles = StyleSheet.create({
  btn: {
    position: 'absolute', flexDirection: 'row', alignItems: 'center', paddingHorizontal: 18, paddingVertical: 11,
    borderRadius: 22, borderWidth: 1, borderColor: 'rgba(255,255,255,0.22)', backgroundColor: 'rgba(0,0,0,0.65)',
  },
});

// ============ VIDEO BUBBLE ============

function fmtDur(sec) {
  const t = Math.max(0, Math.round(sec || 0));
  return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0');
}

const fmtSize = (bytes) => Math.max(1, Math.round((bytes || 0) / 1048576)) + ' MB';

function VideoBubble({ message, isMine, onHold, onRetry, colors, typography }) {
  const win = Dimensions.get('window');
  const maxW = win.width * 0.62;
  const maxH = win.height * 0.42;
  const ratio = message.w > 0 && message.h > 0 ? message.w / message.h : 16 / 9;
  let w = maxW;
  let h = maxW / ratio;
  if (h > maxH) { h = maxH; w = maxH * ratio; }
  w = Math.max(w, 150); h = Math.max(h, 110);
  const st = message.vstate;
  const ready = videoReady(message, isMine);
  const busy = st === 'preparing' || st === 'sending' || st === 'downloading';
  const pct = Math.round((message.progress || 0) * 100);
  const label = st === 'preparing' ? 'Preparing…'
    : st === 'sending' ? 'Sending ' + pct + '%'
    : st === 'downloading' ? (pct > 0 ? 'Downloading ' + pct + '%' : 'Waiting for video…')
    : st === 'waiting' ? fmtSize(message.size) + ' · tap to download'
    : st === 'failed' ? (isMine ? 'Not sent · tap to retry' : "Couldn't download")
    : st === 'gone' ? 'Not sent'
    : null;
  const onPress = () => {
    if (ready && !(isMine && st === 'failed')) playVideoFile(mediaPath(message.vfile));
    else if (isMine && st === 'failed' && onRetry) onRetry(message);
    else if (!isMine && (st === 'waiting' || st === 'failed')) fetchMedia(message.vid);
  };
  return (
    <Pressable onPress={onPress} onLongPress={onHold} delayLongPress={280} style={{ marginTop: 4, marginBottom: 2 }}>
      <View style={{ width: w, height: h, borderRadius: 10, overflow: 'hidden', backgroundColor: '#000' }}>
        {message.thumb || message.tiny ? (
          <Image source={{ uri: message.thumb ? 'data:image/jpeg;base64,' + message.thumb : message.tiny }} style={{ width: w, height: h, opacity: ready ? 1 : 0.55 }} resizeMode="cover" />
        ) : null}
        <View style={[StyleSheet.absoluteFill, { alignItems: 'center', justifyContent: 'center' }]}>
          <View style={vidStyles.playCircle}>
            {busy ? (
              <Text style={{ color: '#fff', fontFamily: typography.bold, fontSize: 13 }}>{st === 'preparing' ? '…' : pct + '%'}</Text>
            ) : st === 'waiting' ? (
              <SaveIcon size={22} color="#fff" />
            ) : st === 'failed' || st === 'gone' ? (
              <Text style={{ color: '#fff', fontSize: 20, fontFamily: typography.bold }}>{isMine ? '↻' : '!'}</Text>
            ) : (
              <Text style={{ color: '#fff', fontSize: 20, marginLeft: 3 }}>{'\u25B6\uFE0E'}</Text>
            )}
          </View>
        </View>
        {busy ? (
          <View style={[vidStyles.barTrack]}>
            <View style={[vidStyles.barFill, { width: Math.max(4, pct) + '%', backgroundColor: colors.accent }]} />
          </View>
        ) : null}
        <View style={vidStyles.badge}>
          <VideoIcon size={11} color="#fff" />
          <Text style={{ color: '#fff', fontFamily: typography.mono, fontSize: 11, marginLeft: 4 }}>{fmtDur(message.duration)}</Text>
        </View>
      </View>
      {label ? (
        <Text style={{ color: isMine ? 'rgba(4,16,6,0.7)' : colors.fgDim, fontFamily: typography.mono, fontSize: 11, marginTop: 4 }}>{label}</Text>
      ) : null}
    </Pressable>
  );
}

const vidStyles = StyleSheet.create({
  playCircle: {
    width: 54, height: 54, borderRadius: 27, alignItems: 'center', justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,0.55)', borderWidth: 1.5, borderColor: 'rgba(255,255,255,0.85)',
  },
  barTrack: { position: 'absolute', left: 10, right: 10, bottom: 30, height: 3, borderRadius: 2, backgroundColor: 'rgba(255,255,255,0.25)', overflow: 'hidden' },
  barFill: { height: 3, borderRadius: 2 },
  badge: {
    position: 'absolute', left: 8, bottom: 8, flexDirection: 'row', alignItems: 'center',
    paddingHorizontal: 7, paddingVertical: 3, borderRadius: 10, backgroundColor: 'rgba(0,0,0,0.6)',
  },
});

// ============ MESSAGE BUBBLE ============

// Human countdown until a time-locked message opens (mirrors the web app).
function lockCountdown(unlockAt) {
  const s = Math.ceil((unlockAt - Date.now()) / 1000);
  if (s <= 0) return 'now';
  if (s < 60) return s + 's';
  if (s < 3600) return Math.ceil(s / 60) + 'm';
  if (s < 86400) return Math.floor(s / 3600) + 'h ' + Math.ceil((s % 3600) / 60) + 'm';
  return Math.ceil(s / 86400) + 'd';
}

function MessageBubble({ message, isMine, contact, myId, onLongPress, onVideoRetry, showPreviews, searchHighlight, searchActive, colors, typography, spacing, radii }) {
  const bubbleRef = useRef(null);
  // Tap or hold: lift the message out and show reactions + actions.
  const open = () => {
    const node = bubbleRef.current;
    if (node && node.measureInWindow) node.measureInWindow((x, y, width, height) => onLongPress(message, { x, y, width, height }));
    else onLongPress(message, null);
  };
  // Time-locked: the recipient can't read it until unlockAt passes. Tick every
  // second while locked so the countdown updates and it auto-opens.
  const [, forceTick] = useState(0);
  const locked = !isMine && timeLocked(message, myId);
  useEffect(() => {
    if (!locked) return undefined;
    const t = setInterval(() => forceTick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, [locked, message.unlockAt]);

  const bubbleBg = isMine ? colors.accent : colors.bg3;
  const textColor = isMine ? '#041006' : colors.fg;
  const timeColor = isMine ? 'rgba(4,16,6,0.5)' : colors.fgFaded;
  const highlightBorder = searchHighlight ? { borderWidth: 1.5, borderColor: searchActive ? colors.accent : 'rgba(46,204,77,0.4)' } : {};
  const highlightBg = searchActive ? { backgroundColor: 'rgba(46,204,77,0.12)' } : {};

  return (
    <Pressable
      onPress={locked ? undefined : open}
      onLongPress={open}
      delayLongPress={280}
      style={[
        bubbleStyles.wrap,
        { alignSelf: isMine ? 'flex-end' : 'flex-start' },
        highlightBg,
        highlightBorder,
        searchHighlight && { borderRadius: 18, paddingHorizontal: 2, paddingVertical: 1 },
      ]}
    >
      {/* Reply reference */}
      {message.replyTo ? (
        <View style={[bubbleStyles.replyBar, { borderLeftColor: colors.accent, backgroundColor: colors.accentSubtle }]}>
          <Text style={[bubbleStyles.replyText, { color: colors.fgDim, fontFamily: typography.mono }]} numberOfLines={1}>
            {message.replyTo.text || 'message'}
          </Text>
        </View>
      ) : null}

      <View
        ref={bubbleRef}
        collapsable={false}
        style={[
          bubbleStyles.bubble,
          {
            backgroundColor: bubbleBg,
            borderRadius: 16,
            maxWidth: '78%',
            borderWidth: isMine ? 0 : 1,
            borderColor: isMine ? undefined : colors.line,
          },
          isMine
            ? { borderBottomRightRadius: 4 }
            : { borderBottomLeftRadius: 4 },
        ]}
      >
        {/* Group sender name */}
        {!isMine && contact && contact.isGroup && message.senderName ? (
          <Text style={[bubbleStyles.senderName, { color: colors.accent, fontFamily: typography.mono }]}>
            {message.senderName}
          </Text>
        ) : null}

        {locked ? (
          <View style={bubbleStyles.lockedRow}>
            <LockIcon size={22} color={colors.accent} />
            <View style={{ marginLeft: 10 }}>
              <Text style={[bubbleStyles.text, { color: colors.fg, fontFamily: typography.mono }]}>{LOCKED_LABEL}</Text>
              <Text style={{ color: colors.fgDim, fontFamily: typography.mono, fontSize: 11, marginTop: 2, letterSpacing: 0.5 }}>
                Opens in {lockCountdown(message.unlockAt)}
              </Text>
            </View>
          </View>
        ) : (
          <>
            {message.text ? (
              <Text style={[bubbleStyles.text, { color: textColor, fontFamily: typography.mono }]}>
                {splitLinks(message.text).map((part, i) => (part.url ? (
                  <Text key={i} style={bubbleStyles.link} onPress={() => openLink(part.url)} onLongPress={open}>
                    {part.text}
                  </Text>
                ) : part.text))}
              </Text>
            ) : null}

            {/* Only for links we sent: fetching a link someone sent us would
                show the owner of that page our IP address without a tap. */}
            {showPreviews && isMine && message.text && extractUrls(message.text).length > 0 ? (
              <LinkPreview url={extractUrls(message.text)[0]} colors={colors} typography={typography} />
            ) : null}

            {message.image ? (
              <ImageBubble message={message} onHold={open} colors={colors} typography={typography} radii={radii} />
            ) : null}

            {message.type === 'video' ? (
              <VideoBubble message={message} isMine={isMine} onHold={open} onRetry={onVideoRetry} colors={colors} typography={typography} />
            ) : null}

            {message.type === 'voice' ? (
              <VoiceMessage
                audio={voiceSource(message)}
                duration={message.duration}
                messageId={message.id}
                isMine={isMine}
                colors={colors}
                typography={typography}
              />
            ) : null}
          </>
        )}

        <View style={[bubbleStyles.meta, { justifyContent: isMine ? 'flex-end' : 'flex-start' }]}>
          {message.unlockAt ? (
            <View style={{ marginRight: 4 }}><LockIcon size={10} color={timeColor} /></View>
          ) : null}
          {message.disappearing ? (
            <View style={bubbleStyles.disappearIcon}>
              <TimerIcon size={9} color={timeColor} />
            </View>
          ) : null}
          <Text style={[bubbleStyles.time, { color: timeColor, fontFamily: typography.mono, opacity: isMine ? 1 : 0.65 }]}>
            {formatTime(message.ts)}
          </Text>
          {isMine && message.status ? (
            <Text style={[bubbleStyles.status, {
              color: message.status === 'read' ? colors.info : timeColor,
              fontFamily: typography.mono,
            }]}>
              {message.status === 'sent' ? '✓' : message.status === 'delivered' ? '✓✓' : message.status === 'read' ? '✓✓' : ''}
            </Text>
          ) : null}
        </View>
      </View>

      <ReactionChips
        reactions={message.reactions}
        myId={myId}
        isMine={isMine}
        onPress={open}
        colors={colors}
        typography={typography}
      />
    </Pressable>
  );
}

const bubbleStyles = StyleSheet.create({
  wrap: {
    marginVertical: 1,
    maxWidth: '100%',
  },
  bubble: {
    paddingHorizontal: 13,
    paddingVertical: 9,
    minWidth: 60,
  },
  senderName: {
    fontSize: 11,
    fontWeight: '600',
    marginBottom: 2,
  },
  link: { textDecorationLine: 'underline' },
  text: {
    fontSize: 14,
    lineHeight: 20,
  },
  imagePlaceholder: {
    width: 200,
    height: 150,
    alignItems: 'center',
    justifyContent: 'center',
  },
  meta: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 3,
    gap: 4,
  },
  time: {
    fontSize: 9,
    letterSpacing: 0.45,
  },
  status: {
    fontSize: 9,
  },
  disappearIcon: {
    marginRight: 2,
  },
  lockedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 2,
  },
  replyBar: {
    borderLeftWidth: 2,
    paddingHorizontal: 8,
    paddingVertical: 4,
    marginBottom: 4,
    borderRadius: 4,
  },
  replyText: {
    fontSize: 11,
  },
  reactions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    marginTop: -4,
    gap: 4,
  },
  reactionChip: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 10,
    borderWidth: 1,
  },
  reactionEmoji: {
    fontSize: 13,
  },
  reactionCount: {
    fontSize: 9,
    marginLeft: 2,
  },
});

// ============ DATE DIVIDER ============

function DateDivider({ timestamp, colors, typography }) {
  return (
    <View style={dividerStyles.container}>
      <View style={[dividerStyles.line, { backgroundColor: colors.line }]} />
      <Text style={[dividerStyles.text, { color: colors.fgFaded, fontFamily: typography.mono }]}>
        {formatDateDivider(timestamp)}
      </Text>
      <View style={[dividerStyles.line, { backgroundColor: colors.line }]} />
    </View>
  );
}

const dividerStyles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 12,
    paddingHorizontal: 16,
  },
  line: {
    flex: 1,
    height: StyleSheet.hairlineWidth,
  },
  text: {
    fontSize: 10,
    marginHorizontal: 12,
    textTransform: 'lowercase',
  },
});

// ============ TYPING INDICATOR ============

function TypingIndicator({ colors, typography }) {
  const dot1 = useRef(new Animated.Value(0)).current;
  const dot2 = useRef(new Animated.Value(0)).current;
  const dot3 = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    const animate = (dot, delay) =>
      Animated.loop(
        Animated.sequence([
          Animated.delay(delay),
          Animated.timing(dot, { toValue: 1, duration: 300, useNativeDriver: true }),
          Animated.timing(dot, { toValue: 0, duration: 300, useNativeDriver: true }),
        ])
      );
    const a1 = animate(dot1, 0);
    const a2 = animate(dot2, 150);
    const a3 = animate(dot3, 300);
    a1.start();
    a2.start();
    a3.start();
    return () => { a1.stop(); a2.stop(); a3.stop(); };
  }, [dot1, dot2, dot3]);

  const dotStyle = (anim) => ({
    width: 5,
    height: 5,
    borderRadius: 2.5,
    backgroundColor: colors.fgDim,
    marginHorizontal: 2,
    opacity: anim.interpolate({ inputRange: [0, 1], outputRange: [0.3, 1] }),
    transform: [{ translateY: anim.interpolate({ inputRange: [0, 1], outputRange: [0, -3] }) }],
  });

  return (
    <View style={typingStyles.container}>
      <View style={[typingStyles.bubble, { backgroundColor: colors.bg3, borderRadius: 12 }]}>
        <Animated.View style={dotStyle(dot1)} />
        <Animated.View style={dotStyle(dot2)} />
        <Animated.View style={dotStyle(dot3)} />
      </View>
    </View>
  );
}

const typingStyles = StyleSheet.create({
  container: {
    alignSelf: 'flex-start',
    marginVertical: 4,
  },
  bubble: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
});

// ============ EMOJI PICKER ============

function EmojiPicker({ visible, onSelect, onClose, colors, typography, radii }) {
  if (!visible) return null;
  return (
    <View style={[emojiStyles.container, { backgroundColor: colors.bg2, borderColor: colors.lineStrong, borderRadius: radii.md }]}>
      <View style={emojiStyles.header}>
        <Text style={[emojiStyles.title, { color: colors.fgDim, fontFamily: typography.mono }]}>
          Emoji
        </Text>
        <Pressable onPress={onClose}>
          <Text style={{ color: colors.fgDim, fontSize: 18 }}>{'×'}</Text>
        </Pressable>
      </View>
      <FlatList
        data={EMOJIS}
        numColumns={8}
        keyExtractor={(item, i) => item + i}
        renderItem={({ item }) => (
          <Pressable style={emojiStyles.cell} onPress={() => onSelect(item)}>
            <Text style={emojiStyles.emoji}>{item}</Text>
          </Pressable>
        )}
        style={emojiStyles.grid}
      />
    </View>
  );
}

const emojiStyles = StyleSheet.create({
  container: {
    position: 'absolute',
    bottom: 60,
    left: 8,
    right: 8,
    maxHeight: 280,
    borderWidth: 1,
    overflow: 'hidden',
    zIndex: 20,
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  title: {
    fontSize: 13,
  },
  grid: {
    paddingHorizontal: 4,
    paddingBottom: 8,
  },
  cell: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 6,
  },
  emoji: {
    fontSize: 24,
  },
});

// ============ PRESENCE ============

// Call log entries render as centred system lines, like the screenshot
// notice: "You called · voice call · 2:14", "Missed video call · 20:49".
function callLogText(m, mine) {
  const kind = m.video ? 'video call' : 'voice call';
  if (m.type === 'missed-call') return m.text || ('Missed ' + kind);
  const d = Math.max(0, Math.round(m.duration || 0));
  const dur = m.answered && d ? ' · ' + Math.floor(d / 60) + ':' + String(d % 60).padStart(2, '0') : '';
  const isGroup = /group/i.test(m.text || '');
  const what = isGroup ? 'group ' + kind : kind;
  if (m.dir === 'in' || (!m.dir && !mine)) return (m.answered === false ? 'Missed ' : 'Incoming ') + what + dur;
  return (m.answered === false ? 'You called · no answer · ' : 'You called · ') + what + dur;
}

// ============ MAIN CHAT SCREEN ============

export default function ChatScreen({ route, navigation }) {
  const { theme } = useTheme();
  const { colors, typography, spacing, radii } = theme;
  const { state, actions } = useApp();
  const toast = useToast();
  const locked = useLocked();
  const insets = useSafeAreaInsets();

  const contactId = route?.params?.contactId || state.activeContact;
  const isGroup = route?.params?.isGroup || false;
  const contact = isGroup
    ? (state.groups[contactId] || {})
    : (state.contacts[contactId] || {});

  const contactName = contact.name || contact.alias || shortId(contactId);
  const messages = contact.messages || [];

  const [text, setText] = useState('');
  const [lockMs, setLockMs] = useState(0); // unlock timestamp for the NEXT message (0 = off)
  const [emojiPickerVisible, setEmojiPickerVisible] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [recording, setRecording] = useState(false);
  const [recDuration, setRecDuration] = useState(0);
  const [searchVisible, setSearchVisible] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchIndex, setSearchIndex] = useState(0);
  const [menuVisible, setMenuVisible] = useState(false);
  const [renameVisible, setRenameVisible] = useState(false);
  const [membersVisible, setMembersVisible] = useState(false);
  const [confirmCfg, setConfirmCfg] = useState(null); // { title, message, confirmLabel, onConfirm }
  const [pickedMedia, setPickedMedia] = useState(null); // photo/video waiting for Send
  const [reporting, setReporting] = useState(false);
  const [sheetCfg, setSheetCfg] = useState(null); // { title, options:[{label,onPress,destructive}] }
  const [voiceFx, setVoiceFx] = useState('none'); // none | deep | robot (baked into voice notes)

  const recorderRef = useRef(null);
  const recTimerRef = useRef(null);
  const recStartRef = useRef(0);
  const stateRef = useRef(state);
  useEffect(() => { stateRef.current = state; });

  useEffect(() => { if (!isGroup) board.watch(contactId); return () => board.watch(null); }, [isGroup, contactId]);
  useEffect(() => {
    if (!contactId) return;
    if (isGroup) readyForGroup(contactId); else readyFor(contactId, stateRef.current.contacts[contactId]);
  }, [isGroup, contactId]);
  const saveCb = useCallback((c) => saveContacts(c || stateRef.current.contacts), []);

  const replyTo = state.replyTo;
  const flatListRef = useRef(null);

  // This chat is "open" while focused: incoming messages for it are marked
  // read on arrival (useAppBoot) instead of bumping the unread badge.
  useEffect(() => {
    if (!contactId) return undefined;
    actions.setActiveContact(contactId);
    const unsubs = [];
    if (navigation && navigation.addListener) {
      unsubs.push(navigation.addListener('focus', () => actions.setActiveContact(contactId)));
      unsubs.push(navigation.addListener('blur', () => {
        if (stateRef.current.activeContact === contactId) actions.setActiveContact(null);
      }));
    }
    return () => {
      unsubs.forEach((u) => { try { u(); } catch (e) {} });
      if (stateRef.current.activeContact === contactId) actions.setActiveContact(null);
    };
  }, [contactId]);

  // Clear the badge and send read receipts for anything not yet read —
  // on open and whenever new messages arrive while the chat is open.
  const readSentRef = useRef(new Set());
  const [frontTick, setFrontTick] = useState(0);
  useEffect(() => {
    const sub = AppState.addEventListener('change', (st) => { if (st === 'active') setFrontTick((n) => n + 1); });
    return () => sub.remove();
  }, []);
  useEffect(() => {
    if (!contactId) return;
    // A chat left open behind a locked phone or the passcode has not been read.
    if (locked || AppState.currentState !== 'active') return;
    actions.markSeen(contactId, isGroup); // starts disappearing timers
    if (contact.unread > 0) {
      if (isGroup) actions.updateGroup(contactId, { unread: 0 });
      else actions.updateContact(contactId, { unread: 0 });
    }
    if (isGroup || state.settings.receipts === false || messages.length === 0) return;
    const unreadMsgs = messages.filter((m) => m.id && m.from && m.from !== state.myId
      && m.type !== 'system' && !readSentRef.current.has(m.id) && m.status !== 'read');
    for (const m of unreadMsgs.slice(-5)) {
      readSentRef.current.add(m.id);
      sendReceipt(ws, state.myKeys, contactId, state.contacts, m.id, 'read');
    }
  }, [contactId, messages.length, frontTick, locked]);

  // Re-evaluate "online / last seen" every 30 s (presence.js).
  const [, setNowTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setNowTick((n) => n + 1), 30000);
    return () => clearInterval(id);
  }, []);

  // Prepare messages with date dividers
  const listData = useMemo(() => {
    const items = [];
    let lastDate = null;
    const q = searchQuery.trim().toLowerCase();
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      const msgDate = new Date(msg.ts * 1000).toDateString();
      if (msgDate !== lastDate) {
        items.push({ type: 'divider', ts: msg.ts, key: 'div-' + msg.ts });
        lastDate = msgDate;
      }
      const isSearchMatch = q && msg.text && !timeLocked(msg, state.myId) && msg.text.toLowerCase().includes(q);
      items.push({ type: 'message', ...msg, key: msg.id || 'msg-' + i, _searchMatch: isSearchMatch });
    }
    return items.reverse(); // Inverted FlatList
  }, [messages, searchQuery, state.myId]);

  const searchMatchIds = useMemo(() => {
    if (!searchQuery.trim()) return [];
    return listData.filter(i => i._searchMatch).map(i => i.key);
  }, [listData, searchQuery]);

  const typingTimerRef = useRef(null);
  const typingSentAtRef = useRef(0);

  const handleSendRef = useRef(null);
  const handleTextChange = useCallback((val) => {
    setText(val);
    // On unless switched off in Settings (the setting starts unset — this
    // used to require it to be explicitly true, so nothing was ever sent).
    if (!isGroup && !contact.viaLink && state.settings.typing !== false && ws && val) {
      // Refresh every 3 s while typing: the receiver hides it after 5 s.
      if (!typingTimerRef.current || Date.now() - typingSentAtRef.current > 3000) {
        typingSentAtRef.current = Date.now();
        sendTypingIndicator(ws, state.myKeys, contactId, state.contacts, true);
      }
      clearTimeout(typingTimerRef.current);
      typingTimerRef.current = setTimeout(() => {
        sendTypingIndicator(ws, state.myKeys, contactId, state.contacts, false);
        typingTimerRef.current = null;
      }, 3000);
    }
  }, [contactId, isGroup, contact.viaLink, state.myKeys, state.contacts, state.settings.typing]);

  const startRecording = useCallback(async () => {
    try {
      stopAllPlayback();
      const AudioRecorderPlayer = require('react-native-audio-recorder-player').default;
      const recorder = new AudioRecorderPlayer();
      recorderRef.current = recorder;
      // Record 16-bit mono PCM WAV so voice effects can be baked in pure JS
      // (see services/voicefx.js). 16 kHz keeps clips small enough to send.
      // A new file per recording (relative names land in Caches): with one
      // shared name, every own voice note played the latest recording.
      const path = Platform.OS === 'ios' ? `voice_${Date.now().toString(36)}.wav` : undefined;
      const audioSet = {
        // NOTE: the library maps 'lpcm' to IMA4 (compressed), which can't be
        // written to a .wav file, so recording failed. 'wav' = real linear PCM.
        AVFormatIDKeyIOS: 'wav',
        AVSampleRateKeyIOS: 16000,
        AVNumberOfChannelsKeyIOS: 1,
        AVEncoderBitRateKeyIOS: 256000,
        AVLinearPCMBitDepthKeyIOS: 16,
        AVLinearPCMIsBigEndianKeyIOS: false,
        AVLinearPCMIsFloatKeyIOS: false,
      };
      await recorder.startRecorder(path, audioSet);
      recStartRef.current = Date.now();
      setRecording(true);
      setRecDuration(0);
      recTimerRef.current = setInterval(() => {
        setRecDuration(Math.floor((Date.now() - recStartRef.current) / 1000));
      }, 250);
    } catch (err) {
      console.warn('[voice] start failed:', err);
      recorderRef.current = null;
      const m = String((err && err.message) || err || '');
      toast.show(/permission/i.test(m) ? 'Allow microphone access in Settings › Offline' : 'Could not start recording', 'error');
    }
  }, [toast]);

  const cancelRecording = useCallback(async () => {
    if (recTimerRef.current) clearInterval(recTimerRef.current);
    recTimerRef.current = null;
    setRecording(false);
    setRecDuration(0);
    if (recorderRef.current) {
      try {
        const path = await recorderRef.current.stopRecorder();
        recorderRef.current.removeRecordBackListener();
        removeRecording(path);
      } catch {}
      recorderRef.current = null;
    }
  }, []);

  const finishRecording = useCallback(async () => {
    if (recTimerRef.current) clearInterval(recTimerRef.current);
    recTimerRef.current = null;
    setRecording(false);
    const duration = Math.max(1, Math.round((Date.now() - recStartRef.current) / 1000));
    setRecDuration(0);
    if (!recorderRef.current) return;
    let audioPath;
    try {
      audioPath = await recorderRef.current.stopRecorder();
      recorderRef.current.removeRecordBackListener();
    } catch {}
    recorderRef.current = null;
    if (!audioPath) return;

    const msgId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const ts = Math.floor(Date.now() / 1000);
    const RNFS = require('react-native-fs');

    // Read the raw WAV, bake in the selected voice effect, and keep the result
    // in both the local message and the outgoing payload so sender + recipient
    // hear the same thing. If anything fails, fall back to the untouched clip.
    let audioB64 = '';
    let finalDuration = duration;
    let fx = voiceFx;
    // stopRecorder() returns a file:// URL; the file reader wants a plain path.
    // (This is why effects never applied: reading the URL failed, so the
    // untouched clip was sent.)
    const wavPath = decodeURI(String(audioPath).replace(/^file:\/\//, ''));
    let playPath = wavPath;
    try {
      const rawB64 = await RNFS.readFile(wavPath, 'base64');
      if (fx && fx !== 'none') {
        const res = applyVoiceFx(rawB64, fx);
        finalDuration = res.duration || duration;
        await RNFS.writeFile(wavPath, res.base64, 'base64');
      }
      // Compress to Opus (~24 kbps). Falls back to the WAV if unavailable.
      const opusPath = await encodeVoiceOpus(wavPath);
      if (opusPath) playPath = opusPath;
      audioB64 = await RNFS.readFile(playPath, 'base64');
    } catch (e) {
      console.warn('[voice] processing failed:', e && e.message);
      fx = 'none';
      try { audioB64 = await RNFS.readFile(wavPath, 'base64'); } catch {}
    }
    // Our own copy is kept encrypted; the recording itself goes.
    const tooLong = audioB64.length > 2800000;
    const kept = audioB64 && !tooLong ? await keepVoice(playPath).catch(() => null) : null;
    removeRecording(wavPath);
    if (!audioB64) { toast.show('Could not read the recording', 'error'); return; }
    if (tooLong) { toast.show('Voice message too long', 'error'); return; }

    const msg = {
      id: msgId,
      type: 'voice',
      audio: '',
      ...kept,
      duration: finalDuration,
      voiceFx: fx,
      text: '',
      ts,
      from: state.myId,
      status: 'sent',
      own: true,
    };
    actions.addMessage(contactId, msg);

    try {
      const payload = JSON.stringify({
        type: 'voice',
        audio: audioB64,
        duration: finalDuration,
        voiceFx: fx,
        id: msgId,
        ts,
      });
      await sendMessage(ws, state.myKeys, state.myId, contactId, state.contacts, '', {
        rawPayload: payload,
      }, saveCb);
    } catch (e) {
      toast.show('Voice send failed: ' + e.message, 'error');
    }
  }, [contactId, state.myId, actions, toast, voiceFx, saveCb]);

  const handleMicPress = useCallback(() => {
    if (recording) {
      finishRecording();
    } else {
      startRecording();
    }
  }, [recording, startRecording, finishRecording]);

  const handleSend = useCallback(async (overrideText) => {
    const trimmed = (typeof overrideText === 'string' ? overrideText : text).trim();
    if (!trimmed) return;

    const options = {};
    if (replyTo) {
      options.replyTo = { text: replyTo.text, id: replyTo.id };
      actions.setReplyTo(null);
    }
    if (state.disappearTimer > 0) {
      options.disappear = state.disappearTimer;
    }
    if (lockMs > Date.now()) {
      options.unlockAt = lockMs;
    }

    setText('');
    setEmojiPickerVisible(false);
    setLockMs(0); // the lock applies to this one message only (like the web app)

    try {
      const result = isGroup
        ? await sendGroupMessage(
            ws,
            state.myKeys,
            state.myId,
            contactId,
            contact,
            trimmed,
            options,
          )
        : await sendMessage(
            ws,
            state.myKeys,
            state.myId,
            contactId,
            state.contacts,
            trimmed,
            options,
            saveCb,
          );
      const msg = {
        ...result.msg,
        from: state.myId,
        status: result.queued ? 'pending' : 'sent',
        own: true,
        replyTo: options.replyTo || null,
      };
      if (isGroup) {
        actions.addGroupMessage(contactId, msg, false);
      } else {
        actions.addMessage(contactId, msg);
      }
    } catch (err) {
      const fallbackMsg = {
        id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        text: trimmed,
        ts: Math.floor(Date.now() / 1000),
        from: state.myId,
        status: 'failed',
        own: true,
        replyTo: options.replyTo || null,
      };
      if (isGroup) {
        actions.addGroupMessage(contactId, fallbackMsg, false);
      } else {
        actions.addMessage(contactId, fallbackMsg);
      }
      toast.show('Failed to send: ' + err.message, 'error');
    }
  }, [text, contactId, isGroup, contact, state.myId, state.myKeys, state.contacts, state.disappearTimer, lockMs, replyTo, actions, toast]);
  handleSendRef.current = handleSend;

  const handleLockMenu = useCallback(() => {
    const labels = ['Off', '1 min', '1 hour', '24 hours', '7 days'];
    const secs = [0, 60, 3600, 86400, 604800];
    setSheetCfg({
      title: 'Time-lock next message',
      options: labels.map((label, i) => ({
        label,
        onPress: () => {
          if (secs[i] === 0) { setLockMs(0); toast.show('Time-lock off'); }
          else { setLockMs(Date.now() + secs[i] * 1000); toast.show(`Next message locked for ${label}`); }
        },
      })),
    });
  }, [toast]);

  const handleForward = useCallback((message) => {
    const contactIds = Object.keys(state.contacts).filter(id => id !== contactId);
    if (contactIds.length === 0) {
      toast.show('No other contacts to forward to', 'error');
      return;
    }
    const names = contactIds.map(id => {
      const c = state.contacts[id];
      return c.name || c.alias || shortId(id);
    });
    setSheetCfg({
      title: 'Forward to',
      options: contactIds.map((id, i) => ({
        label: names[i],
        onPress: async () => {
          try {
            await sendMessage(ws, state.myKeys, state.myId, id, state.contacts, message.text || '[forwarded]', {}, saveCb);
            toast.show('Forwarded to ' + names[i]);
          } catch { toast.show('Forward failed', 'error'); }
        },
      })),
    });
  }, [contactId, state.contacts, state.myKeys, state.myId, toast, saveCb]);

  // Tap / hold on a message: reactions + actions overlay.
  const [msgMenu, setMsgMenu] = useState(null); // { message, anchor }
  const handleLongPress = useCallback((message, anchor) => {
    if (!message || message.type === 'system') return;
    setMsgMenu({ message, anchor });
  }, []);

  const msgMenuActions = useMemo(() => {
    const message = msgMenu?.message;
    if (!message) return [];
    const mine = message.own || message.from === state.myId;
    const removeLocal = () => {
      if (isGroup) actions.deleteGroupMessage(contactId, message.id);
      else actions.deleteMessage(contactId, message.id);
    };
    const deleteForEveryone = async () => {
      removeLocal();
      try {
        if (isGroup) await sendGroupDelete(ws, state.myKeys, state.myId, contactId, state.groups[contactId], message.id);
        else await sendDeleteForEveryone(ws, state.myKeys, state.myId, contactId, state.contacts, message.id, saveCb);
        toast.show('Deleted for everyone');
      } catch (e) {
        toast.show('Deleted here only');
      }
    };
    // A reply quotes the message: never the text of one that is still locked,
    // ours or theirs.
    const quote = message.unlockAt > Date.now() ? { ...message, text: LOCKED_LABEL } : message;
    const options = [{ label: 'Reply', Icon: BackIcon, onPress: () => actions.setReplyTo(quote) }];
    if (timeLocked(message, state.myId)) return options; // nothing to read or copy yet
    if (message.text) options.push({ label: 'Copy', Icon: CopyIcon, onPress: () => { Clipboard.setString(message.text); toast.show('Copied'); } });
    if (message.text) options.push({ label: 'Forward', Icon: SendIcon, onPress: () => handleForward(message) });
    if (message.image || (message.type === 'video' && videoReady(message, mine))) {
      options.push({
        label: SAVE_LABEL,
        Icon: SaveIcon,
        onPress: () => saveToDevice(message).then(() => toast.show('Saved to Photos'), (e) => toast.show(e.message, { duration: 3500 })),
      });
    }
    // Only one way to delete: for everyone, on your own messages.
    if (mine) options.push({ label: 'Delete for everyone', Icon: TrashIcon, destructive: true, onPress: deleteForEveryone });
    return options;
  }, [msgMenu, actions, contactId, isGroup, toast, handleForward, state.myId, state.myKeys, state.contacts, state.groups, saveCb]);

  const myReactionOf = (message) => {
    const r = (message?.reactions || []).find((x) => (x.users || []).includes(state.myId));
    return r ? r.emoji : '';
  };

  const handleReaction = useCallback((message, emoji) => {
    if (!message || !state.myId) return;
    actions.setReaction(contactId, message.id, emoji, state.myId, isGroup);
    if (!state.myKeys) return;
    if (isGroup) sendGroupReaction(ws, state.myKeys, state.myId, contactId, state.groups[contactId], message.id, emoji);
    else sendReactionMsg(ws, state.myKeys, state.myId, contactId, state.contacts, message.id, emoji, saveCb);
  }, [actions, contactId, isGroup, state.myId, state.myKeys, state.contacts, state.groups, saveCb]);

  const handleVideoRetry = useCallback((message) => {
    retryVideo(contactId, isGroup, message.id, saveCb).catch((e) => toast.show((e && e.message) || 'Video send failed', 'error'));
  }, [contactId, isGroup, saveCb, toast]);

  const handleLoadOlder = useCallback(() => {
    if (loadingOlder) return;
    setLoadingOlder(true);
    setTimeout(() => setLoadingOlder(false), 1000);
  }, [loadingOlder]);

  const goBack = useCallback(() => {
    actions.setActiveContact(null);
    actions.setReplyTo(null);
    if (navigation) navigation.goBack();
  }, [actions, navigation]);

  const startAudioCall = useCallback(() => {
    callSession.placeCall(navigation, contactId, { isGroup, video: false });
  }, [contactId, isGroup, navigation]);

  const startVideoCall = useCallback(() => {
    callSession.placeCall(navigation, contactId, { isGroup, video: true });
  }, [contactId, isGroup, navigation]);

  // Contact / group header menu options (themed Sheet, replaces iOS ActionSheet).
  const mayReport = canReport(contact, isGroup, state.myId);
  const menuOptions = useMemo(() => {
    const report = { label: 'Report', Icon: ReportIcon, destructive: true, onPress: () => setReporting(true) };
    if (isGroup) {
      const isCreator = contact.creator === state.myId;
      const opts = [];
      opts.push({ label: isCreator ? 'Edit group members' : 'Group members', Icon: EditIcon, onPress: () => setMembersVisible(true) });
      if (isCreator) opts.push({ label: 'Rename group', Icon: EditIcon, onPress: () => setRenameVisible(true) });
      if (mayReport) opts.push(report);
      opts.push({
        label: 'Leave group', Icon: TrashIcon, destructive: true,
        onPress: () => setConfirmCfg({
          title: 'Leave group', message: 'Are you sure you want to leave this group?', confirmLabel: 'Leave',
          onConfirm: () => { actions.removeGroup(contactId); toast.show('Left group'); navigation?.goBack(); },
        }),
      });
      return opts;
    }
    return [
      // The full id stays reachable after a rename (to copy or pass on).
      { label: 'Copy ID', Icon: CopyIcon, onPress: () => { Clipboard.setString(contactId); toast.show('ID copied'); } },
      { label: 'Share ID', Icon: ShareIcon, onPress: () => { Share.share({ url: inviteLink(contactId, contact.publicKey) }).catch(() => {}); } },
      { label: 'Rename', Icon: EditIcon, onPress: () => setRenameVisible(true) },
      { label: contact.verified ? 'Verified ✓' : 'Mark as verified', Icon: ShieldIcon, onPress: () => navigation.navigate('VerifyContact', { contactId }) },
      {
        label: contact.blocked ? 'Unblock contact' : 'Block contact', Icon: BlockIcon, destructive: !contact.blocked,
        onPress: () => {
          if (contact.blocked) { actions.updateContact(contactId, { blocked: false }); toast.show('Contact unblocked'); return; }
          setConfirmCfg({
            title: 'Block contact', message: 'Blocked contacts can no longer message you. You can unblock them later.', confirmLabel: 'Block',
            onConfirm: () => { actions.updateContact(contactId, { blocked: true }); toast.show('Contact blocked'); },
          });
        },
      },
      ...(mayReport ? [report] : []),
      {
        label: 'Delete contact', Icon: TrashIcon, destructive: true,
        onPress: () => setConfirmCfg({
          title: 'Delete contact', message: 'Delete this contact and all messages?', confirmLabel: 'Delete',
          onConfirm: () => { actions.removeContact(contactId); toast.show('Contact deleted'); navigation?.goBack(); },
        }),
      },
    ];
  }, [isGroup, contact.creator, contact.verified, contact.blocked, mayReport, contactId, state.myId, actions, navigation, toast]);

  // Pick from the camera roll, then show a preview: nothing is sent until
  // you press Send (a wrong tap is just cancelled).
  const handleImagePick = useCallback(() => {
    // Photos and videos from the camera roll. The picker saves a photo anew
    // (quality below 1), which also leaves out where it was taken.
    // A long video takes iOS a while to hand over: say so once the picker is gone.
    let gone = 0;
    const waiting = setInterval(async () => {
      gone = (await isCovered()) ? 0 : gone + 1;
      if (gone > 1) toast.show('Preparing…', { duration: 2500 });
    }, 1000);
    launchImageLibrary({ mediaType: 'mixed', quality: 0.8, maxWidth: 4096, maxHeight: 4096, assetRepresentationMode: 'compatible' }, async (result) => {
      clearInterval(waiting);
      if (result.didCancel || result.errorCode) return;
      const asset = result.assets && result.assets[0];
      if (!asset || !asset.uri) return;
      // iOS answers while the picker is still on its way out, and a dialog that
      // opens in the middle of that may not be shown as it should.
      const away = uncovered();
      if (String(asset.type || '').startsWith('video')) { await away; setPickedMedia(asset); return; }
      try {
        const photo = await preparePhoto(asset, { onSlow: () => toast.show('Preparing…'), older: olderApps(contactId, isGroup) });
        await away;
        setPickedMedia(photo);
      } catch (e) {
        toast.show('Could not open this image', 'error');
      }
    });
  }, [toast]);

  const sendPickedMedia = useCallback(async (asset) => {
    if (asset) {
      if (String(asset.type || '').startsWith('video') && asset.uri) {
        try {
          await sendVideo({ chatId: contactId, isGroup, uri: asset.uri, disappear: state.disappearTimer || 0, saveCb });
        } catch (e) {
          toast.show((e && e.message) || 'Video send failed', 'error');
        }
        return;
      }
      if (!asset.base64) return;
      try {
        await sendPhoto({ chatId: contactId, isGroup, asset, disappear: state.disappearTimer || 0, saveCb });
      } catch (e) {
        toast.show('Image send failed', 'error');
      }
    }
  }, [contactId, isGroup, state.disappearTimer, toast, saveCb]);

  const handleDisappearMenu = useCallback(() => {
    const timers = ['Off', '10s', '1 min', '1h', '1 day'];
    const values = [0, 10, 60, 3600, 86400];
    setSheetCfg({
      title: 'Disappearing messages',
      options: timers.map((label, i) => ({
        label,
        onPress: () => {
          actions.setDisappearTimer(values[i]);
          toast.show(values[i] === 0 ? 'Disappearing messages off' : `Messages disappear after ${label}`);
        },
      })),
    });
  }, [actions, toast]);

  // Screenshot / screen-recording detection. While this chat is open, posting a
  // system line to both sides (and the whole group) when the local user grabs
  // the screen — mirrors the privacy notice the web app shows.
  useEffect(() => {
    if (!contactId) return undefined;
    const mine = shortId(state.myId || '');
    const notify = (notice) => {
      if (!isGroup && contact.viaLink) return; // they don't know about us yet
      const verb = notice === 'screenrec' ? 'screen recorded the chat' : 'took a screenshot of chat';
      const sys = {
        id: 'sys-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        type: 'system',
        text: `You ${verb}`,
        ts: Math.floor(Date.now() / 1000),
        from: state.myId,
      };
      if (isGroup) actions.addGroupMessage(contactId, sys, false);
      else actions.addMessage(contactId, sys);
      if (isGroup) {
        sendGroupScreenshotNotice(ws, state.myKeys, state.myId, contactId, contact, notice);
      } else {
        sendScreenshotNotice(ws, state.myKeys, state.myId, contactId, state.contacts, notice, saveCb);
      }
    };
    const offShot = addScreenshotListener(() => notify('screenshot'));
    const offRec = addRecordingListener((recording) => { if (recording) notify('screenrec'); });
    return () => { offShot(); offRec(); };
  }, [contactId, isGroup, contact, state.myId, state.myKeys, state.contacts, actions, saveCb]);

  const s = getStyles(colors, typography, spacing, radii);

  const renderItem = useCallback(({ item }) => {
    if (item.type === 'divider') {
      return <DateDivider timestamp={item.ts} colors={colors} typography={typography} />;
    }
    if (item.type === 'system' || item.type === 'call' || item.type === 'missed-call') {
      const text = item.type === 'system' ? item.text : callLogText(item, item.from === state.myId);
      return (
        <View style={s.systemLine}>
          <Text style={[s.systemText, { color: item.type === 'missed-call' ? colors.danger : colors.fgDim, fontFamily: typography.mono }]}>
            {text} · {formatTime(item.ts)}
          </Text>
        </View>
      );
    }
    const isMine = item.from === state.myId;
    const isActiveMatch = searchMatchIds.length > 0 && item.key === searchMatchIds[searchIndex];
    return (
      <MessageBubble
        message={item}
        isMine={isMine}
        contact={contact}
        myId={state.myId}
        onLongPress={handleLongPress}
        onVideoRetry={handleVideoRetry}
        showPreviews={state.settings.previews}
        searchHighlight={item._searchMatch}
        searchActive={isActiveMatch}
        colors={colors}
        typography={typography}
        spacing={spacing}
        radii={radii}
      />
    );
  }, [colors, typography, spacing, radii, state.myId, contact, handleLongPress, handleVideoRetry, state.settings.previews, searchMatchIds, searchIndex]);

  return (
    <View style={s.safe}>
      {/* Header */}
      <View style={[s.header, { paddingTop: insets.top + 10 }]}>
        <Pressable style={s.backBtn} onPress={goBack}>
          <BackIcon size={20} color={colors.accent} />
        </Pressable>
        <Pressable
          style={s.headerInfo}
          onPress={() => setMenuVisible(true)}
          onLongPress={() => setMenuVisible(true)}
        >
          <Avatar name={contactName} id={contactId} size={34} isGroup={isGroup} />
          <View style={s.headerText}>
            <Text style={s.headerName} numberOfLines={1}>{contactName}</Text>
            <Text style={[s.headerStatus, !isGroup && isOnline(contact) && { color: colors.accent }]}>
              {isGroup
                ? (contact.members?.length || 0) + ' members'
                : contact.typing ? 'typing…'
                : isOnline(contact) ? 'online'
                : lastSeenOf(contact) ? 'last seen ' + formatLastSeen(lastSeenOf(contact))
                : statusHidden(contact) ? ''
                : 'offline'}
            </Text>
          </View>
        </Pressable>
        <CallPill style={{ marginHorizontal: 6 }} />
        <View style={s.headerActions}>
          <Pressable style={s.callBtn} onPress={startAudioCall}>
            <PhoneIcon size={18} color={colors.fgDim} />
          </Pressable>
          <Pressable style={s.callBtn} onPress={startVideoCall}>
            <VideoIcon size={18} color={colors.fgDim} />
          </Pressable>
        </View>
      </View>

      {/* Search bar */}
      {searchVisible ? (
        <View style={s.searchBar}>
          <TextInput
            style={s.searchInput}
            placeholder="search messages…"
            placeholderTextColor={colors.fgFaded}
            value={searchQuery}
            onChangeText={(v) => { setSearchQuery(v); setSearchIndex(0); }}
            autoFocus
          />
          {searchMatchIds.length > 0 ? (
            <View style={s.searchNav}>
              <Text style={s.searchCount}>
                {searchIndex + 1}/{searchMatchIds.length}
              </Text>
              <Pressable style={s.searchNavBtn} onPress={() => setSearchIndex(i => i > 0 ? i - 1 : searchMatchIds.length - 1)}>
                <Text style={s.searchNavArrow}>{'▲'}</Text>
              </Pressable>
              <Pressable style={s.searchNavBtn} onPress={() => setSearchIndex(i => i < searchMatchIds.length - 1 ? i + 1 : 0)}>
                <Text style={s.searchNavArrow}>{'▼'}</Text>
              </Pressable>
            </View>
          ) : searchQuery.trim() ? (
            <Text style={s.searchCount}>0 matches</Text>
          ) : null}
          <Pressable style={s.searchCloseBtn} onPress={() => { setSearchVisible(false); setSearchQuery(''); }}>
            <Text style={s.searchCloseText}>{'×'}</Text>
          </Pressable>
        </View>
      ) : null}

      {/* Disappearing messages indicator */}
      {state.disappearTimer > 0 ? (
        <View style={s.disappearBar}>
          <TimerIcon size={12} color={colors.accent} />
          <Text style={s.disappearText}>
            {' '}Disappearing: {state.disappearTimer}s
          </Text>
        </View>
      ) : null}

      {/* Time-lock indicator for the next message */}
      {lockMs > Date.now() ? (
        <Pressable style={s.disappearBar} onPress={() => setLockMs(0)}>
          <LockIcon size={12} color={colors.accent} />
          <Text style={s.disappearText}>
            {' '}Next message locked for {lockCountdown(lockMs)} · tap to clear
          </Text>
        </Pressable>
      ) : null}

      <KeyboardAvoidingView
        style={s.flex}
        onLayout={(e) => setChatTop(e.nativeEvent.layout.y)}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        keyboardVerticalOffset={Platform.OS === 'ios' ? 0 : 0}
      >
        {/* Messages */}
        <ThemedFlatList
          ref={flatListRef}
          data={listData}
          renderItem={renderItem}
          keyExtractor={(item) => item.key}
          inverted
          contentContainerStyle={s.messagesList}
          onEndReached={handleLoadOlder}
          onEndReachedThreshold={0.2}
          ListHeaderComponent={
            contact.typing ? (
              <TypingIndicator colors={colors} typography={typography} />
            ) : null
          }
        />

        {/* Emoji picker */}
        <EmojiPicker
          visible={emojiPickerVisible}
          onSelect={(emoji) => {
            setText((prev) => prev + emoji);
            setEmojiPickerVisible(false);
          }}
          onClose={() => setEmojiPickerVisible(false)}
          colors={colors}
          typography={typography}
          radii={radii}
        />

        {/* Reply bar */}
        {replyTo ? (
          <View style={s.replyBar}>
            <View style={s.replyBarContent}>
              <View style={[s.replyAccent, { backgroundColor: colors.accent }]} />
              <Text style={s.replyText} numberOfLines={1}>{replyTo.text || 'message'}</Text>
            </View>
            <Pressable onPress={() => actions.setReplyTo(null)} style={s.replyClear}>
              <Text style={s.replyClearText}>{'×'}</Text>
            </Pressable>
          </View>
        ) : null}

        {/* Recording indicator */}
        {recording ? (
          <View style={s.recordingBar}>
            <View style={s.recDot} />
            <Text style={s.recTimer}>
              {Math.floor(recDuration / 60)}:{String(recDuration % 60).padStart(2, '0')}
            </Text>
            <View style={s.recFxRow}>
              {[['none', 'Normal'], ['deep', 'Deep'], ['high', 'High'], ['robot', 'Robot']].map(([id, label]) => (
                <Pressable
                  key={id}
                  onPress={() => setVoiceFx(id)}
                  style={[s.recFxBtn, { borderColor: voiceFx === id ? colors.accent : colors.lineStrong, backgroundColor: voiceFx === id ? colors.accentSubtle : 'transparent' }]}
                >
                  <Text style={{ color: voiceFx === id ? colors.accent : colors.fgDim, fontFamily: typography.mono, fontSize: 11 }}>{label}</Text>
                </Pressable>
              ))}
            </View>
            <Pressable style={s.recCancelBtn} onPress={cancelRecording}>
              <Text style={s.recCancelText}>Cancel</Text>
            </Pressable>
            <Pressable style={s.recSendBtn} onPress={finishRecording}>
              <SendIcon size={16} color={colors.bg} />
            </Pressable>
          </View>
        ) : null}

        {/* Composer */}
        <View style={[s.composer, { paddingBottom: 8 + insets.bottom }]}>
          <View style={s.composerTools}>
            <Pressable style={s.composerIconBtn} onPress={handleDisappearMenu}>
              <TimerIcon size={20} color={state.disappearTimer > 0 ? colors.accent : colors.fgDim} />
            </Pressable>
            <Pressable style={s.composerIconBtn} onPress={handleLockMenu}>
              <LockIcon size={20} color={lockMs > Date.now() ? colors.accent : colors.fgDim} />
            </Pressable>
            <Pressable style={s.composerIconBtn} onPress={handleImagePick}>
              <ImageIcon size={20} color={colors.fgDim} />
            </Pressable>
          </View>
          <TextInput
            style={s.input}
            placeholder="encrypted message…"
            placeholderTextColor={colors.fgFaded}
            value={text}
            onChangeText={handleTextChange}
            multiline
            maxLength={8000}
            returnKeyType="send"
            submitBehavior="submit"
            enablesReturnKeyAutomatically
            onSubmitEditing={() => { if (handleSendRef.current) handleSendRef.current(); }}
          />
          {text.trim() ? (
            <Pressable style={s.sendBtn} onPress={handleSend}>
              <SendIcon size={18} color={colors.bg} />
            </Pressable>
          ) : (
            <Pressable
              style={[s.sendBtn, { backgroundColor: recording ? colors.danger : colors.bg3 }]}
              onPress={handleMicPress}
              onLongPress={startRecording}
            >
              <MicIcon size={18} color={recording ? '#fff' : colors.fgDim} />
            </Pressable>
          )}
        </View>
      </KeyboardAvoidingView>

      <Sheet
        visible={menuVisible}
        title={isGroup ? (contact.name || 'Group') : contactName}
        subtitleLabel={isGroup ? undefined : 'ID'}
        subtitle={isGroup ? undefined : contactId}
        options={menuOptions}
        onClose={() => setMenuVisible(false)}
      />
      {isGroup ? (
        <GroupMembersModal visible={membersVisible} groupId={contactId} onClose={() => setMembersVisible(false)} />
      ) : null}
      <PromptModal
        visible={renameVisible}
        title={isGroup ? 'Rename group' : 'Rename contact'}
        message={isGroup ? 'Enter a new group name' : 'Enter a name for this contact'}
        placeholder={isGroup ? 'Group name' : 'Contact name'}
        initialValue={isGroup ? (contact.name || '') : (contact.alias || '')}
        confirmLabel="Save"
        onConfirm={(name) => {
          const v = (name || '').trim();
          if (isGroup) {
            if (v) {
              actions.updateGroup(contactId, { name: v });
              const g = { ...contact, name: v, id: contactId };
              const others = (g.members || []).map((m) => (typeof m === 'string' ? m : m && m.id)).filter((m) => m && m !== state.myId);
              sendGroupUpdate(ws, state.myKeys, state.contacts || {}, g, others, { kind: 'rename', target: v }).catch(() => {});
              toast.show('Group renamed');
            }
          } else {
            actions.updateContact(contactId, { alias: v || null });
            toast.show(v ? 'Contact renamed' : 'Name reset');
          }
        }}
        onClose={() => setRenameVisible(false)}
      />
      <ReportSheet
        target={reporting ? { id: contactId, isGroup } : null}
        onClose={() => setReporting(false)}
        onLeft={() => navigation?.goBack()}
      />
      <ConfirmModal
        visible={!!confirmCfg}
        title={confirmCfg?.title}
        message={confirmCfg?.message}
        confirmLabel={confirmCfg?.confirmLabel}
        onConfirm={() => confirmCfg?.onConfirm?.()}
        onClose={() => setConfirmCfg(null)}
      />
      <Sheet
        visible={!!sheetCfg}
        title={sheetCfg?.title}
        options={sheetCfg?.options || []}
        onClose={() => setSheetCfg(null)}
      />
      <MediaPreview
        asset={pickedMedia}
        toName={isGroup ? (contact.name || 'Group') : contactName}
        onCancel={() => { forgetPicked(pickedMedia); setPickedMedia(null); }}
        onPickAgain={() => { forgetPicked(pickedMedia); setPickedMedia(null); setTimeout(handleImagePick, 350); }}
        onSend={() => { const a = pickedMedia; setPickedMedia(null); sendPickedMedia(a); }}
      />
      <MessageActions
        visible={!!msgMenu}
        message={msgMenu?.message}
        anchor={msgMenu?.anchor}
        isMine={!!msgMenu && (msgMenu.message.own || msgMenu.message.from === state.myId)}
        myReaction={myReactionOf(msgMenu?.message)}
        onReact={(e) => handleReaction(msgMenu?.message, e)}
        actions={msgMenuActions}
        onClose={() => setMsgMenu(null)}
        colors={colors}
        typography={typography}
      />
    </View>
  );
}

const getStyles = (colors, typography, spacing, radii) =>
  StyleSheet.create({
    safe: {
      flex: 1,
      backgroundColor: colors.bg,
    },
    flex: {
      flex: 1,
    },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: 14,
      paddingVertical: 10,
      minHeight: 50,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.line,
      backgroundColor: 'rgba(10,13,10,0.92)',
    },
    backBtn: {
      width: 38,
      height: 38,
      alignItems: 'center',
      justifyContent: 'center',
    },
    backBtnText: {
      fontSize: 24,
      color: colors.accent,
      fontWeight: '300',
      lineHeight: 26,
    },
    headerInfo: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      marginLeft: spacing.xs,
    },
    headerText: {
      marginLeft: spacing.sm,
      flex: 1,
    },
    headerName: {
      fontFamily: typography.mono,
      fontSize: 14,
      color: colors.fg,
      fontWeight: '500',
    },
    headerStatus: {
      fontFamily: typography.mono,
      fontSize: 9,
      color: colors.fgDim,
      marginTop: 1,
    },
    headerActions: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
    },
    callBtn: {
      width: 34,
      height: 34,
      borderRadius: 6,
      alignItems: 'center',
      justifyContent: 'center',
    },
    disappearBar: {
      backgroundColor: colors.accentSubtle,
      paddingVertical: 4,
      paddingHorizontal: 12,
      alignItems: 'center',
    },
    disappearText: {
      fontFamily: typography.mono,
      fontSize: 10,
      color: colors.accent,
    },
    searchBar: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: 10,
      paddingVertical: 6,
      backgroundColor: colors.bg2,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.line,
      gap: 6,
    },
    searchInput: {
      flex: 1,
      height: 34,
      backgroundColor: colors.bg3,
      borderRadius: 8,
      paddingHorizontal: 10,
      fontFamily: typography.mono,
      fontSize: 13,
      color: colors.fg,
      borderWidth: 1,
      borderColor: colors.lineStrong,
    },
    searchNav: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 2,
    },
    searchCount: {
      fontFamily: typography.mono,
      fontSize: 10,
      color: colors.fgDim,
      minWidth: 36,
      textAlign: 'center',
    },
    searchNavBtn: {
      width: 26,
      height: 26,
      borderRadius: 4,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.bg3,
    },
    searchNavArrow: {
      fontSize: 10,
      color: colors.fgDim,
    },
    searchCloseBtn: {
      width: 28,
      height: 28,
      borderRadius: 4,
      alignItems: 'center',
      justifyContent: 'center',
    },
    searchCloseText: {
      fontSize: 20,
      color: colors.fgDim,
      lineHeight: 22,
    },
    messagesList: {
      paddingHorizontal: 14,
      paddingVertical: 14,
    },
    replyBar: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: spacing.base,
      paddingVertical: spacing.sm,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.line,
      backgroundColor: colors.bg2,
    },
    replyBarContent: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
    },
    replyAccent: {
      width: 3,
      height: 20,
      borderRadius: 2,
      marginRight: spacing.sm,
    },
    replyText: {
      fontFamily: typography.mono,
      fontSize: typography.size.sm,
      color: colors.fgDim,
      flex: 1,
    },
    replyClear: {
      width: 28,
      height: 28,
      alignItems: 'center',
      justifyContent: 'center',
    },
    replyClearText: {
      fontSize: 20,
      color: colors.fgDim,
    },
    composer: {
      flexDirection: 'row',
      alignItems: 'flex-end',
      paddingHorizontal: 10,
      paddingVertical: 8,
      gap: 6,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.line,
      backgroundColor: 'rgba(10,13,10,0.95)',
    },
    composerTools: {
      flexDirection: 'row',
      gap: 2,
      flexShrink: 0,
    },
    composerIconBtn: {
      width: 38,
      height: 38,
      borderRadius: 6,
      alignItems: 'center',
      justifyContent: 'center',
    },
    input: {
      flex: 1,
      minHeight: 40,
      maxHeight: 120,
      backgroundColor: colors.bg3,
      borderRadius: 20,
      paddingHorizontal: 14,
      paddingVertical: Platform.OS === 'ios' ? 10 : 7,
      fontFamily: typography.mono,
      fontSize: 16,
      color: colors.fg,
      borderWidth: 1,
      borderColor: colors.lineStrong,
      lineHeight: 21,
    },
    sendBtn: {
      width: 40,
      height: 40,
      borderRadius: 20,
      backgroundColor: colors.accent,
      alignItems: 'center',
      justifyContent: 'center',
    },
    recordingBar: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: 14,
      paddingVertical: 10,
      backgroundColor: colors.bg2,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.line,
      gap: 10,
    },
    recDot: {
      width: 8,
      height: 8,
      borderRadius: 4,
      backgroundColor: colors.danger,
    },
    recFxRow: { flex: 1, flexDirection: 'row', justifyContent: 'center', gap: 6 },
    recFxBtn: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 999, borderWidth: 1 },
    systemLine: { alignItems: 'center', paddingVertical: 6, paddingHorizontal: 24 },
    systemText: { fontSize: 11, textAlign: 'center', opacity: 0.8 },
    recTimer: {
      fontFamily: typography.mono,
      fontSize: 14,
      color: colors.fg,
      fontWeight: '600',
      minWidth: 40,
    },
    recCancelBtn: {
      paddingHorizontal: 12,
      paddingVertical: 6,
      borderRadius: 4,
      borderWidth: 1,
      borderColor: colors.lineStrong,
    },
    recCancelText: {
      fontFamily: typography.mono,
      fontSize: 12,
      color: colors.fgDim,
    },
    recSendBtn: {
      width: 32,
      height: 32,
      borderRadius: 16,
      backgroundColor: colors.accent,
      alignItems: 'center',
      justifyContent: 'center',
    },
  });
