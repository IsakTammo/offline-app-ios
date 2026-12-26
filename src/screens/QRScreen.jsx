/**
 * QRScreen — "Your ID" (QR + copy + share) and add a contact by code.
 *
 * Ported to match the web app (web/app.html #qrModal): shows a scannable QR of
 * the shareable link (offlineapp.org/app#<id>), the raw ID, "Copy ID" and
 * "Share link". The add-by-code section below replaces the web's camera scanner
 * (no scanner lib bundled) and seeds a contact via services/people.lookUpPerson,
 * mirroring App.jsx's deep-link add flow.
 */

import React, { useState } from 'react';
import { View, Text, TextInput, TouchableOpacity, StyleSheet, ActivityIndicator, Share, ScrollView } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import Clipboard from '@react-native-clipboard/clipboard';
import QRCode from 'react-native-qrcode-svg';
import { useApp } from '../state/store';
import { useTheme } from '../theme';
import { ThemedScrollView } from '../components/ThemedScroll';
import { useToast } from '../components/Toast';
import { inviteLink, codeFromText, splitCode } from '../services/links';
import { lookUpPerson } from '../services/people';
import { BackIcon } from '../components/Icons';
import { CallPill } from '../components/ActiveCallBanner';

export default function QRScreen({ navigation }) {
  const { state, actions } = useApp();
  const { colors, typography, spacing } = useTheme();
  const toast = useToast();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);

  const myId = state.myId || '';
  const shareUrl = inviteLink(myId, state.myKeys?.pubB64);

  function copyId() {
    if (myId) { Clipboard.setString(myId); toast.show('ID copied'); }
  }

  async function shareLink() {
    if (!shareUrl) return;
    try {
      await Share.share({ url: shareUrl });
    } catch (e) {}
  }

  async function pasteFromClipboard() {
    const v = await Clipboard.getString();
    if (v) setCode(v.trim());
  }

  async function addContact() {
    const pasted = codeFromText(code);
    const { id } = splitCode(pasted);
    if (!id) return;
    if (id === myId) { toast.show("That's your own ID"); return; }
    setBusy(true);
    try {
      const known = state.contacts && state.contacts[id];
      const found = await lookUpPerson(pasted, known);
      if (found.error) { toast.show(found.error, { duration: 5000 }); return; }
      if (!known) actions.updateContact(id, { publicKey: found.publicKey, name: '', messages: [] });
      navigation.navigate('Chat', { contactId: id });
    } catch (e) {
      toast.show('Lookup failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <SafeAreaView edges={['top']} style={{ flex: 1, backgroundColor: colors.bg }}>
      <View style={[styles.header, { borderColor: colors.line }]}>
        <TouchableOpacity onPress={() => navigation.goBack()} style={styles.back}>
          <BackIcon size={22} color={colors.fg} />
        </TouchableOpacity>
        <Text style={[styles.title, { color: colors.fg, fontFamily: typography.bold }]}>Your ID</Text>
        <CallPill style={{ marginLeft: 'auto' }} />
      </View>

      <ThemedScrollView contentContainerStyle={{ padding: spacing.base, paddingBottom: 40 }}>
        <Text style={{ color: colors.fgDim, fontFamily: typography.mono, fontSize: 13, lineHeight: 20, textAlign: 'center' }}>
          Share this with anyone — they can message you without sharing theirs first.
        </Text>

        <View style={styles.qrWrap}>
          {myId ? (
            <View style={styles.qrCard}>
              <QRCode value={shareUrl} size={220} backgroundColor="#ffffff" color="#000000" />
            </View>
          ) : (
            <Text style={{ color: colors.fgFaded, fontFamily: typography.mono }}>No identity yet</Text>
          )}
        </View>

        <Text selectable numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.6} style={[styles.idText, { color: colors.accent, borderColor: colors.lineStrong, fontFamily: typography.mono }]}>
          {myId || '—'}
        </Text>

        <TouchableOpacity onPress={copyId} style={[styles.btn, { borderColor: colors.accent, backgroundColor: colors.accentSubtle }]}>
          <Text style={{ color: colors.accent, fontFamily: typography.bold }}>Copy ID</Text>
        </TouchableOpacity>
        <TouchableOpacity onPress={shareLink} style={[styles.btn, { borderColor: colors.lineStrong }]}>
          <Text style={{ color: colors.fg, fontFamily: typography.mono }}>Share link</Text>
        </TouchableOpacity>

        <View style={[styles.divider, { backgroundColor: colors.line }]} />

        <Text style={{ color: colors.accent, fontFamily: typography.mono, fontSize: 11, textTransform: 'uppercase', letterSpacing: 1 }}>Add by code</Text>
        <TextInput
          value={code}
          onChangeText={setCode}
          placeholder="paste an ID or link…"
          placeholderTextColor={colors.fgFaded}
          autoCapitalize="none"
          autoCorrect={false}
          style={[styles.input, { color: colors.fg, borderColor: colors.line, fontFamily: typography.mono }]}
        />
        <View style={styles.rowBtns}>
          <TouchableOpacity onPress={() => navigation.navigate('ScanQR')} style={[styles.btn, styles.flex, { borderColor: colors.lineStrong }]}>
            <Text style={{ color: colors.fgDim, fontFamily: typography.mono }}>Scan</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={pasteFromClipboard} style={[styles.btn, styles.flex, { borderColor: colors.lineStrong }]}>
            <Text style={{ color: colors.fgDim, fontFamily: typography.mono }}>Paste</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={addContact} disabled={busy} style={[styles.btn, styles.flex, { borderColor: colors.accent, backgroundColor: colors.accentSubtle }]}>
            {busy ? <ActivityIndicator color={colors.accent} /> : <Text style={{ color: colors.accent, fontFamily: typography.bold }}>Add & chat</Text>}
          </TouchableOpacity>
        </View>
      </ThemedScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingVertical: 12, borderBottomWidth: 1 },
  back: { padding: 6, marginRight: 6 },
  title: { fontSize: 18 },
  qrWrap: { alignItems: 'center', marginTop: 18, marginBottom: 14 },
  qrCard: { backgroundColor: '#fff', padding: 16, borderRadius: 16 },
  idText: { borderWidth: 1, borderRadius: 10, padding: 12, fontSize: 12, textAlign: 'center' },
  btn: { borderWidth: 1, borderRadius: 10, padding: 13, alignItems: 'center', marginTop: 10 },
  divider: { height: 1, marginVertical: 24 },
  input: { borderWidth: 1, borderRadius: 10, padding: 13, marginTop: 8, fontSize: 13 },
  rowBtns: { flexDirection: 'row', marginHorizontal: -4 },
  flex: { flex: 1, marginHorizontal: 4 },
});
