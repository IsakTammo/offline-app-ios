import React, { useState, useCallback, useEffect, useRef } from 'react';
import {
  View,
  Text,
  Pressable,
  StyleSheet,
  Dimensions,
  PanResponder,
  Animated,
  Easing,
  StatusBar,
  AppState,
} from 'react-native';
import Svg, { Defs, RadialGradient, Stop, Rect, Polyline, Line } from 'react-native-svg';
import { useApp } from '../state/store';
import { shortId } from '../utils/helpers';
import {
  BackIcon, VideoIcon, MicIcon, MicOffIcon,
  SpeakerIcon, SpeakerOffIcon, FlipCameraIcon, ShieldIcon, PhoneOffIcon, MusicIcon,
} from '../components/Icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { RTCView } from 'react-native-webrtc';
import callSession from '../services/callSession';

// Always dark colors for the call screen regardless of app theme
// Picture-in-Picture: leaving the app during a video call keeps their video
// in a floating window (like FaceTime); it closes when you come back.
// For a moment after coming back from the Home Screen, iOS is still handing
// the picture-in-picture window back and restarting the camera; showing our
// own camera then flashed a big self-view. Hold our own video back briefly.
export function useJustResumed(ms = 900) {
  const [resuming, setResuming] = useState(false);
  useEffect(() => {
    let prev = AppState.currentState;
    let t = null;
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active' && prev !== 'active') {
        setResuming(true);
        clearTimeout(t);
        t = setTimeout(() => setResuming(false), ms);
      }
      prev = next;
    });
    return () => { clearTimeout(t); sub.remove(); };
  }, [ms]);
  return resuming;
}

export const PIP_OPTIONS = {
  enabled: true,
  startAutomatically: true,
  stopAutomatically: true,
  preferredSize: { width: 720, height: 1280 },
};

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

const CONTROL_SIZE = 66;
const PIP_WIDTH = 95;
const PIP_HEIGHT = 170;

const WINDOW = Dimensions.get('window');

// ============ CONTROL BUTTON ============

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
    <View style={controlStyles.wrap}>
      <Pressable
        style={[controlStyles.btn, { backgroundColor: bg }, shadow]}
        onPress={onPress}
      >
        {IconComponent && <IconComponent size={26} color={iconColor} />}
      </Pressable>
      <Text style={controlStyles.label}>{label}</Text>
    </View>
  );
}

const controlStyles = StyleSheet.create({
  wrap: {
    alignItems: 'center',
    gap: 8,
  },
  btn: {
    width: CONTROL_SIZE,
    height: CONTROL_SIZE,
    borderRadius: CONTROL_SIZE / 2,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: CALL_COLORS.controlBorder,
  },
  label: {
    fontSize: 11,
    color: CALL_COLORS.fgDim,
    fontFamily: 'JetBrainsMono-Regular',
    letterSpacing: 0.5,
    opacity: 0.85,
  },
});

// Answered while the call was already being connected, we have sound first and
// the camera a moment later. A video view looks for the camera only when it is
// made, so our own picture stayed black until the camera was turned off and on.
// With this as its key the view is made again when the camera starts.
export function cameraKey(stream) {
  const track = stream && stream.getVideoTracks()[0];
  return track ? 'camera-' + track.id : 'no-camera';
}

// ============ LOCAL PIP (DRAGGABLE) ============
// Web-app PiP: 95×170 top-right, draggable, flip button inside at the bottom
// centre, tap (without dragging) → onPress (expand to split screen).

export function LocalPip({ visible, stream, onFlip, onPress, mirror = true, top = 60 }) {
  const startX = WINDOW.width - PIP_WIDTH - 14;
  const pan = useRef(new Animated.ValueXY({ x: startX, y: top })).current;
  const onPressRef = useRef(onPress);
  onPressRef.current = onPress;

  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderGrant: () => {
        pan.setOffset({ x: pan.x._value, y: pan.y._value });
        pan.setValue({ x: 0, y: 0 });
      },
      onPanResponderMove: Animated.event(
        [null, { dx: pan.x, dy: pan.y }],
        { useNativeDriver: false }
      ),
      onPanResponderRelease: (_e, g) => {
        pan.flattenOffset();
        if (Math.abs(g.dx) < 6 && Math.abs(g.dy) < 6) {
          if (onPressRef.current) onPressRef.current();
          return;
        }
        // Keep it on screen, snapped to the nearest side.
        const x = pan.x._value + PIP_WIDTH / 2 < WINDOW.width / 2 ? 14 : startX;
        const y = Math.min(Math.max(pan.y._value, top), WINDOW.height - PIP_HEIGHT - 40);
        Animated.spring(pan, { toValue: { x, y }, useNativeDriver: false, friction: 7 }).start();
      },
    })
  ).current;

  if (!visible) return null;
  // Shown straight away when you come back to the app (it used to hide for
  // a second while picture-in-picture handed back; that hand-back is now
  // immediate, see scripts/patch-webrtc-pip.js).
  const showStream = !!stream;

  return (
    <Animated.View
      style={[
        pipStyles.container,
        { transform: pan.getTranslateTransform() },
      ]}
      {...panResponder.panHandlers}
    >
      {showStream ? (
        <RTCView
          key={cameraKey(stream)}
          streamURL={stream.toURL()}
          style={pipStyles.rtcView}
          objectFit="cover"
          mirror={mirror}
          zOrder={1}
        />
      ) : (
        <View style={pipStyles.placeholder}>
          <Text style={pipStyles.placeholderText}>You</Text>
        </View>
      )}
      {onFlip ? (
        <Pressable style={pipStyles.flipBtn} onPress={onFlip} hitSlop={8} accessibilityLabel="Flip camera">
          <FlipCameraIcon size={18} color="#fff" />
        </Pressable>
      ) : null}
    </Animated.View>
  );
}

const pipStyles = StyleSheet.create({
  container: {
    position: 'absolute',
    width: PIP_WIDTH,
    height: PIP_HEIGHT,
    borderRadius: 18,
    overflow: 'hidden',
    backgroundColor: '#0c0f0c',
    zIndex: 30,
    shadowColor: '#000',
    shadowOpacity: 0.35,
    shadowRadius: 9,
    shadowOffset: { width: 0, height: 4 },
  },
  placeholder: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  placeholderText: {
    color: CALL_COLORS.fgDim,
    fontFamily: 'JetBrainsMono-Regular',
    fontSize: 12,
  },
  rtcView: {
    flex: 1,
  },
  flipBtn: {
    position: 'absolute',
    bottom: 10,
    alignSelf: 'center',
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: 'rgba(0,0,0,0.55)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.18)',
    alignItems: 'center',
    justifyContent: 'center',
  },
});

// ============ VOICE FX PANEL ============

// Live voice effects in calls need native audio processing inside WebRTC,
// which isn't built yet. The button stays hidden until it really changes the
// voice (voice MESSAGES have working effects).
export const IN_CALL_FX = false;

// Until in-call voice effects ship, the button stays and says so.
export function useComingSoon() {
  const [visible, setVisible] = useState(false);
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  const show = useCallback(() => {
    setVisible(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setVisible(false), 1800);
  }, []);
  return [visible, show];
}

export function ComingSoonPill({ visible }) {
  if (!visible) return null;
  return (
    <View pointerEvents="none" style={{ position: 'absolute', top: '45%', left: 0, right: 0, alignItems: 'center', zIndex: 50 }}>
      <View style={{ backgroundColor: 'rgba(5,7,5,0.88)', borderColor: 'rgba(46,204,77,0.45)', borderWidth: 1, borderRadius: 20, paddingHorizontal: 18, paddingVertical: 10 }}>
        <Text style={{ color: '#fff', fontSize: 13, fontWeight: '600' }}>Voice effects in calls · coming soon</Text>
      </View>
    </View>
  );
}

export function VoiceFxPanel({ visible, currentFx, onSelect, bottom }) {
  if (!visible) return null;

  const effects = [
    { id: 'none', label: 'Normal' },
    { id: 'deep', label: 'Deep' },
    { id: 'robot', label: 'Robot' },
  ];

  return (
    <View style={[fxStyles.container, { bottom }]}>
      <Text style={fxStyles.title}>Voice effect</Text>
      <View style={fxStyles.grid}>
        {effects.map((fx) => (
          <Pressable
            key={fx.id}
            style={[fxStyles.btn, fx.id === currentFx && fxStyles.btnActive]}
            onPress={() => onSelect(fx.id)}
          >
            <Text style={[fxStyles.btnText, fx.id === currentFx && fxStyles.btnTextActive]}>
              {fx.label}
            </Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

const fxStyles = StyleSheet.create({
  container: {
    position: 'absolute',
    left: 16,
    right: 16,
    backgroundColor: 'rgba(0,0,0,0.6)',
    borderRadius: 14,
    padding: 14,
    borderWidth: 1,
    borderColor: 'rgba(46,204,77,0.3)',
    zIndex: 20,
  },
  title: {
    color: CALL_COLORS.fgDim,
    fontFamily: 'JetBrainsMono-Regular',
    fontSize: 9,
    textTransform: 'uppercase',
    letterSpacing: 2,
    marginBottom: 10,
  },
  grid: {
    flexDirection: 'row',
    gap: 6,
  },
  btn: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 8,
    alignItems: 'center',
    backgroundColor: 'rgba(46,204,77,0.05)',
    borderWidth: 1,
    borderColor: 'rgba(46,204,77,0.25)',
  },
  btnActive: {
    backgroundColor: CALL_COLORS.accent,
    borderColor: CALL_COLORS.accent,
  },
  btnText: {
    color: CALL_COLORS.fg,
    fontFamily: 'JetBrainsMono-Regular',
    fontSize: 12,
  },
  btnTextActive: {
    color: '#000',
    fontWeight: '700',
  },
});

// Height of the two control rows (button + gap + label + row margin).
export const CONTROLS_HEIGHT = 2 * (CONTROL_SIZE + 8 + 15 + 20);

// The web app's "calling" ring: a 240px circle that grows 0.5→2× and fades,
// every 2s, centred at 35% of the screen height.
// Sound wave in a voice call: the same 23 green bars as the App Store
// picture. It moves with the other person's voice, read from the call's
// receive statistics a few times a second; when they are quiet it rests low.
const WAVE_BARS = 23;
const WAVE_MAX = Array.from({ length: WAVE_BARS }, (_, i) =>
  8 + Math.round(Math.abs(Math.sin(i * 0.62) * Math.cos(i * 0.23)) * 62));
const WAVE_OPACITY = Array.from({ length: WAVE_BARS }, (_, i) => 0.35 + (i % 5) * 0.13);
const WAVE_REST = 0.12;

export function RemoteWave({ active }) {
  const bars = useRef(WAVE_MAX.map(() => new Animated.Value(WAVE_REST))).current;
  useEffect(() => {
    if (!active) return undefined;
    let alive = true;
    let smooth = 0;
    let tick = 0;
    const run = async () => {
      if (!alive) return;
      const raw = await callSession.remoteAudioLevel();
      if (!alive) return;
      // Speech levels are small numbers: ignore line hiss, lift talking to fill the bars.
      const lvl = Math.min(1, Math.max(0, Math.sqrt(raw) - 0.12) * 2.6);
      smooth = lvl > smooth ? smooth * 0.35 + lvl * 0.65 : smooth * 0.7 + lvl * 0.3;
      tick += 1;
      const anims = bars.map((b, i) => {
        const wobble = 0.75 + 0.25 * Math.sin(tick * 0.9 + i * 1.3);
        const target = Math.max(WAVE_REST, Math.min(1, smooth * wobble + WAVE_REST * (1 - smooth)));
        return Animated.timing(b, { toValue: target, duration: 160, easing: Easing.out(Easing.quad), useNativeDriver: true });
      });
      Animated.parallel(anims).start();
    };
    run();
    const t = setInterval(run, 170);
    return () => {
      alive = false;
      clearInterval(t);
      bars.forEach((b) => Animated.timing(b, { toValue: WAVE_REST, duration: 200, useNativeDriver: true }).start());
    };
  }, [active, bars]);
  if (!active) return null;
  return (
    <View pointerEvents="none" style={s.wave}>
      {bars.map((b, i) => (
        <Animated.View
          key={i}
          style={[s.waveBar, {
            height: WAVE_MAX[i],
            opacity: WAVE_OPACITY[i],
            transform: [{ scaleY: b }],
          }]}
        />
      ))}
    </View>
  );
}

export function CallingPulse({ active }) {
  const a = useRef(new Animated.Value(0)).current;
  const b = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (!active) { a.setValue(0); b.setValue(0); return undefined; }
    const mk = (v) => Animated.loop(Animated.timing(v, {
      toValue: 1, duration: 2000, easing: Easing.out(Easing.ease), useNativeDriver: true,
    }));
    const l1 = mk(a);
    l1.start();
    const t = setTimeout(() => mk(b).start(), 1000);
    return () => { clearTimeout(t); l1.stop(); a.stopAnimation(); b.stopAnimation(); a.setValue(0); b.setValue(0); };
  }, [active, a, b]);
  if (!active) return null;
  const ring = (v) => ({
    opacity: v.interpolate({ inputRange: [0, 1], outputRange: [0.7, 0] }),
    transform: [{ scale: v.interpolate({ inputRange: [0, 1], outputRange: [0.5, 2] }) }],
  });
  return (
    <View pointerEvents="none" style={pulseStyles.wrap}>
      <Animated.View style={[pulseStyles.ring, ring(a)]} />
      <Animated.View style={[pulseStyles.ring, ring(b)]} />
    </View>
  );
}

const pulseStyles = StyleSheet.create({
  wrap: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: WINDOW.height * 0.35 - 120,
    height: 240,
    alignItems: 'center',
    zIndex: 1,
  },
  ring: {
    position: 'absolute',
    width: 240,
    height: 240,
    borderRadius: 120,
    borderWidth: 2,
    borderColor: CALL_COLORS.accent,
  },
});

// ============ MAIN CALL SCREEN ============

const STATUS_TEXT = {
  calling: 'calling…',
  answering: 'connecting…',
  connected: '● connected',
  ended: 'call ended',
};
const END_TEXT = {
  declined: 'declined',
  busy: 'busy',
  noanswer: 'no answer',
  missed: 'missed',
  failed: 'call failed',
  lost: 'connection lost',
};

function useCallMedia() {
  const [, force] = useState(0);
  useEffect(() => callSession.subscribe(() => force((n) => n + 1)), []);
  return callSession.media;
}

export default function CallScreen({ route, navigation }) {
  const { state } = useApp();
  const insets = useSafeAreaInsets();
  const call = state.call;
  const media = useCallMedia();

  const contactId = call?.peerId || route?.params?.contactId;
  const contact = state.contacts[contactId] || {};
  const peerName = contact.name || contact.alias || shortId(contactId);
  const status = call?.status || 'ended';

  const [duration, setDuration] = useState(0);
  const [voiceFx, setVoiceFx] = useState('none');
  const [voiceFxVisible, setVoiceFxVisible] = useState(false);
  const [soonVisible, showSoon] = useComingSoon();
  const toggleFx = IN_CALL_FX ? setVoiceFxVisible : showSoon;
  const [controlsVisible, setControlsVisible] = useState(true);

  const muted = !!call?.muted;
  const speakerOn = call?.speaker != null ? !!call.speaker : call?.type === 'video';
  const videoOn = call?.videoOn != null ? !!call.videoOn : call?.type === 'video';
  // Their camera counts as on only while they haven't switched it off (a
  // disabled track would otherwise freeze on its last frame).
  const remoteHasVideo = !!(media.remote && media.remote.getVideoTracks && media.remote.getVideoTracks().length)
    && !(call && media.peerVideoOff && media.peerVideoOff[call.peerId]);

  // Leave the screen when the call is gone.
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

  const handleVerify = useCallback(() => {
    if (navigation) navigation.navigate('VerifyContact', { contactId });
  }, [navigation, contactId]);

  // Auto-hide controls in a connected video call; tap toggles.
  const showVideo = remoteHasVideo && status === 'connected';
  const hideTimerRef = useRef(null);
  const clearHideTimer = useCallback(() => {
    if (hideTimerRef.current) { clearTimeout(hideTimerRef.current); hideTimerRef.current = null; }
  }, []);
  const scheduleHide = useCallback(() => {
    clearHideTimer();
  }, [showVideo, clearHideTimer]);
  const toggleControls = useCallback(() => {
    setControlsVisible((v) => {
      const next = !v;
      if (next) scheduleHide(); else clearHideTimer();
      return next;
    });
  }, [scheduleHide, clearHideTimer]);
  useEffect(() => {
    setControlsVisible(true);
    if (showVideo) scheduleHide(); else clearHideTimer();
    return clearHideTimer;
  }, [showVideo, scheduleHide, clearHideTimer]);

  const controlsBottom = Math.max(40, insets.bottom + 16);

  // ── Video mode (web app's .video-active / .calling.video-local-active) ──
  const videoMode = videoOn || remoteHasVideo;
  const [expanded, setExpanded] = useState(false);
  const [zoomSteps, setZoomSteps] = useState([1]);
  useEffect(() => { if (!videoOn || !remoteHasVideo) setExpanded(false); }, [videoOn, remoteHasVideo]);
  // Zoom presets inside the camera's real range (1×/2×/4×/8×), like the web.
  useEffect(() => {
    if (!expanded) return undefined;
    let alive = true;
    callSession.cameraZoomRange().then((r) => {
      if (!alive) return;
      const steps = [1, 2, 4, 8].filter((z) => z >= (r.min || 1) && z <= (r.max || 1));
      setZoomSteps(steps.length ? steps : [1]);
    });
    return () => { alive = false; };
  }, [expanded, media.frontCamera]);
  const cycleZoom = useCallback(() => {
    const i = zoomSteps.indexOf(media.zoom);
    const next = zoomSteps[(i + 1) % zoomSteps.length] || 1;
    callSession.setCameraZoom(next);
  }, [zoomSteps, media.zoom]);

  // "<name> turned on video — turn on your camera too?" Either answer keeps
  // the call going; audio-only on one side is fine.
  const videoAsk = call?.askVideo && !videoOn && status !== 'ended' ? (
    <View style={[s.askCard, { top: Math.max(70, insets.top + 60) }]}>
      <Text style={s.askTitle} numberOfLines={1}>{peerName} switched to video</Text>
      <Text style={s.askSub}>Turn on your camera too?</Text>
      <View style={s.askRow}>
        <Pressable style={[s.askBtn, s.askGhost]} onPress={() => callSession.dismissVideoAsk()}>
          <Text style={s.askGhostText}>Not now</Text>
        </Pressable>
        <Pressable style={[s.askBtn, s.askPrimary]} onPress={() => callSession.setVideo(true)}>
          <Text style={s.askPrimaryText}>Turn on camera</Text>
        </Pressable>
      </View>
    </View>
  ) : null;

  if (videoMode && status !== 'ended') {
    return (
      <View style={{ flex: 1, backgroundColor: '#000' }}>
      <VideoCallLayout
        insets={insets}
        status={status}
        endReason={call?.endReason}
        peerName={peerName}
        media={media}
        remoteHasVideo={remoteHasVideo}
        videoOn={videoOn}
        muted={muted}
        expanded={expanded}
        setExpanded={setExpanded}
        controlsVisible={controlsVisible}
        toggleControls={() => setControlsVisible((v) => !v)}
        voiceFx={voiceFx}
        setVoiceFx={setVoiceFx}
        voiceFxVisible={voiceFxVisible}
        setVoiceFxVisible={toggleFx}
        onBack={handleBack}
        onVerify={handleVerify}
        onEnd={handleEnd}
        zoomSteps={zoomSteps}
        onZoom={cycleZoom}
      />
      {videoAsk}
      <ComingSoonPill visible={soonVisible} />
      </View>
    );
  }
  const statusLabel = status === 'ended'
    ? (END_TEXT[call?.endReason] || STATUS_TEXT.ended)
    : (STATUS_TEXT[status] || 'connecting…');

  return (
    <View style={s.container}>
      <StatusBar barStyle="light-content" backgroundColor="#000" />

      <Pressable style={s.touchArea} onPress={toggleControls}>
        {showVideo ? (
          <RTCView streamURL={media.remote.toURL()} style={StyleSheet.absoluteFill} objectFit="cover" iosPIP={PIP_OPTIONS} />
        ) : (
          <CallBackground />
        )}
      </Pressable>

      <CallingPulse active={status === 'calling' || status === 'answering'} />
      <RemoteWave active={status === 'connected' && !showVideo && !call?.isGroup} />

      {controlsVisible ? (
        <View style={[s.topBar, { top: Math.max(14, insets.top + 4) }]}>
          <Pressable style={s.topBackBtn} onPress={handleBack}>
            <BackIcon size={20} color={CALL_COLORS.accent} />
          </Pressable>
        </View>
      ) : null}

      {controlsVisible || !showVideo ? (
        <View pointerEvents="none" style={[s.headerInfo, { top: Math.max(80, insets.top + 70) }]}>
          <Text style={[s.statusText, status === 'connected' && { color: CALL_COLORS.accent }]}>{statusLabel}</Text>
          <Text style={s.nameText} numberOfLines={1}>{peerName}</Text>
          {status === 'connected' ? <Text style={s.timerText}>{formatTimer(duration)}</Text> : null}
          <View style={s.encryptionBadge}>
            <Text style={s.encryptionText}>END-TO-END ENCRYPTED</Text>
          </View>
        </View>
      ) : null}

      <LocalPip
        visible={videoOn && !!media.local}
        stream={media.local}
        onFlip={() => callSession.switchCamera()}
      />
      {videoAsk}

      <VoiceFxPanel
        visible={voiceFxVisible && controlsVisible}
        currentFx={voiceFx}
        bottom={controlsBottom + CONTROLS_HEIGHT + 4}
        onSelect={(fx) => { setVoiceFx(fx); setVoiceFxVisible(false); }}
      />

      {controlsVisible ? (
        <View style={[s.controls, { bottom: controlsBottom }]}>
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
            <CallControl IconComponent={ShieldIcon} label="Verify" onPress={handleVerify} />
          </View>
        </View>
      ) : null}
      <ComingSoonPill visible={soonVisible} />
    </View>
  );
}

// ============ VIDEO LAYOUT (web app) ============
// Calling with camera on  → your camera full screen, flip button bottom-centre.
// Connected               → peer full screen, your PiP top-right (flip inside,
//                           tap it → split screen with zoom + flip).
// Top-left: back · name pill with status dot · verify shield.
// Right stack (bottom-up): End, Voice FX, Mute, Video. Tap screen hides chrome.

const STACK_BTN = 60;
const STACK_STEP = 74;

function StackBtn({ Icon, onPress, bg, color = '#fff', bottom, label }) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityLabel={label}
      style={[v.stackBtn, { bottom, backgroundColor: bg || 'rgba(0,0,0,0.55)' }]}
    >
      <Icon size={24} color={color} />
    </Pressable>
  );
}

function StatusDot({ state }) {
  const a = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    if (state !== 'connecting') { a.setValue(1); return undefined; }
    const loop = Animated.loop(Animated.sequence([
      Animated.timing(a, { toValue: 0.4, duration: 750, useNativeDriver: true }),
      Animated.timing(a, { toValue: 1, duration: 750, useNativeDriver: true }),
    ]));
    loop.start();
    return () => loop.stop();
  }, [state, a]);
  const color = state === 'connected' ? '#2ecc4d' : state === 'failed' ? '#dc3545' : '#f5a623';
  return <Animated.View style={[v.dot, { backgroundColor: color, shadowColor: color, opacity: a }]} />;
}

function VideoCallLayout({
  insets, status, endReason, peerName, media, remoteHasVideo, videoOn, muted,
  expanded, setExpanded, controlsVisible, toggleControls,
  voiceFx, setVoiceFx, voiceFxVisible, setVoiceFxVisible,
  onBack, onVerify, onEnd, zoomSteps, onZoom,
}) {
  const resuming = useJustResumed();
  const connected = status === 'connected';
  const showRemote = connected && remoteHasVideo && !!media.remote;
  const localFull = videoOn && !!media.local && !showRemote && !connected && !resuming;
  const showPip = videoOn && !!media.local && !localFull;
  const chrome = controlsVisible || !showRemote;
  const bottom = Math.max(20, insets.bottom + 12);
  const topY = Math.max(20, insets.top + 4);
  const dotState = connected ? 'connected' : (endReason === 'failed' || endReason === 'lost') ? 'failed' : 'connecting';
  const mirror = media.frontCamera !== false;

  // Split screen: peer on top, you on the bottom, zoom + flip on your half.
  if (expanded && showRemote && videoOn && media.local) {
    const half = WINDOW.height / 2;
    return (
      <View style={v.root}>
        <StatusBar barStyle="light-content" backgroundColor="#000" />
        <RTCView streamURL={media.remote.toURL()} style={[v.half, { top: 0, height: half }]} objectFit="cover" iosPIP={PIP_OPTIONS} />
        <RTCView key={cameraKey(media.local)} streamURL={media.local.toURL()} style={[v.half, { top: half, height: half }]} objectFit="cover" mirror={mirror} />
        <Pressable style={[v.zoomOut, { top: topY + 8 }]} onPress={() => setExpanded(false)} accessibilityLabel="Zoom out">
          <CollapseIcon />
        </Pressable>
        {zoomSteps.length > 1 ? (
          <Pressable style={[v.zoomChip, { bottom: bottom + 4 }]} onPress={onZoom} accessibilityLabel="Camera zoom">
            <Text style={v.zoomText}>{(media.zoom % 1 === 0 ? media.zoom : media.zoom.toFixed(1)) + 'x'}</Text>
          </Pressable>
        ) : null}
        <Pressable style={[v.flipBig, { bottom }]} onPress={() => callSession.switchCamera()} accessibilityLabel="Flip camera">
          <FlipCameraIcon size={22} color="#fff" />
        </Pressable>
      </View>
    );
  }

  return (
    <View style={v.root}>
      <StatusBar barStyle="light-content" backgroundColor="#000" />

      <Pressable style={StyleSheet.absoluteFill} onPress={showRemote ? toggleControls : undefined}>
        {showRemote ? (
          <RTCView streamURL={media.remote.toURL()} style={StyleSheet.absoluteFill} objectFit="cover" iosPIP={PIP_OPTIONS} />
        ) : localFull ? (
          <RTCView key={cameraKey(media.local)} streamURL={media.local.toURL()} style={StyleSheet.absoluteFill} objectFit="cover" mirror={mirror} />
        ) : (
          <CallBackground />
        )}
      </Pressable>

      {connected && !showRemote ? (
        <View pointerEvents="none" style={v.noPeer}>
          <VideoIcon size={40} color={CALL_COLORS.fgDim} />
          <Text style={v.noPeerText}>CAMERA OFF</Text>
        </View>
      ) : null}

      {chrome ? (
        <View style={[v.topBar, { top: topY }]} pointerEvents="box-none">
          <Pressable style={v.backBtn} onPress={onBack} accessibilityLabel="Back to chat">
            <BackIcon size={20} color={CALL_COLORS.accent} />
          </Pressable>
          <View style={v.pill}>
            <StatusDot state={dotState} />
            <Text style={v.pillText} numberOfLines={1}>
              {peerName}{connected ? '' : status === 'calling' ? ' · calling…' : ' · connecting…'}
            </Text>
          </View>
          <Pressable style={v.shieldBtn} onPress={onVerify} accessibilityLabel="Verify call">
            <ShieldIcon size={20} color="#fff" />
          </Pressable>
        </View>
      ) : null}

      <LocalPip
        visible={showPip}
        stream={media.local}
        mirror={mirror}
        top={topY}
        onFlip={chrome ? () => callSession.switchCamera() : null}
        onPress={showRemote ? () => setExpanded(true) : undefined}
      />

      {localFull && chrome ? (
        <Pressable style={[v.flipCenter, { bottom: bottom + 11 }]} onPress={() => callSession.switchCamera()} accessibilityLabel="Flip camera">
          <FlipCameraIcon size={18} color="#fff" />
        </Pressable>
      ) : null}

      {voiceFxVisible && chrome ? (
        <View style={[v.fxWrap, { bottom }]}>
          <VoiceFxPanel
            visible
            currentFx={voiceFx}
            bottom={0}
            onSelect={(fx) => { setVoiceFx(fx); setVoiceFxVisible(false); }}
          />
        </View>
      ) : null}

      {chrome ? (
        <>
          <StackBtn label="Video" Icon={VideoIcon} bottom={bottom + STACK_STEP * 3}
            bg={videoOn ? CALL_COLORS.accent : undefined} color={videoOn ? '#050705' : '#fff'}
            onPress={() => callSession.setVideo(!videoOn)} />
          <StackBtn label="Mute" Icon={muted ? MicOffIcon : MicIcon} bottom={bottom + STACK_STEP * 2}
            bg={muted ? CALL_COLORS.danger : undefined}
            onPress={() => callSession.setMuted(!muted)} />
          <StackBtn label="Voice effect" Icon={MusicIcon} bottom={bottom + STACK_STEP}
            bg={voiceFxVisible ? '#ffffff' : undefined} color={voiceFxVisible ? '#050705' : '#fff'}
            onPress={() => setVoiceFxVisible((x) => !x)} />
          <StackBtn label="End call" Icon={PhoneOffIcon} bottom={bottom} bg={CALL_COLORS.danger} onPress={onEnd} />
        </>
      ) : null}
    </View>
  );
}

function CollapseIcon() {
  return (
    <Svg width={20} height={20} viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round">
      <Polyline points="4 14 10 14 10 20" />
      <Polyline points="20 10 14 10 14 4" />
      <Line x1="14" y1="10" x2="21" y2="3" />
      <Line x1="3" y1="21" x2="10" y2="14" />
    </Svg>
  );
}

const v = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#000' },
  half: { position: 'absolute', left: 0, right: 0 },
  topBar: {
    position: 'absolute', left: 16, right: PIP_WIDTH + 24,
    flexDirection: 'row', alignItems: 'center', gap: 8, zIndex: 40,
  },
  backBtn: {
    width: 40, height: 40, borderRadius: 20,
    backgroundColor: 'rgba(46,204,77,0.18)', borderWidth: 1, borderColor: 'rgba(46,204,77,0.35)',
    alignItems: 'center', justifyContent: 'center',
  },
  pill: {
    flexShrink: 1, flexDirection: 'row', alignItems: 'center', gap: 8,
    height: 34, paddingHorizontal: 12, borderRadius: 17, backgroundColor: 'rgba(0,0,0,0.55)',
  },
  pillText: { color: '#fff', fontFamily: 'JetBrainsMono-Regular', fontSize: 13, fontWeight: '600', flexShrink: 1 },
  dot: { width: 9, height: 9, borderRadius: 4.5, shadowOpacity: 0.9, shadowRadius: 4, shadowOffset: { width: 0, height: 0 } },
  shieldBtn: {
    width: 40, height: 40, borderRadius: 20, backgroundColor: 'rgba(0,0,0,0.55)',
    borderWidth: 1, borderColor: 'rgba(255,255,255,0.18)', alignItems: 'center', justifyContent: 'center',
  },
  stackBtn: {
    position: 'absolute', right: 14, width: STACK_BTN, height: STACK_BTN, borderRadius: STACK_BTN / 2,
    borderWidth: 1, borderColor: 'rgba(255,255,255,0.18)', alignItems: 'center', justifyContent: 'center', zIndex: 40,
  },
  flipCenter: {
    position: 'absolute', alignSelf: 'center', left: WINDOW.width / 2 - 19,
    width: 38, height: 38, borderRadius: 19, backgroundColor: 'rgba(0,0,0,0.55)',
    borderWidth: 1, borderColor: 'rgba(255,255,255,0.18)', alignItems: 'center', justifyContent: 'center', zIndex: 40,
  },
  fxWrap: { position: 'absolute', left: 0, right: STACK_BTN + 18, height: 110, zIndex: 45 },
  noPeer: { ...StyleSheet.absoluteFillObject, alignItems: 'center', justifyContent: 'center', gap: 10 },
  noPeerText: { color: CALL_COLORS.fgDim, fontFamily: 'JetBrainsMono-Regular', fontSize: 12, letterSpacing: 1.5 },
  zoomOut: {
    position: 'absolute', left: 16, width: 38, height: 38, borderRadius: 19,
    backgroundColor: 'rgba(0,0,0,0.55)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.2)',
    alignItems: 'center', justifyContent: 'center', zIndex: 70,
  },
  flipBig: {
    position: 'absolute', right: 16, width: 44, height: 44, borderRadius: 22,
    backgroundColor: 'rgba(0,0,0,0.55)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.18)',
    alignItems: 'center', justifyContent: 'center', zIndex: 70,
  },
  zoomChip: {
    position: 'absolute', left: 16, paddingHorizontal: 14, paddingVertical: 8, borderRadius: 18,
    backgroundColor: 'rgba(30,30,30,0.75)', zIndex: 70,
  },
  zoomText: { color: '#fff', fontFamily: 'JetBrainsMono-Bold', fontSize: 13, fontWeight: '700' },
});

const s = StyleSheet.create({
  askCard: {
    position: 'absolute', left: 16, right: 16, zIndex: 50, elevation: 50,
    backgroundColor: 'rgba(12,16,12,0.94)', borderRadius: 18, borderWidth: 1,
    borderColor: 'rgba(60,255,140,0.35)', padding: 16,
  },
  askTitle: { color: '#fff', fontSize: 15, fontWeight: '700' },
  askSub: { color: 'rgba(255,255,255,0.7)', fontSize: 13, marginTop: 4 },
  askRow: { flexDirection: 'row', marginTop: 14 },
  askBtn: { flex: 1, borderRadius: 12, paddingVertical: 11, alignItems: 'center' },
  askGhost: { backgroundColor: 'rgba(255,255,255,0.1)', marginRight: 10 },
  askGhostText: { color: '#fff', fontSize: 14, fontWeight: '600' },
  askPrimary: { backgroundColor: CALL_COLORS.accent },
  askPrimaryText: { color: '#050705', fontSize: 14, fontWeight: '700' },
  container: {
    flex: 1,
    backgroundColor: CALL_COLORS.bg,
  },
  touchArea: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 0,
  },
  pulseRing: {
    position: 'absolute',
    top: '35%',
    left: '50%',
    width: 240,
    height: 240,
    marginLeft: -120,
    marginTop: -120,
    borderRadius: 120,
    borderWidth: 2,
    borderColor: CALL_COLORS.accent,
    backgroundColor: 'transparent',
  },
  avatarArea: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  topBar: {
    position: 'absolute',
    top: 50,
    left: 0,
    right: 0,
    flexDirection: 'row',
    paddingHorizontal: 16,
    zIndex: 10,
  },
  topBackBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: 'rgba(46,204,77,0.12)',
    borderWidth: 1,
    borderColor: 'rgba(46,204,77,0.3)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  wave: {
    position: 'absolute',
    top: '40%',
    left: 0,
    right: 0,
    height: 80,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 3,
  },
  waveBar: {
    width: 5,
    marginHorizontal: 2.5,
    borderRadius: 3,
    backgroundColor: CALL_COLORS.accent,
  },
  headerInfo: {
    position: 'absolute',
    top: 110,
    left: 0,
    right: 0,
    alignItems: 'center',
    zIndex: 10,
  },
  statusText: {
    fontFamily: 'JetBrainsMono-Regular',
    fontSize: 13,
    color: CALL_COLORS.fgDim,
    letterSpacing: 0.8,
  },
  nameText: {
    fontFamily: 'JetBrainsMono-Regular',
    fontSize: 32,
    fontWeight: '400',
    color: CALL_COLORS.accent,
    letterSpacing: 0,
    marginTop: 6,
    textAlign: 'center',
  },
  timerText: {
    fontFamily: 'JetBrainsMono-Regular',
    fontSize: 13,
    color: CALL_COLORS.fgDim,
    marginTop: 2,
    opacity: 0.7,
  },
  encryptionBadge: {
    marginTop: 10,
  },
  encryptionText: {
    fontFamily: 'JetBrainsMono-Regular',
    fontSize: 9,
    color: CALL_COLORS.fgDim,
    letterSpacing: 1.5,
    textTransform: 'uppercase',
    opacity: 0.7,
  },
  controls: {
    position: 'absolute',
    bottom: 50,
    left: 0,
    right: 0,
    paddingHorizontal: 20,
    zIndex: 10,
  },
  controlRow: {
    flexDirection: 'row',
    justifyContent: 'space-around',
    alignItems: 'center',
    marginBottom: 20,
  },
});
