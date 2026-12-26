/**
 * PipHost — their video in a small window while you are elsewhere in the app
 * (chats, a chat, settings…) during a video call, the way Signal has it. Tap
 * it to go back to the call, drag it out of the way; it stays at the side
 * where you leave it. In a group it is the video of the one who talks.
 *
 * It is also where the floating window on the Home Screen starts from when
 * you leave the app from one of these screens. That is why it stays one view
 * that only changes video: iOS cannot open a new one from the Home Screen.
 */
import React, { useEffect, useRef, useState } from 'react';
import { View, StyleSheet, Animated, Easing, Keyboard, PanResponder, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { RTCView } from 'react-native-webrtc';
import callSession from '../services/callSession';
import { PIP_OPTIONS } from '../screens/CallScreen';

const WIDTH = 90;
const HEIGHT = 160;
const SIDE = 14; // from the side of the screen
const GAP = 8; // from the header and the keyboard's text field

// Where the messages start in the open chat: below its header and, when they
// show, the search field and the notes about timers.
let chatTop = 0;
const topListeners = new Set();
export function setChatTop(y) {
  if (!(y > 0) || y === chatTop) return;
  chatTop = y;
  topListeners.forEach((f) => f());
}

/**
 * Where the window goes. `left` is where the person dropped it ({ right, y }),
 * null until then: at the bottom right, above the menu, and in a chat at the
 * top right, off the newest messages. Always kept between the header and
 * what is at the bottom (the menu, the text field, the keyboard).
 */
export function windowPlace({ route, left, width, height, insets, keyboardY, messagesY }) {
  const inChat = route === 'Chat';
  const top = (inChat && messagesY ? messagesY : insets.top + 56) + GAP;
  const floor = keyboardY ? keyboardY - 56 - GAP : height - Math.max(insets.bottom + 64, 88);
  const lowest = floor - HEIGHT;
  const want = left || { right: true, y: inChat ? top : lowest };
  return {
    x: want.right ? width - WIDTH - SIDE : SIDE,
    y: Math.max(top, Math.min(want.y, lowest)),
  };
}

function remoteVideoStream(call) {
  const m = callSession.media;
  const hasVideo = (st) => !!(st && st.getVideoTracks && st.getVideoTracks().length);
  if (!call) return null;
  if (call.isGroup) {
    const id = callSession.floatingPeer();
    return id ? m.remotes[id] : null;
  }
  if (hasVideo(m.remote) && !(m.peerVideoOff || {})[call.peerId]) return m.remote;
  return null;
}

function VideoWindow({ stream, place, onDrop, onPress }) {
  const pan = useRef(new Animated.ValueXY(place)).current;
  const shown = useRef(new Animated.Value(0)).current;
  const target = useRef(place);
  const dragging = useRef(false);
  const latest = useRef({});
  latest.current = { onDrop, onPress, place };

  useEffect(() => {
    Animated.timing(shown, { toValue: 1, duration: 180, easing: Easing.out(Easing.ease), useNativeDriver: false }).start();
  }, [shown]);

  // Another screen, or the keyboard came or went.
  useEffect(() => {
    if (dragging.current || (target.current.x === place.x && target.current.y === place.y)) return;
    target.current = place;
    Animated.timing(pan, { toValue: place, duration: 250, easing: Easing.out(Easing.ease), useNativeDriver: false }).start();
  }, [pan, place]);

  const responder = useRef(null);
  if (!responder.current) {
    const settle = (to) => {
      dragging.current = false;
      target.current = to;
      Animated.spring(pan, { toValue: to, useNativeDriver: false, friction: 7 }).start();
    };
    let movedAt = 0;
    const follow = Animated.event([null, { dx: pan.x, dy: pan.y }], { useNativeDriver: false });
    const drop = (g) => {
      pan.flattenOffset();
      // A flick carries it on a little; held still first, it stays there.
      const flick = Date.now() - movedAt < 80 ? 120 : 0;
      settle(latest.current.onDrop(pan.x._value + (g.vx || 0) * flick, pan.y._value + (g.vy || 0) * flick));
    };
    responder.current = PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: () => {
        dragging.current = true;
        pan.stopAnimation();
        pan.setOffset({ x: pan.x._value, y: pan.y._value });
        pan.setValue({ x: 0, y: 0 });
      },
      onPanResponderMove: (e, g) => { movedAt = Date.now(); follow(e, g); },
      onPanResponderRelease: (_e, g) => {
        if (Math.abs(g.dx) < 6 && Math.abs(g.dy) < 6) {
          pan.flattenOffset();
          settle(latest.current.place);
          latest.current.onPress();
          return;
        }
        drop(g);
      },
      onPanResponderTerminate: (_e, g) => drop(g),
    });
  }

  return (
    <Animated.View
      accessible
      accessibilityRole="button"
      accessibilityLabel="Return to call"
      onAccessibilityTap={onPress}
      style={[styles.window, {
        opacity: shown,
        transform: [
          ...pan.getTranslateTransform(),
          { scale: shown.interpolate({ inputRange: [0, 1], outputRange: [0.85, 1] }) },
        ],
      }]}
      {...responder.current.panHandlers}
    >
      <View style={styles.picture}>
        <RTCView streamURL={stream.toURL()} style={StyleSheet.absoluteFill} objectFit="cover" iosPIP={PIP_OPTIONS} />
      </View>
    </Animated.View>
  );
}

export default function PipHost({ call, route, hidden, onPress }) {
  const [, force] = useState(0);
  const [keyboardY, setKeyboardY] = useState(0);
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  // Where the person dropped the window; forgotten with the call.
  const left = useRef({ callId: null, at: null });
  const callId = call ? call.callId : null;
  if (left.current.callId !== callId) left.current = { callId, at: null };

  useEffect(() => {
    const again = () => force((n) => n + 1);
    const off = callSession.subscribe(again);
    topListeners.add(again);
    return () => { off(); topListeners.delete(again); };
  }, []);
  useEffect(() => {
    const sub = Keyboard.addListener('keyboardWillChangeFrame', (e) => {
      const y = e && e.endCoordinates ? e.endCoordinates.screenY : 0;
      setKeyboardY(y > 0 && y < height ? y : 0);
    });
    return () => sub.remove();
  }, [height]);

  if (hidden || !call || call.status !== 'connected') return null;
  const stream = remoteVideoStream(call);
  if (!stream) return null;
  const placeOf = (at) => windowPlace({ route, left: at, width, height, insets, keyboardY, messagesY: chatTop });
  return (
    <VideoWindow
      stream={stream}
      place={placeOf(left.current.at)}
      onPress={onPress}
      onDrop={(x, y) => {
        const at = { right: x + WIDTH / 2 >= width / 2, y };
        const to = placeOf(at);
        // With the keyboard up it may only be here for now.
        left.current.at = { right: at.right, y: keyboardY ? at.y : to.y };
        force((n) => n + 1);
        return to;
      }}
    />
  );
}

const styles = StyleSheet.create({
  window: {
    position: 'absolute', left: 0, top: 0, width: WIDTH, height: HEIGHT, zIndex: 60,
    borderRadius: 12, backgroundColor: '#0c0f0c',
    shadowColor: '#000', shadowOpacity: 0.5, shadowRadius: 11, shadowOffset: { width: 0, height: 5 },
  },
  picture: {
    flex: 1, borderRadius: 12, overflow: 'hidden',
    borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(255,255,255,0.25)',
  },
});
