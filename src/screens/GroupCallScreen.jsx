import React, { useState, useCallback, useEffect, useRef, useMemo } from 'react';
import {
  View,
  Text,
  Pressable,
  StyleSheet,
  Dimensions,
  StatusBar,
  ScrollView,
} from 'react-native';
import Svg, { Defs, RadialGradient, Stop, Rect } from 'react-native-svg';
import { useApp } from '../state/store';
import { shortId } from '../utils/helpers';
import { memberIds } from '../utils/known';
import {
  BackIcon, VideoIcon, MicIcon, MicOffIcon,
  SpeakerIcon, SpeakerOffIcon, ShieldIcon, PhoneOffIcon, MusicIcon, FlipCameraIcon,
} from '../components/Icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { RTCView } from 'react-native-webrtc';
import callSession from '../services/callSession';
import { CallingPulse, VoiceFxPanel, CONTROLS_HEIGHT, PIP_OPTIONS, IN_CALL_FX, useComingSoon, ComingSoonPill, cameraKey } from './CallScreen';

const CALL_COLORS = {
  bg: '#050705',
  fg: '#d4e4d4',
  fgDim: '#7a8a7c',
  fgFaded: '#3a433a',
  accent: '#2ecc4d',
  danger: '#dc3545',
  controlBg: 'rgba(255,255,255,0.12)',
  controlBorder: 'rgba(255,255,255,0.06)',
  controlActive: '#ffffff',
  controlActiveFg: '#050705',
  speakerActive: '#2ecc4d',
  muteActive: '#dc3545',
};

const WINDOW = Dimensions.get('window');
// The floating window's own video view draws nothing in the app.
const WINDOW_ONLY = { ...PIP_OPTIONS, windowOnly: true };
const CONTROL_SIZE = 66;

function CallBackground() {
  const W = WINDOW.width;
  const H = WINDOW.height;
  return (
    <Svg style={StyleSheet.absoluteFill} width={W} height={H}>
      <Defs>
        <RadialGradient id="g1" gradientUnits="userSpaceOnUse" cx={W * 0.5} cy={H * 0.3} rx={W * 0.6} ry={H * 0.4} r={W * 0.6} fx={W * 0.5} fy={H * 0.3}>
          <Stop offset="0%" stopColor="#2ecc4d" stopOpacity="0.25" />
          <Stop offset="70%" stopColor="#2ecc4d" stopOpacity="0" />
          <Stop offset="100%" stopColor="#2ecc4d" stopOpacity="0" />
        </RadialGradient>
        <RadialGradient id="g2" gradientUnits="userSpaceOnUse" cx={W * 0.2} cy={H * 0.8} rx={W * 0.8} ry={H * 0.45} r={W * 0.75} fx={W * 0.2} fy={H * 0.8}>
          <Stop offset="0%" stopColor="#2ecc4d" stopOpacity="0.10" />
          <Stop offset="60%" stopColor="#2ecc4d" stopOpacity="0" />
          <Stop offset="100%" stopColor="#2ecc4d" stopOpacity="0" />
        </RadialGradient>
      </Defs>
      <Rect x="0" y="0" width={W} height={H} fill="#050705" />
      <Rect x="0" y="0" width={W} height={H} fill="url(#g1)" />
      <Rect x="0" y="0" width={W} height={H} fill="url(#g2)" />
    </Svg>
  );
}

function CallControl({ IconComponent, label, active, danger, muted: isMuted, video, onPress }) {
  let bg = CALL_COLORS.controlBg;
  let iconColor = CALL_COLORS.fg;
  let shadow = {};
  if (danger) {
    bg = CALL_COLORS.danger;
    iconColor = '#ffffff';
    shadow = { shadowColor: '#dc3545', shadowOpacity: 0.3, shadowRadius: 18, elevation: 4 };
  } else if (video && active) {
    bg = CALL_COLORS.accent; iconColor = CALL_COLORS.bg;
  } else if (isMuted && active) {
    bg = CALL_COLORS.muteActive;
    iconColor = '#ffffff';
  } else if (active) {
    bg = CALL_COLORS.controlActive; iconColor = CALL_COLORS.controlActiveFg;
  }

  return (
    <View style={ctrlStyles.wrap}>
      <Pressable style={[ctrlStyles.btn, { backgroundColor: bg }, shadow]} onPress={onPress}>
        {IconComponent && <IconComponent size={26} color={iconColor} />}
      </Pressable>
      <Text style={ctrlStyles.label}>{label}</Text>
    </View>
  );
}

const ctrlStyles = StyleSheet.create({
  wrap: { alignItems: 'center', gap: 8 },
  btn: {
    width: CONTROL_SIZE, height: CONTROL_SIZE, borderRadius: CONTROL_SIZE / 2,
    alignItems: 'center', justifyContent: 'center',
    borderWidth: 1, borderColor: CALL_COLORS.controlBorder,
  },
  label: {
    fontSize: 11, color: CALL_COLORS.fgDim,
    fontFamily: 'JetBrainsMono-Regular', letterSpacing: 0.5, opacity: 0.85,
  },
});

function tileInitials(name) {
  if (!name) return '?';
  const parts = String(name).trim().split(/\s+/).slice(0, 2);
  const chars = parts.map((p) => p[0]).join('');
  return (chars || String(name)[0] || '?').toUpperCase();
}

// ---- layout: everyone fits between the header and the buttons ----
// Tries every column count and keeps the one that gives the biggest tiles.
// If even the best is too small (a big call), the call is split into pages
// you swipe through, so tiles never shrink to dots or run into the text.
const MIN_AVATAR = 44; // audio: smallest avatar before we page
const MIN_VIDEO_W = 104; // video: smallest tile width before we page
const MAX_VIDEO_PER_PAGE = 9; // more live videos than this is too much at once
const NAME_H = 24; // name under an avatar

function fitGrid(n, W, H, video) {
  let best = null;
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols);
    const w = W / cols;
    const h = H / rows;
    let size;
    let cell;
    if (video) {
      // 3:4 portrait tiles
      const tw = Math.min(w, h * 3 / 4);
      size = tw;
      cell = { w: tw, h: tw * 4 / 3 };
    } else {
      const avatar = Math.min(84, Math.floor(Math.min(w - 12, h - NAME_H - 14) * 0.9));
      size = avatar;
      cell = { w, h: Math.min(h, avatar + NAME_H + 24) };
    }
    // Equal size: prefer the squarer grid (2×2 rather than 4 in a row).
    const sq = Math.abs(cols - Math.ceil(Math.sqrt(n)));
    if (!best || size > best.size + 0.5 || (Math.abs(size - best.size) <= 0.5 && sq < best.sq)) best = { cols, rows, size, cell, sq };
  }
  return best;
}

// pageH: the height used to decide how many go on a page. It stays the
// same when the buttons hide during video, so pages don't reshuffle; the
// tiles just grow into the extra room.
function planLayout(n, W, H, video, pageH = H) {
  if (n <= 0) return { pages: 1, perPage: 0, fit: null };
  const ok = (f) => (video ? f.size >= MIN_VIDEO_W : f.size >= MIN_AVATAR);
  const cap = video ? MAX_VIDEO_PER_PAGE : n;
  let per = Math.min(n, cap);
  while (per > 1 && !ok(fitGrid(per, W, pageH, video))) per -= 1;
  const pages = Math.ceil(n / per);
  per = Math.ceil(n / pages); // spread evenly: 20 → 10 + 10, not 18 + 2
  return { pages, perPage: per, fit: fitGrid(per, W, H, video) };
}

function PeerTile({ peerId, name, stream, isConnected, cell, self, onFlip, onLayout, avatar = 74, live = true }) {
  const label = name || shortId(peerId);
  const ring = avatar + 10;
  const small = avatar < 56;

  // Video on: rounded video cell, the video fills it (no grey box shows).
  // Sized by the screen to fit between the header and the controls. Video
  // on another page of a big call is not drawn (saves the phone), only the
  // initials until you swipe to it.
  if (stream) {
    return (
      <View onLayout={onLayout} style={[gridStyles.videoCell, cell ? { width: cell.w, height: cell.h, aspectRatio: undefined } : null]}>
        <View style={gridStyles.videoInner}>
          {live ? (
            <RTCView key={cameraKey(stream)} streamURL={stream.toURL()} style={StyleSheet.absoluteFill} objectFit="cover" mirror={!!self} zOrder={0} />
          ) : (
            <Text style={[gridStyles.audioInitials, { fontSize: 18 }]}>{tileInitials(label)}</Text>
          )}
          {self && onFlip ? (
            <Pressable style={gridStyles.flip} onPress={onFlip} accessibilityLabel="Flip camera">
              <FlipCameraIcon size={16} color="#fff" />
            </Pressable>
          ) : null}
          <View style={gridStyles.nameBar}>
            <View style={[gridStyles.dot, { backgroundColor: isConnected ? CALL_COLORS.accent : CALL_COLORS.fgDim }]} />
            <Text style={gridStyles.cellName} numberOfLines={1}>{label}</Text>
          </View>
        </View>
      </View>
    );
  }

  // Audio: just a round avatar with a status ring + name — no grey square box,
  // matching the web app's group-call look.
  return (
    <View style={[gridStyles.audioCell, cell ? { width: cell.w, height: cell.h, justifyContent: 'center', paddingVertical: 0 } : null]}>
      <View style={[gridStyles.audioRing, { width: ring, height: ring, borderRadius: ring / 2, marginBottom: small ? 5 : 8, borderColor: isConnected ? CALL_COLORS.accent : 'transparent' }]}>
        <View style={[gridStyles.audioAvatar, { width: avatar, height: avatar, borderRadius: avatar / 2, opacity: isConnected ? 1 : 0.45 }]}>
          <Text style={[gridStyles.audioInitials, { fontSize: Math.max(13, Math.round(avatar * 0.28)) }]}>{tileInitials(label)}</Text>
        </View>
      </View>
      <Text style={[gridStyles.audioName, { fontSize: small ? 10 : 12, maxWidth: cell ? cell.w - 6 : 100 }]} numberOfLines={1}>{label}</Text>
    </View>
  );
}

const gridStyles = StyleSheet.create({
  area: { position: 'absolute', left: 0, right: 0, zIndex: 2 },
  page: { alignItems: 'center', justifyContent: 'center' },
  floating: { position: 'absolute', borderRadius: 18, overflow: 'hidden' },
  grid: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', alignItems: 'center', alignContent: 'center' },
  dots: { position: 'absolute', bottom: -12, left: 0, right: 0, flexDirection: 'row', justifyContent: 'center', gap: 6 },
  pageDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: 'rgba(255,255,255,0.25)' },
  pageDotOn: { backgroundColor: CALL_COLORS.accent },

  // Audio participant — round avatar, ring, name. No box.
  audioCell: { width: '33%', alignItems: 'center', paddingVertical: 16, paddingHorizontal: 4 },
  audioRing: {
    width: 84, height: 84, borderRadius: 42, borderWidth: 2,
    alignItems: 'center', justifyContent: 'center', marginBottom: 10,
  },
  audioAvatar: {
    width: 74, height: 74, borderRadius: 37,
    backgroundColor: '#1f221f',
    alignItems: 'center', justifyContent: 'center',
  },
  audioInitials: {
    color: CALL_COLORS.accent, fontFamily: 'JetBrainsMono-Regular',
    fontWeight: '600', fontSize: 20, letterSpacing: 0.5,
  },
  audioName: {
    color: CALL_COLORS.fg, fontFamily: 'JetBrainsMono-Regular', fontSize: 12,
    maxWidth: 100, textAlign: 'center',
  },

  // Video participant — rounded cell the video fills.
  videoCell: { width: '50%', padding: 4, aspectRatio: 3 / 4 },
  videoInner: {
    flex: 1, backgroundColor: '#0c0f0c',
    borderRadius: 18, alignItems: 'center', justifyContent: 'center', overflow: 'hidden',
  },
  nameBar: {
    position: 'absolute', bottom: 0, left: 0, right: 0,
    flexDirection: 'row', alignItems: 'center', gap: 6,
    paddingHorizontal: 8, paddingVertical: 6,
    backgroundColor: 'rgba(0,0,0,0.5)',
  },
  dot: { width: 6, height: 6, borderRadius: 3 },
  flip: {
    position: 'absolute', top: 8, right: 8, width: 32, height: 32, borderRadius: 16,
    backgroundColor: 'rgba(0,0,0,0.45)', alignItems: 'center', justifyContent: 'center',
  },
  cellName: {
    color: '#fff', fontFamily: 'JetBrainsMono-Regular', fontSize: 11,
  },
});

const STATUS_TEXT = { calling: 'calling…', answering: 'connecting…', connected: '● connected', ended: 'call ended' };

function useCallMedia() {
  const [, force] = useState(0);
  useEffect(() => callSession.subscribe(() => force((n) => n + 1)), []);
  return callSession.media;
}

export default function GroupCallScreen({ route, navigation }) {
  const { state } = useApp();
  const insets = useSafeAreaInsets();
  const call = state.call;
  const media = useCallMedia();

  const groupId = call?.groupId || route?.params?.contactId;
  const group = state.groups[groupId] || {};
  const groupName = call?.groupName || group.name || 'Group';
  // Always also everyone we are connected to: nobody hears us without being seen here.
  const members = useMemo(
    () => [...new Set([...memberIds(call?.groupMembers || group.members), ...Object.keys(media.peerStates || {})])],
    [call?.groupMembers, group.members, media.peerStates],
  );
  const status = call?.status || 'ended';

  const [duration, setDuration] = useState(0);
  const [voiceFx, setVoiceFx] = useState('none');
  const [voiceFxVisible, setVoiceFxVisible] = useState(false);
  const [soonVisible, showSoon] = useComingSoon();
  const toggleFx = IN_CALL_FX ? setVoiceFxVisible : showSoon;
  const [verifyVisible, setVerifyVisible] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [headerBottom, setHeaderBottom] = useState(0);
  const [controlsTop, setControlsTop] = useState(0);
  const [page, setPage] = useState(0);
  // Where the tiles ended up on screen (see the floating window below).
  const boxes = useRef({});
  const coverRef = useRef(null);
  const [, moveFloating] = useState(0);
  const placed = (id, e) => {
    boxes.current[id] = e.nativeEvent.layout;
    if (id === coverRef.current || id.startsWith('grid')) moveFloating((n) => n + 1);
  };

  const muted = !!call?.muted;
  const speakerOn = call?.speaker != null ? !!call.speaker : call?.type === 'video';
  const videoOn = call?.videoOn != null ? !!call.videoOn : call?.type === 'video';

  const leftRef = useRef(false);
  useEffect(() => {
    if (call || leftRef.current) return;
    leftRef.current = true;
    if (navigation && navigation.canGoBack()) navigation.goBack();
  }, [call, navigation]);

  useEffect(() => {
    if (status !== 'connected' || !call?.connectedAt) return undefined;
    const tick = () => setDuration(Math.max(0, Math.floor((Date.now() - call.connectedAt) / 1000)));
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [status, call?.connectedAt]);

  useEffect(() => { callSession.setMinimized(false); }, []);

  const remoteVideoCount = Object.entries(media.remotes || {})
    .filter(([pid, st]) => st && st.getVideoTracks && st.getVideoTracks().length
      && !(media.peerVideoOff && media.peerVideoOff[pid])).length;
  const anyVideo = (videoOn && !!media.local) || remoteVideoCount > 0;

  const hideTimerRef = useRef(null);
  const clearHideTimer = useCallback(() => {
    if (hideTimerRef.current) { clearTimeout(hideTimerRef.current); hideTimerRef.current = null; }
  }, []);
  const scheduleHide = useCallback(() => {
    clearHideTimer();
    if (anyVideo && status === 'connected') {
      hideTimerRef.current = setTimeout(() => setControlsVisible(false), 4000);
    }
  }, [anyVideo, status, clearHideTimer]);
  const toggleControls = useCallback(() => {
    setControlsVisible((v) => {
      const next = !v;
      if (next) scheduleHide(); else clearHideTimer();
      return next;
    });
  }, [scheduleHide, clearHideTimer]);
  useEffect(() => {
    setControlsVisible(true);
    scheduleHide();
    return clearHideTimer;
  }, [anyVideo, status, scheduleHide, clearHideTimer]);

  const formatTimer = (sec) => {
    const min = Math.floor(sec / 60).toString().padStart(2, '0');
    const ss = (sec % 60).toString().padStart(2, '0');
    return `${min}:${ss}`;
  };

  const handleEnd = useCallback(() => {
    callSession.hangup();
    if (!leftRef.current) {
      leftRef.current = true;
      if (navigation && navigation.canGoBack()) navigation.goBack();
    }
  }, [navigation]);
  // Fallback: never stay on a finished call (remote hang-up, failure…).
  useEffect(() => {
    if (call?.status !== 'ended') return undefined;
    const t = setTimeout(() => {
      if (leftRef.current) return;
      leftRef.current = true;
      if (navigation && navigation.canGoBack()) navigation.goBack();
    }, 1800);
    return () => clearTimeout(t);
  }, [call?.status, navigation]);
  const handleBack = useCallback(() => {
    callSession.setMinimized(true);
    if (navigation) navigation.goBack();
  }, [navigation]);

  const participantList = useMemo(() => {
    const myId = state.myId;
    return members
      .filter((m) => m !== myId)
      .map((m) => {
        const c = state.contacts?.[m] || {};
        const remote = media.remotes?.[m] || null;
        // Off once they switch their camera off (else their tile freezes).
        const hasVideo = !!(remote && remote.getVideoTracks && remote.getVideoTracks().length)
          && !(media.peerVideoOff && media.peerVideoOff[m]);
        return {
          id: m,
          name: c.name || c.alias || shortId(m),
          stream: hasVideo ? remote : null,
          isConnected: media.peerStates?.[m] === 'connected',
          isContact: !!c.publicKey,
        };
      });
  }, [members, state.myId, state.contacts, media.remotes, media.peerStates, media.peerVideoOff]);

  const connectedCount = participantList.filter((p) => p.isConnected).length;
  const controlsBottom = Math.max(40, insets.bottom + 16);

  // Tiles: everyone else, plus your own camera as a tile (not a floating
  // preview on top of theirs). When anyone has video, every tile is sized to
  // fit the space between the header and the controls — nothing overlaps.
  const selfTile = videoOn && media.local
    ? [{ id: 'self', name: 'You', stream: media.local, isConnected: true, self: true }] : [];
  const tiles = [...participantList, ...selfTile];
  const tilesHaveVideo = tiles.some((t) => t.stream);
  // The members sit in the space between the header (name, status, "end-to-
  // end encrypted") and the buttons, measured on screen, with a margin on
  // both sides, so they can never touch either. With video and the buttons
  // hidden, they get the whole screen.
  const GAP = 18;
  const estHeaderBottom = Math.max(80, insets.top + 70) + 118;
  const estControlsTop = WINDOW.height - controlsBottom - CONTROLS_HEIGHT;
  const gridTop = controlsVisible ? (headerBottom || estHeaderBottom) + GAP : insets.top + 16;
  const gridBottomY = controlsVisible ? (controlsTop || estControlsTop) - GAP : WINDOW.height - insets.bottom - 16;
  const areaW = WINDOW.width - 24;
  const areaH = Math.max(100, gridBottomY - gridTop);
  const visibleAreaH = Math.max(100, ((controlsTop || estControlsTop) - GAP) - ((headerBottom || estHeaderBottom) + GAP));
  const plan = planLayout(tiles.length, areaW, areaH, tilesHaveVideo, visibleAreaH);
  const pageCount = plan.pages;
  const curPage = Math.min(page, pageCount - 1);
  const pages = [];
  for (let i = 0; i < pageCount; i++) pages.push(tiles.slice(i * plan.perPage, (i + 1) * plan.perPage));
  const cell = plan.fit ? plan.fit.cell : null;
  const avatar = plan.fit && !tilesHaveVideo ? plan.fit.size : 74;
  // The floating window (PiP) shows the one who talks. It is one view that
  // stays and only changes video: iOS cannot open a new window from the Home
  // Screen. In the app it lies hidden right behind that member's tile, so the
  // window grows out of the tile; if the tile is on another page, behind
  // another video on this one.
  const floating = callSession.floatingPeer();
  const floatStream = floating ? media.remotes[floating] : null;
  const onPage = pages[curPage] || [];
  const cover = floatStream ? onPage.find((p) => p.id === floating && p.stream)
    || onPage.find((p) => p.stream && !p.self) || onPage.find((p) => p.stream) : null;
  coverRef.current = cover ? cover.id : null;
  const box = cover && boxes.current[cover.id];
  const gridBox = boxes.current['grid' + curPage];
  const pageX = curPage * WINDOW.width;
  const floatFrame = box && gridBox
    ? { left: pageX + gridBox.x + box.x + 5, top: gridBox.y + box.y + 5, width: box.width - 10, height: box.height - 10 }
    : { left: pageX + WINDOW.width / 2, top: areaH / 2, width: 2, height: 2 }; // 2 pt is invisible

  return (
    <View style={s.container}>
      <StatusBar barStyle="light-content" backgroundColor="#000" />

      <Pressable style={s.touchArea} onPress={toggleControls}>
        <CallBackground />
      </Pressable>

      <View style={[gridStyles.area, { top: gridTop, height: areaH }]} pointerEvents="box-none">
        <ScrollView
          horizontal
          pagingEnabled
          scrollEnabled={pageCount > 1}
          showsHorizontalScrollIndicator={false}
          onMomentumScrollEnd={(e) => setPage(Math.round(e.nativeEvent.contentOffset.x / WINDOW.width))}
        >
          {floatStream ? (
            <View key="floating" pointerEvents="none" style={[gridStyles.floating, floatFrame]}>
              <RTCView streamURL={floatStream.toURL()} style={StyleSheet.absoluteFill} objectFit="cover" zOrder={0} iosPIP={WINDOW_ONLY} />
            </View>
          ) : null}
          {pages.map((list, i) => (
            <Pressable key={i} onPress={toggleControls} style={[gridStyles.page, { width: WINDOW.width, height: areaH }]}>
              <View style={[gridStyles.grid, { width: areaW }]} onLayout={(e) => placed('grid' + i, e)}>
                {list.map((p) => (
                  <PeerTile key={p.id} peerId={p.id} name={p.name} stream={p.stream} isConnected={p.isConnected}
                    cell={cell} avatar={avatar} live={Math.abs(i - curPage) === 0}
                    self={p.self} onFlip={p.self ? () => callSession.switchCamera() : undefined}
                    onLayout={(e) => placed(p.id, e)} />
                ))}
              </View>
            </Pressable>
          ))}
        </ScrollView>
        {pageCount > 1 ? (
          <View style={gridStyles.dots} pointerEvents="none">
            {pages.map((_, i) => (
              <View key={i} style={[gridStyles.pageDot, i === curPage && gridStyles.pageDotOn]} />
            ))}
          </View>
        ) : null}
      </View>

      <CallingPulse active={status === 'calling' || status === 'answering'} />

      {controlsVisible ? (
        <View style={[s.topBar, { top: Math.max(14, insets.top + 4) }]}>
          <Pressable style={s.topBackBtn} onPress={handleBack}>
            <BackIcon size={20} color={CALL_COLORS.accent} />
          </Pressable>
        </View>
      ) : null}

      {controlsVisible ? (
        <View pointerEvents="none" style={[s.headerInfo, { top: Math.max(80, insets.top + 70) }]}
          onLayout={(e) => { const l = e.nativeEvent.layout; setHeaderBottom(l.y + l.height); }}>
          <Text style={[s.statusText, status === 'connected' && { color: CALL_COLORS.accent }]}>
            {STATUS_TEXT[status] || 'connecting…'}
          </Text>
          <Text style={s.nameText} numberOfLines={1}>{groupName}</Text>
          {status === 'connected' ? <Text style={s.timerText}>{formatTimer(duration)}</Text> : null}
          <Text style={s.participantCount}>
            {connectedCount} / {participantList.length} connected
          </Text>
          <View style={s.encryptionBadge}>
            <Text style={s.encryptionText}>END-TO-END ENCRYPTED</Text>
          </View>
        </View>
      ) : null}


      <VoiceFxPanel
        visible={voiceFxVisible && controlsVisible}
        currentFx={voiceFx}
        bottom={controlsBottom + CONTROLS_HEIGHT + 4}
        onSelect={(fx) => { setVoiceFx(fx); setVoiceFxVisible(false); }}
      />

      {verifyVisible ? (
        <Pressable style={s.sheetBackdrop} onPress={() => setVerifyVisible(false)}>
          <View style={[s.sheet, { paddingBottom: insets.bottom + 16 }]}>
            <Text style={s.sheetTitle}>VERIFY PARTICIPANT</Text>
            {participantList.map((p) => (
              <Pressable
                key={p.id}
                style={s.sheetRow}
                onPress={() => {
                  setVerifyVisible(false);
                  if (p.isContact && navigation) {
                    callSession.setMinimized(true);
                    navigation.navigate('VerifyContact', { contactId: p.id });
                  }
                }}
              >
                <View style={[gridStyles.dot, { backgroundColor: p.isConnected ? CALL_COLORS.accent : CALL_COLORS.fgDim }]} />
                <Text style={s.sheetName} numberOfLines={1}>{p.name}</Text>
                <Text style={s.sheetHint}>{p.isContact ? 'verify ›' : 'not a contact'}</Text>
              </Pressable>
            ))}
          </View>
        </Pressable>
      ) : null}

      {controlsVisible ? (
        <View style={[s.controls, { bottom: controlsBottom }]}
          onLayout={(e) => setControlsTop(e.nativeEvent.layout.y)}>
          <View style={s.controlRow}>
            <CallControl
              IconComponent={speakerOn ? SpeakerIcon : SpeakerOffIcon}
              label="Speaker"
              active={speakerOn}
              onPress={() => callSession.setSpeaker(!speakerOn)}
            />
            <CallControl
              IconComponent={VideoIcon}
              label="Video"
              active={videoOn}
              video
              onPress={() => callSession.setVideo(!videoOn)}
            />
            <CallControl
              IconComponent={muted ? MicOffIcon : MicIcon}
              label="Mute"
              active={muted}
              muted={muted}
              onPress={() => callSession.setMuted(!muted)}
            />
          </View>
          <View style={s.controlRow}>
            <CallControl
              IconComponent={MusicIcon}
              label="Voice"
              active={voiceFxVisible}
              onPress={() => toggleFx((v) => !v)}
            />
            <CallControl IconComponent={PhoneOffIcon} label="End" danger onPress={handleEnd} />
            <CallControl IconComponent={ShieldIcon} label="Verify" onPress={() => setVerifyVisible(true)} />
          </View>
        </View>
      ) : null}
      <ComingSoonPill visible={soonVisible} />
    </View>
  );
}

const s = StyleSheet.create({
  container: { flex: 1, backgroundColor: CALL_COLORS.bg },
  touchArea: { ...StyleSheet.absoluteFillObject, zIndex: 0 },
  topBar: {
    position: 'absolute', top: 50, left: 0, right: 0,
    flexDirection: 'row', paddingHorizontal: 16, zIndex: 10,
  },
  topBackBtn: {
    width: 40, height: 40, borderRadius: 20,
    backgroundColor: 'rgba(46,204,77,0.12)',
    borderWidth: 1, borderColor: 'rgba(46,204,77,0.3)',
    alignItems: 'center', justifyContent: 'center',
  },
  headerInfo: {
    position: 'absolute', top: 110, left: 0, right: 0,
    alignItems: 'center', zIndex: 10,
  },
  statusText: {
    fontFamily: 'JetBrainsMono-Regular', fontSize: 13,
    color: CALL_COLORS.fgDim, letterSpacing: 0.8,
  },
  nameText: {
    fontFamily: 'JetBrainsMono-Regular', fontSize: 32, fontWeight: '400',
    color: CALL_COLORS.accent, letterSpacing: 0, marginTop: 6, textAlign: 'center',
  },
  timerText: {
    fontFamily: 'JetBrainsMono-Regular', fontSize: 13,
    color: CALL_COLORS.fgDim, marginTop: 2, opacity: 0.7,
  },
  participantCount: {
    fontFamily: 'JetBrainsMono-Regular', fontSize: 11,
    color: CALL_COLORS.fgDim, marginTop: 4, opacity: 0.6,
  },
  encryptionBadge: { marginTop: 10 },
  sheetBackdrop: {
    ...StyleSheet.absoluteFillObject, zIndex: 50,
    backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end',
  },
  sheet: {
    backgroundColor: '#0f1310', borderTopLeftRadius: 16, borderTopRightRadius: 16,
    borderWidth: 1, borderColor: 'rgba(46,204,77,0.3)', paddingTop: 16, paddingHorizontal: 16,
  },
  sheetTitle: {
    fontFamily: 'JetBrainsMono-Regular', fontSize: 10, letterSpacing: 2,
    color: CALL_COLORS.fgDim, marginBottom: 8,
  },
  sheetRow: {
    flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: 'rgba(255,255,255,0.08)',
  },
  sheetName: { flex: 1, fontFamily: 'JetBrainsMono-Regular', fontSize: 14, color: CALL_COLORS.fg },
  sheetHint: { fontFamily: 'JetBrainsMono-Regular', fontSize: 11, color: CALL_COLORS.accent },
  encryptionText: {
    fontFamily: 'JetBrainsMono-Regular', fontSize: 9,
    color: CALL_COLORS.fgDim, letterSpacing: 1.5,
    textTransform: 'uppercase', opacity: 0.7,
  },
  controls: {
    position: 'absolute', bottom: 50, left: 0, right: 0,
    paddingHorizontal: 20, zIndex: 10,
  },
  controlRow: {
    flexDirection: 'row', justifyContent: 'space-around',
    alignItems: 'center', marginBottom: 20,
  },
});
