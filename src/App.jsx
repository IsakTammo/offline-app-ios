import React, { useEffect, useState, useRef, useCallback } from 'react';
import { StatusBar, LogBox, Linking, AppState } from 'react-native';
import { NavigationContainer, StackActions } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { ThemeProvider, useTheme } from './theme';
import { AppProvider, useApp } from './state/store';
import { ToastProvider, useToast } from './components/Toast';

import OnboardingScreen from './screens/OnboardingScreen';
import ChatListScreen from './screens/ChatListScreen';
import ChatScreen from './screens/ChatScreen';
import CallScreen from './screens/CallScreen';
import GroupCallScreen from './screens/GroupCallScreen';
import SettingsScreen from './screens/SettingsScreen';
import NotesScreen from './screens/NotesScreen';
import QRScreen from './screens/QRScreen';
import ScanQRScreen from './screens/ScanQRScreen';
import VerifyContactScreen from './screens/VerifyContactScreen';
import GroupCreateScreen from './screens/GroupCreateScreen';
import PinOverlay from './components/PinOverlay';
import ActiveCallBanner from './components/ActiveCallBanner';
import IncomingCallBanner from './components/IncomingCallBanner';
import PipHost from './components/PipHost';
import callSession from './services/callSession';

import { loadKeypair } from './services/crypto';
import { ls } from './services/storage';
import { fetchIdentity, identityIsGone } from './services/api';
import { inviteId, onInvite } from './services/links';
import { blog, blogError } from './bootlog';
import useAppBoot from './hooks/useAppBoot';

LogBox.ignoreLogs(['Non-serializable values were found in the navigation state']);

const Stack = createNativeStackNavigator();

function AppNavigator() {
  const { theme, isDark } = useTheme();
  const { colors } = theme;
  const { state, actions } = useApp();
  const [loading, setLoading] = useState(true);
  const [hasIdentity, setHasIdentity] = useState(false);
  const [appLocked, setAppLocked] = useState(false);
  const [pinError, setPinError] = useState(null);

  useAppBoot();

  useEffect(() => {
    blog('AppNavigator mounted, loading identity');
    const watchdog = setTimeout(() => {
      blog('WATCHDOG: still loading after 8s, forcing UI');
      setLoading(false);
    }, 8000);
    (async () => {
      try {
        const keys = await loadKeypair();
        blog('loadKeypair done, keys=' + !!keys);
        if (keys) {
          actions.setMyKeys(keys);
          const myId = ls('myId');
          if (myId) {
            actions.setMyId(myId);
            setHasIdentity(true);
          }
          const contacts = ls('contacts') || {};
          actions.setContacts(contacts);
          const groups = ls('groups') || {};
          actions.setGroups(groups);
          const pins = ls('pinnedChats') || [];
          actions.setPinnedChats(pins);
          const settings = ls('settings');
          if (settings) {
            actions.updateSettings(settings);
            if (settings.passcode) setAppLocked(true);
          }
        }
      } catch (e) {
        blogError(e);
        console.warn('Failed to load identity:', e);
      }
      clearTimeout(watchdog);
      blog('identity load complete, showing UI');
      setLoading(false);
    })();
    return () => clearTimeout(watchdog);
  }, []);

  // Screens with their own way back to the call: the call screens, the chat
  // and main headers (compact CallPill) and Verify (has its own back arrow).
  // Screens that carry the small call pill in their header instead.
  const HIDE_CALL_BANNER_ON = ['Call', 'GroupCall', 'Chat', 'ChatList', 'VerifyContact', 'Settings', 'Notes', 'GroupCreate', 'QR', 'ScanQR'];
  const navigationRef = useRef(null);
  const [currentRoute, setCurrentRoute] = useState(null);

  // A link to a person: tapped in another app, a QR code read by the iPhone
  // camera, the button on the web page, or tapped in a chat. It waits here
  // until the app can open it: signed in, loaded and past the passcode.
  const toast = useToast();
  const stateRef = useRef(state);
  useEffect(() => { stateRef.current = state; });
  const [invite, setInvite] = useState(null);
  useEffect(() => {
    const take = (url) => { const id = inviteId(url); if (id) setInvite(id); };
    Linking.getInitialURL().then(take).catch(() => {});
    const sub = Linking.addEventListener('url', ({ url }) => take(url));
    const off = onInvite(setInvite);
    return () => { sub.remove(); off(); };
  }, []);

  const openPerson = useCallback(async (id) => {
    if (id === stateRef.current.myId) { toast.show("That's your own ID"); return; }
    if (!stateRef.current.contacts[id]) {
      const info = await fetchIdentity(id);
      if (!info || !info.identity_key) {
        const gone = await identityIsGone(id);
        toast.show(gone ? 'No user found for that ID' : 'Could not reach the server. Try the link again.', { duration: 3500 });
        return;
      }
      // They may have written to us while we looked them up. viaLink: they
      // are not told about us until we write or call (see presence.js).
      if (!stateRef.current.contacts[id]) {
        actions.updateContact(id, { publicKey: info.identity_key, name: '', messages: [], viaLink: true });
      }
    }
    // Just signed in: the chat screens appear a moment later.
    const ready = () => navigationRef.current?.getRootState?.()?.routeNames?.includes('Chat');
    for (let i = 0; i < 30 && !ready(); i++) await new Promise((r) => setTimeout(r, 100));
    if (!ready()) return;
    const nav = navigationRef.current;
    const routes = nav.getRootState().routes;
    const top = nav.getCurrentRoute();
    if (top?.name === 'Chat' && top.params?.contactId === id) return;
    // Never one chat on top of another: the one underneath would go on
    // marking its messages as read.
    if (routes.some((r) => r.name === 'Call' || r.name === 'GroupCall')) callSession.setMinimized(true);
    if (routes.some((r) => r.name === 'Chat' || r.name === 'Call' || r.name === 'GroupCall')) nav.dispatch(StackActions.popToTop());
    nav.dispatch(StackActions.push('Chat', { contactId: id, isGroup: false }));
  }, [actions, toast]);

  const canOpen = !loading && !!state.myId && !(appLocked && state.settings?.passcode);
  useEffect(() => {
    if (!invite || !canOpen) return;
    setInvite(null);
    openPerson(invite);
  }, [invite, canOpen, openPerson]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'background' && state.settings?.passcode) {
        setAppLocked(true);
      }
    });
    return () => sub.remove();
  }, [state.settings?.passcode]);

  // Open the call screen once a call is accepted (in-app ACCEPT or the
  // CallKit answer button). A ringing call only shows the banner / CallKit.
  // Opened once per call: a group call can go from "answering" to
  // "connected" within the short delay, which used to cancel the jump and
  // leave the user in the chat. Also retried when the app comes to the front
  // (answered on the lock screen, navigator not ready yet).
  const shownCallRef = useRef(null);
  const openCallScreen = useCallback(() => {
    const call = callSession.currentCall ? callSession.currentCall() : null;
    if (!call || call.dir !== 'in' || call.minimized) return;
    if (call.status !== 'answering' && call.status !== 'connected') return;
    if (shownCallRef.current === call.callId) return;
    const nav = navigationRef.current;
    if (!nav || !nav.isReady?.()) return;
    const screenName = call.isGroup ? 'GroupCall' : 'Call';
    shownCallRef.current = call.callId;
    if (nav.getCurrentRoute?.()?.name === screenName) return;
    nav.navigate(screenName, { contactId: call.peerId, type: call.type || 'audio', isGroup: !!call.isGroup });
  }, []);
  useEffect(() => {
    if (!hasIdentity || !state.call) return;
    const t = setTimeout(openCallScreen, 150);
    return () => clearTimeout(t);
  }, [state.call?.status, state.call?.callId, hasIdentity, openCallScreen]);
  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active') setTimeout(openCallScreen, 300);
    });
    return () => sub.remove();
  }, [openCallScreen]);

  if (loading) return null;

  return (
    <>
      <StatusBar
        barStyle="light-content"
        backgroundColor={colors.bg}
        translucent
      />
      <NavigationContainer
        ref={navigationRef}
        onReady={() => setCurrentRoute(navigationRef.current?.getCurrentRoute?.()?.name || null)}
        onStateChange={(navState) => {
          const route = navState?.routes?.[navState.index];
          setCurrentRoute(route?.name || null);
        }}
        theme={{
          dark: isDark,
          colors: {
            primary: colors.accent,
            background: colors.bg,
            card: colors.bg2,
            text: colors.fg,
            border: colors.line,
            notification: colors.accent,
          },
          fonts: {
            regular: { fontFamily: 'JetBrainsMono-Regular', fontWeight: '400' },
            medium: { fontFamily: 'JetBrainsMono-Medium', fontWeight: '500' },
            bold: { fontFamily: 'JetBrainsMono-Bold', fontWeight: '700' },
            heavy: { fontFamily: 'JetBrainsMono-Bold', fontWeight: '800' },
          },
        }}
      >
        <Stack.Navigator
          screenOptions={{
            headerShown: false,
            contentStyle: { backgroundColor: colors.bg },
            animation: 'slide_from_right',
          }}
        >
          {!state.myId ? (
            <Stack.Screen name="Onboarding" component={OnboardingScreen} />
          ) : (
            <>
              <Stack.Screen name="ChatList" component={ChatListScreen} />
              <Stack.Screen name="Chat" component={ChatScreen} />
              <Stack.Screen
                name="Call"
                component={CallScreen}
                options={{ animation: 'fade', gestureEnabled: false }}
              />
              <Stack.Screen
                name="GroupCall"
                component={GroupCallScreen}
                options={{ animation: 'fade', gestureEnabled: false }}
              />
              <Stack.Screen name="Settings" component={SettingsScreen} />
              <Stack.Screen name="Notes" component={NotesScreen} />
              <Stack.Screen
                name="QR"
                component={QRScreen}
                options={{ animation: 'slide_from_bottom' }}
              />
              <Stack.Screen
                name="ScanQR"
                component={ScanQRScreen}
                options={{ animation: 'slide_from_bottom' }}
              />
              <Stack.Screen name="VerifyContact" component={VerifyContactScreen} />
              <Stack.Screen name="GroupCreate" component={GroupCreateScreen} />
            </>
          )}
        </Stack.Navigator>
      </NavigationContainer>
      <ActiveCallBanner
        call={(HIDE_CALL_BANNER_ON.includes(currentRoute) || !state.call || state.call.status === 'incoming' || state.call.status === 'ended') ? null : state.call}
        onResume={() => {
          if (state.call && navigationRef.current) {
            callSession.setMinimized(false);
            const screen = state.call.isGroup ? 'GroupCall' : 'Call';
            navigationRef.current.navigate(screen, {
              contactId: state.call.peerId,
              type: state.call.type || 'audio',
              isGroup: state.call.isGroup || false,
            });
          }
        }}
        onEnd={() => { callSession.hangup(); }}
      />
      <PipHost call={state.call} hidden={currentRoute === 'Call' || currentRoute === 'GroupCall'} />
      {state.myId ? <IncomingCallBanner call={state.call} contacts={state.contacts} /> : null}
      {appLocked && state.settings?.passcode && (
        <PinOverlay
          title="Enter Passcode"
          length={(state.settings.passcode || '').length || 4}
          error={pinError}
          onSubmit={(pin) => {
            if (pin === state.settings.passcode) {
              setAppLocked(false);
              setPinError(null);
            } else {
              setPinError('Wrong passcode');
              setTimeout(() => setPinError(null), 1500);
            }
          }}
        />
      )}
    </>
  );
}

export default function App() {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <AppProvider>
          <ThemeProvider>
            <ToastProvider>
              <AppNavigator />
            </ToastProvider>
          </ThemeProvider>
        </AppProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}
