/**
 * ScanQRScreen — scan another user's Offline QR with the camera to add them,
 * mirroring the web app's openQRScanner (getUserMedia + BarcodeDetector/jsQR).
 *
 * The camera comes from react-native-camera-kit (a native module linked at
 * build time). Because this JS can't verify the native side here, the camera
 * is wrapped in a Suspense boundary AND an error boundary: if the native view
 * is missing for any reason, the screen degrades to a "paste an id / link"
 * fallback instead of crashing. A successful scan (or paste) looks the contact
 * up via services/people.lookUpPerson and opens the chat — same flow as QRScreen.
 */

import React, { Suspense, useCallback, useRef, useState } from 'react';
import { View, Text, TextInput, TouchableOpacity, StyleSheet, ActivityIndicator, Platform, Dimensions } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import Clipboard from '@react-native-clipboard/clipboard';
import { useApp } from '../state/store';
import { useTheme } from '../theme';
import { useToast } from '../components/Toast';
import { codeFromText, splitCode } from '../services/links';
import { lookUpPerson } from '../services/people';
import { BackIcon } from '../components/Icons';
import { CallPill } from '../components/ActiveCallBanner';

// Load the camera lazily and tolerate it being absent.
let Camera = null;
try { Camera = require('react-native-camera-kit').Camera; } catch (e) { Camera = null; }

// Catches a render failure from the native camera view and shows a fallback.
class CameraBoundary extends React.Component {
  constructor(props) { super(props); this.state = { failed: !Camera }; }
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() {}
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

export default function ScanQRScreen({ navigation }) {
  const { state, actions } = useApp();
  const { colors, typography } = useTheme();
  const toast = useToast();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const handled = useRef(false);

  const addId = useCallback(async (rawId) => {
    const scanned = codeFromText(rawId);
    const { id } = splitCode(scanned);
    if (!id) { toast.show('Not a valid code'); return; }
    if (id === state.myId) { toast.show("That's your own ID"); return; }
    setBusy(true);
    try {
      const known = state.contacts && state.contacts[id];
      const found = await lookUpPerson(scanned, known);
      if (found.error) {
        toast.show(found.error, { duration: 5000 });
        handled.current = false; // allow another scan
        return;
      }
      if (!known) actions.updateContact(id, { publicKey: found.publicKey, name: '', messages: [] });
      navigation.replace('Chat', { contactId: id });
    } catch (e) {
      toast.show('Lookup failed');
      handled.current = false;
    } finally {
      setBusy(false);
    }
  }, [state.myId, state.contacts, actions, navigation, toast]);

  const onReadCode = useCallback((event) => {
    if (handled.current) return;
    const value = event?.nativeEvent?.codeStringValue;
    if (!value) return;
    handled.current = true;
    addId(value);
  }, [addId]);

  const pasteAndAdd = useCallback(async () => {
    const v = code.trim() || (await Clipboard.getString());
    if (v) addId(v);
  }, [code, addId]);

  const fallback = (
    <View style={styles.fallback}>
      <Text style={{ color: colors.fg, fontFamily: typography.bold, fontSize: 16, marginBottom: 6 }}>Scan a QR code</Text>
      <Text style={{ color: colors.fgDim, fontFamily: typography.mono, fontSize: 13, lineHeight: 20, textAlign: 'center', marginBottom: 18 }}>
        The camera scanner isn't available on this build. Paste their ID or share link below instead.
      </Text>
      <TextInput
        value={code}
        onChangeText={setCode}
        placeholder="paste an id or link…"
        placeholderTextColor={colors.fgFaded}
        autoCapitalize="none"
        autoCorrect={false}
        style={[styles.input, { color: colors.fg, borderColor: colors.line, fontFamily: typography.mono }]}
      />
      <TouchableOpacity onPress={pasteAndAdd} disabled={busy} style={[styles.btn, { borderColor: colors.accent, backgroundColor: colors.accentSubtle }]}>
        {busy ? <ActivityIndicator color={colors.accent} /> : <Text style={{ color: colors.accent, fontFamily: typography.bold }}>Add & chat</Text>}
      </TouchableOpacity>
    </View>
  );

  return (
    <SafeAreaView edges={['top']} style={{ flex: 1, backgroundColor: '#000' }}>
      <View style={[styles.header, { borderColor: colors.line }]}>
        <TouchableOpacity onPress={() => navigation.goBack()} style={styles.back}>
          <BackIcon size={22} color="#fff" />
        </TouchableOpacity>
        <Text style={[styles.title, { color: '#fff', fontFamily: typography.bold }]}>Scan QR</Text>
        <CallPill style={{ marginLeft: 'auto' }} />
      </View>

      <View style={{ flex: 1, backgroundColor: '#000' }}>
        <CameraBoundary fallback={fallback}>
          <Suspense fallback={<View style={styles.center}><ActivityIndicator color={colors.accent} /></View>}>
            {Camera ? (
              <Camera
                style={StyleSheet.absoluteFill}
                cameraType="back"
                scanBarcode
                onReadCode={onReadCode}
              />
            ) : fallback}
          </Suspense>
        </CameraBoundary>

        {Camera ? <SquareFrame color={colors.accent} /> : null}

        {Camera ? (
          <View pointerEvents="none" style={styles.hint}>
            <Text style={{ color: '#fff', fontFamily: typography.mono, fontSize: 13, textAlign: 'center' }}>
              Point the camera at an Offline QR code
            </Text>
          </View>
        ) : null}
      </View>
    </SafeAreaView>
  );
}

// A square viewfinder (the QR code is square) with accent corner brackets and
// the area around it dimmed.
const FRAME = Math.min(Dimensions.get('window').width * 0.7, 300);
function SquareFrame({ color }) {
  const c = { position: 'absolute', width: 34, height: 34, borderColor: color };
  return (
    <View pointerEvents="none" style={[StyleSheet.absoluteFill, { alignItems: 'center', justifyContent: 'center' }]}>
      <View style={[StyleSheet.absoluteFill, { backgroundColor: 'rgba(0,0,0,0.45)' }]} />
      <View style={{ width: FRAME, height: FRAME }}>
        <View style={[StyleSheet.absoluteFill, { backgroundColor: 'transparent', borderWidth: 1, borderColor: 'rgba(255,255,255,0.15)', borderRadius: 14 }]} />
        <View style={[c, { top: 0, left: 0, borderTopWidth: 4, borderLeftWidth: 4, borderTopLeftRadius: 14 }]} />
        <View style={[c, { top: 0, right: 0, borderTopWidth: 4, borderRightWidth: 4, borderTopRightRadius: 14 }]} />
        <View style={[c, { bottom: 0, left: 0, borderBottomWidth: 4, borderLeftWidth: 4, borderBottomLeftRadius: 14 }]} />
        <View style={[c, { bottom: 0, right: 0, borderBottomWidth: 4, borderRightWidth: 4, borderBottomRightRadius: 14 }]} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingVertical: 12, borderBottomWidth: 1, backgroundColor: '#000' },
  back: { padding: 6, marginRight: 6 },
  title: { fontSize: 18 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  hint: { position: 'absolute', bottom: 48, left: 0, right: 0, alignItems: 'center', paddingHorizontal: 24 },
  fallback: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 28, backgroundColor: '#0a0d0a' },
  input: { borderWidth: 1, borderRadius: 10, padding: 13, fontSize: 13, width: '100%', textAlign: 'center' },
  btn: { borderWidth: 1, borderRadius: 10, padding: 13, alignItems: 'center', marginTop: 12, width: '100%' },
});
