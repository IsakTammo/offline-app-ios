/**
 * VerifyContactScreen — compare the safety number of a conversation and mark
 * the contact verified.
 *
 * Computes the conversation's safety number with crypto.safetyNumber and
 * shows it (12 groups of 5 digits) both users can read out of band. Marking
 * verified sets contact.verified via actions.updateContact.
 *
 * Reads route.params.contactId (matches CallScreen/ChatScreen navigation).
 *
 * RECONSTRUCTED screen (not in recovered transcript). Functional/buildable.
 */

import React, { useEffect, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, Alert, Platform, useWindowDimensions } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useApp } from '../state/store';
import { useTheme } from '../theme';
import { ThemedScrollView } from '../components/ThemedScroll';
import { useToast } from '../components/Toast';
import { ls } from '../services/storage';
import { safetyNumber } from '../services/crypto';
import { shortId } from '../utils/helpers';
import { BackIcon } from '../components/Icons';

const BOX_PAD = 18;
const ROW_CHARS = 23; // 4 groups of 5 digits and the spaces between them
const CHAR_WIDTH = 0.605; // of the font size, in our monospace font

export default function VerifyContactScreen({ route, navigation }) {
  const { state, actions } = useApp();
  const { colors, typography, spacing } = useTheme();
  const toast = useToast();

  const contactId = route?.params?.contactId;
  const contact = (state.contacts && state.contacts[contactId]) || {};
  const name = contact.name || contact.alias || shortId(contactId);

  const [safety, setSafety] = useState(null);

  // Three rows of four groups that fill the box on every phone.
  const { width } = useWindowDimensions();
  const digitSize = Math.min(24, Math.floor((width - 2 * spacing.lg - 2 * BOX_PAD - 2) / (ROW_CHARS * CHAR_WIDTH) * 2) / 2);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const myPub = ls('pub');
        const theirPub = contact.publicKey;
        if (!myPub || !theirPub) { setSafety('unavailable'); return; }
        if (!cancelled) setSafety(safetyNumber(state.myId, myPub, contactId, theirPub));
      } catch (e) {
        if (!cancelled) setSafety('unavailable');
      }
    })();
    return () => { cancelled = true; };
  }, [contactId]); // eslint-disable-line react-hooks/exhaustive-deps

  function markVerified() {
    actions.updateContact(contactId, { verified: true });
    toast.show('Contact verified');
    navigation.goBack();
  }

  function renameContact() {
    if (Platform.OS === 'ios' && Alert.prompt) {
      Alert.prompt('Rename contact', 'Choose a name for this contact.', [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Save', onPress: (v) => { actions.updateContact(contactId, { name: (v || '').trim() }); toast.show('Renamed'); } },
      ], 'plain-text', contact.name || '');
    } else {
      toast.show('Rename from the chat header');
    }
  }

  function deleteContact() {
    Alert.alert('Delete contact', `Remove ${name} and this conversation from this device?`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: () => {
          actions.removeContact(contactId);
          toast.show('Contact deleted');
          navigation.navigate('ChatList');
        },
      },
    ]);
  }

  return (
    <SafeAreaView edges={['top']} style={{ flex: 1, backgroundColor: colors.bg }}>
      <View style={[styles.header, { borderColor: colors.line }]}>
        <TouchableOpacity onPress={() => navigation.goBack()} style={styles.back}>
          <BackIcon size={22} color={colors.fg} />
        </TouchableOpacity>
        <Text style={[styles.title, { color: colors.fg, fontFamily: typography.bold }]}>Verify {name}</Text>
      </View>

      <ThemedScrollView contentContainerStyle={{ padding: spacing.lg }}>
        <Text style={{ color: colors.fgDim, fontFamily: typography.mono, fontSize: 13, lineHeight: 20 }}>
          Compare this safety number with {name} over a trusted channel (in person or a call you both recognise). If it matches on both devices, your conversation is end-to-end secure and free of a man-in-the-middle.
        </Text>

        <View style={[styles.numberBox, { borderColor: colors.line, backgroundColor: colors.bg2 }]}>
          {safety === null ? (
            <Text style={{ color: colors.fgFaded, fontFamily: typography.mono }}>computing…</Text>
          ) : safety === 'unavailable' ? (
            <Text style={{ color: colors.danger, fontFamily: typography.mono }}>
              Safety number unavailable{'\n'}(missing key material)
            </Text>
          ) : (
            <Text
              selectable
              allowFontScaling={false}
              accessibilityLabel={safety.join(' ')}
              style={{ color: colors.accent, fontFamily: typography.mono, fontSize: digitSize, lineHeight: Math.round(digitSize * 1.9), textAlign: 'center' }}
            >
              {[0, 4, 8].map((i) => safety.slice(i, i + 4).join(' ')).join('\n')}
            </Text>
          )}
        </View>

        {contact.verified ? (
          <View style={[styles.badge, { borderColor: colors.accent }]}>
            <Text style={{ color: colors.accent, fontFamily: typography.bold }}>✓ Already verified</Text>
          </View>
        ) : (
          <TouchableOpacity onPress={markVerified} disabled={safety === null || safety === 'unavailable'} style={[styles.btn, { borderColor: colors.accent, backgroundColor: colors.accentSubtle }]}>
            <Text style={{ color: colors.accent, fontFamily: typography.bold, fontSize: 15 }}>Mark as verified</Text>
          </TouchableOpacity>
        )}

        <TouchableOpacity onPress={renameContact} style={[styles.btn, { borderColor: colors.lineStrong }]}>
          <Text style={{ color: colors.fg, fontFamily: typography.mono, fontSize: 14 }}>Rename contact</Text>
        </TouchableOpacity>
        <TouchableOpacity onPress={deleteContact} style={[styles.btn, { borderColor: colors.danger }]}>
          <Text style={{ color: colors.danger, fontFamily: typography.bold, fontSize: 14 }}>Delete contact</Text>
        </TouchableOpacity>
      </ThemedScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingVertical: 12, borderBottomWidth: 1 },
  back: { padding: 6, marginRight: 6 },
  title: { fontSize: 18 },
  numberBox: { borderWidth: 1, borderRadius: 12, padding: BOX_PAD, marginTop: 20, minHeight: 120, justifyContent: 'center' },
  badge: { borderWidth: 1, borderRadius: 12, padding: 14, alignItems: 'center', marginTop: 20 },
  btn: { borderWidth: 1, borderRadius: 12, padding: 15, alignItems: 'center', marginTop: 20 },
});
