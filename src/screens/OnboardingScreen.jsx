import React, { useState, useCallback } from 'react';
import {
  View,
  Text,
  TextInput,
  Pressable,
  ScrollView,
  ActivityIndicator,
  StyleSheet,
  SafeAreaView,
  Image,
  KeyboardAvoidingView,
  Platform,
} from 'react-native';
import { useTheme } from '../theme';
import { useApp } from '../state/store';
import { useToast } from '../components/Toast';
import Clipboard from '@react-native-clipboard/clipboard';
import { generateKeypair, saveKeypair, isCryptoAvailable, parseSignInCode, signInCodeNeedsPassword, storeSignInCode, loadKeypair } from '../services/crypto';
import { registerOnServer, fetchIdentity, identityIsGone } from '../services/api';
import { cancelPendingDelete } from '../services/wipe';
import { ls } from '../services/storage';
import { b64 } from '../utils/helpers';

const FEATURES = [
  'Your private keys stay on your phone',
  'Messages, voice & video encrypted end-to-end',
  'Post-quantum key exchange (ML-KEM-768)',
  "Server can't read your messages or calls",
  'No phone number · No email · No name',
  'Disappearing messages & sealed sender',
];

export default function OnboardingScreen({ onComplete }) {
  const { theme } = useTheme();
  const { colors, typography, spacing, radii } = theme;
  const { state, actions } = useApp();
  const toast = useToast();

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [importVisible, setImportVisible] = useState(false);
  const [importCode, setImportCode] = useState('');
  const [importStatus, setImportStatus] = useState('');
  const [importLoading, setImportLoading] = useState(false);
  const [importPassword, setImportPassword] = useState('');

  const handleGenerate = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      if (!isCryptoAvailable()) {
        throw new Error('Crypto engine not available. Please reinstall the app.');
      }
      const keypair = await generateKeypair();
      await saveKeypair(keypair);
      const pubB64 = ls('pub');
      // Register with the server and use the id IT assigns as our user id — this
      // is exactly what the web app does, and it's the id other people (web or
      // iOS) look up to reach us. (Do NOT derive the id locally: a locally
      // derived hash is not what the server stores, so nobody could add us.)
      const myId = await registerOnServer(pubB64);
      if (!myId) throw new Error('Server did not return an id');
      ls('myId', myId);
      actions.setMyKeys({ ...keypair, pubB64 });
      actions.setMyId(myId);
    } catch (err) {
      const msg = 'Failed to generate identity: ' + err.message;
      setError(msg);
      toast.show(msg, 'error');
    } finally {
      setLoading(false);
    }
  }, [actions, toast]);

  // Check the pasted code as soon as it changes, so a damaged or partial
  // paste is reported before the user taps Restore.
  // (Only the shape is checked here; the full check needs the password and
  // runs in handleImport.)
  const parsed = React.useMemo(() => {
    const t = importCode.replace(/\s+/g, '');
    if (!t) return { ok: false, err: '' };
    if (!/^OFFLINE[1234]:/.test(t)) return { ok: false, err: 'This is not an Offline sign-in code' };
    return { ok: true, needsPassword: signInCodeNeedsPassword(t) };
  }, [importCode]);

  const pasteFromClipboard = useCallback(async () => {
    try {
      const t = await Clipboard.getString();
      if (!t || !t.trim()) { setImportStatus('The clipboard is empty.'); return; }
      setImportStatus('');
      setImportCode(t.trim());
    } catch { setImportStatus('Could not read the clipboard.'); }
  }, []);

  const handleImport = useCallback(async () => {
    if (!importCode.trim()) {
      setImportStatus('Paste a sign-in code first.');
      return;
    }
    if (!isCryptoAvailable()) {
      setImportStatus('Crypto engine not available. Please reinstall the app.');
      return;
    }
    if (!parsed.ok) {
      setImportStatus(parsed.err || 'This is not a valid sign-in code.');
      return;
    }
    if (parsed.needsPassword && !importPassword.trim()) {
      setImportStatus('Type the password shown next to the code on your other device.');
      return;
    }
    setImportLoading(true);
    setImportStatus('Restoring identity...');
    try {
      let c;
      try { c = await parseSignInCode(importCode, importPassword); }
      catch (e) { throw new Error(e.message || 'Wrong password or damaged code'); }
      let myId = c.myId;
      if (myId) {
        // Make sure the id in the code really belongs to these keys. A network
        // error is not a reason to refuse: the keys themselves were checked.
        const info = await fetchIdentity(myId);
        if (info && info.identity_key && info.identity_key !== c.pubB64) {
          throw new Error('The id in this code belongs to a different identity');
        }
        if (!info && await identityIsGone(myId)) {
          throw new Error('This identity has been deleted and cannot be restored');
        }
        cancelPendingDelete(myId);
      }
      // Nothing is written until the whole code has been checked.
      storeSignInCode(c);
      if (!myId) {
        myId = await registerOnServer(c.pubB64);
        if (!myId) throw new Error('Could not reach the server. Try again.');
      }
      const keypair = await loadKeypair();
      if (!keypair) throw new Error('Failed to restore keys');
      ls('myId', myId);
      actions.setMyKeys(keypair);
      actions.setMyId(myId);
    } catch (err) {
      setImportStatus('Error: ' + err.message);
      toast.show('Restore failed: ' + err.message, 'error');
    } finally {
      setImportLoading(false);
    }
  }, [importCode, importPassword, parsed, actions, toast]);

  const s = styles(colors, typography, spacing, radii);

  if (importVisible) {
    return (
      <SafeAreaView style={s.safe}>
        <KeyboardAvoidingView
          style={s.flex}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        >
          <ScrollView
            contentContainerStyle={s.scrollContent}
            keyboardShouldPersistTaps="handled"
          >
            <View style={s.modal}>
              <Pressable style={s.closeBtn} onPress={() => setImportVisible(false)}>
                <Text style={s.closeBtnText}>{'×'}</Text>
              </Pressable>

              <Text style={s.title}>
                Restore your <Text style={s.titleAccent}>identity</Text>
              </Text>

              <Text style={s.desc}>
                Paste the sign-in code from your other device
                (Settings {'→'} Sign in on another device).
              </Text>

              {importCode.trim() ? (
                <View style={[s.codeCard, !parsed.ok && s.codeCardBad]}>
                  <Text style={[s.codeCardTitle, !parsed.ok && { color: colors.danger }]}>
                    {parsed.ok ? '✓ Sign-in code pasted' : '× ' + parsed.err}
                  </Text>
                  <Text style={s.codeCardSub} numberOfLines={1} ellipsizeMode="middle">
                    {importCode.replace(/\s+/g, '')}
                  </Text>
                  <Pressable onPress={() => { setImportCode(''); setImportStatus(''); }} hitSlop={8}>
                    <Text style={s.codeCardClear}>Clear</Text>
                  </Pressable>
                </View>
              ) : (
                <>
                  <Pressable style={s.secondaryBtn} onPress={pasteFromClipboard}>
                    <Text style={s.secondaryBtnText}>Paste from clipboard</Text>
                  </Pressable>
                  <TextInput
                    style={s.textarea}
                    placeholder="…or paste the code here (OFFLINE4:…)"
                    placeholderTextColor={colors.fgFaded}
                    value={importCode}
                    onChangeText={(t) => { setImportCode(t); setImportStatus(''); }}
                    multiline
                    scrollEnabled
                    autoCapitalize="none"
                    autoCorrect={false}
                    spellCheck={false}
                    textAlignVertical="top"
                  />
                </>
              )}

              {parsed.ok && parsed.needsPassword ? (
                <TextInput
                  style={[s.textarea, { minHeight: 0, height: 48, marginTop: 10, letterSpacing: 2 }]}
                  placeholder="Password (XXXX-XXXX-XXXX-XXXX)"
                  placeholderTextColor={colors.fgFaded}
                  value={importPassword}
                  onChangeText={(t) => { setImportPassword(t.toUpperCase()); setImportStatus(''); }}
                  autoCapitalize="characters"
                  autoCorrect={false}
                  spellCheck={false}
                  secureTextEntry={false}
                  textContentType="oneTimeCode"
                />
              ) : null}

              {importStatus ? (
                <Text style={s.statusText}>{importStatus}</Text>
              ) : null}

              <Pressable
                style={[s.primaryBtn, { marginTop: 14 }, (importLoading || !parsed.ok) && s.btnDisabled]}
                onPress={handleImport}
                disabled={importLoading || !parsed.ok}
              >
                {importLoading ? (
                  <ActivityIndicator color={colors.bg} size="small" />
                ) : (
                  <Text style={s.primaryBtnText}>Restore identity {'→'}</Text>
                )}
              </Pressable>

              <Text style={s.warning}>
                <Text style={{ color: colors.danger, fontWeight: typography.weight.bold }}>
                  Warning:{' '}
                </Text>
                this overwrites any identity already on this device. Make sure you
                have a backup first.
              </Text>
            </View>
          </ScrollView>
        </KeyboardAvoidingView>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={s.safe}>
      <ScrollView contentContainerStyle={s.scrollContent}>
        <View style={s.modal}>
          <View style={s.logoWrap}>
            <Image source={require('../assets/logo.png')} style={s.logoImage} />
          </View>

          <Text style={s.title}>
            Welcome to <Text style={s.titleAccent}>Offline</Text>
          </Text>

          <Text style={s.desc}>
            Private messages and calls. Your encryption keys are created here,
            on your phone, and only you have them.
          </Text>

          <View style={s.featuresList}>
            {FEATURES.map((feat, i) => (
              <View key={i} style={s.featureRow}>
                <Text style={s.featureCheck}>{'✓'}</Text>
                <Text style={s.featureText}>{feat}</Text>
              </View>
            ))}
          </View>

          <Pressable
            style={[s.primaryBtn, loading && s.btnDisabled]}
            onPress={handleGenerate}
            disabled={loading}
          >
            {loading ? (
              <ActivityIndicator color={colors.bg} size="small" />
            ) : (
              <Text style={s.primaryBtnText}>Generate my identity {'→'}</Text>
            )}
          </Pressable>

          {error ? (
            <Text style={s.errorText}>{error}</Text>
          ) : null}

          <Pressable
            style={s.secondaryBtn}
            onPress={() => setImportVisible(true)}
          >
            <Text style={s.secondaryBtnText}>I already have an identity</Text>
          </Pressable>

          <Text style={s.meta}>
            Your keys are stored on this phone only. If you delete the app
            without a backup, your identity is gone.
          </Text>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = (colors, typography, spacing, radii) =>
  StyleSheet.create({
    safe: {
      flex: 1,
      backgroundColor: colors.bg,
    },
    flex: {
      flex: 1,
    },
    scrollContent: {
      flexGrow: 1,
      justifyContent: 'center',
      alignItems: 'center',
      padding: spacing.xl,
    },
    modal: {
      width: '100%',
      maxWidth: 400,
      alignItems: 'center',
    },
    logoWrap: {
      width: 70,
      height: 70,
      alignItems: 'center',
      justifyContent: 'center',
      marginBottom: 18,
    },
    logoImage: {
      width: 70,
      height: 70,
      borderRadius: 14,
    },
    title: {
      fontFamily: typography.display,
      fontSize: 20,
      color: colors.fg,
      fontWeight: '400',
      textAlign: 'center',
      marginBottom: 10,
      letterSpacing: -0.48,
    },
    titleAccent: {
      color: colors.accent,
      fontStyle: 'italic',
    },
    desc: {
      fontFamily: typography.mono,
      fontSize: 12,
      color: colors.fgDim,
      textAlign: 'center',
      lineHeight: 20,
      marginBottom: 20,
    },
    featuresList: {
      width: '100%',
      marginBottom: spacing.xxl,
    },
    featureRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      paddingVertical: 4,
    },
    featureCheck: {
      fontFamily: typography.mono,
      fontSize: 11,
      color: colors.accent,
      marginRight: 8,
      fontWeight: '600',
      lineHeight: 17,
    },
    featureText: {
      flex: 1,
      fontFamily: typography.mono,
      fontSize: 11,
      color: colors.fgDim,
      lineHeight: 17,
    },
    primaryBtn: {
      width: '100%',
      backgroundColor: colors.accent,
      paddingVertical: 14,
      paddingHorizontal: spacing.lg,
      borderRadius: 6,
      alignItems: 'center',
      justifyContent: 'center',
    },
    primaryBtnText: {
      fontFamily: typography.mono,
      fontSize: 12,
      color: '#041006',
      fontWeight: '600',
      letterSpacing: 0.96,
      textTransform: 'uppercase',
    },
    btnDisabled: {
      opacity: 0.6,
    },
    errorText: {
      fontFamily: typography.mono,
      fontSize: typography.size.xs,
      color: colors.danger,
      textAlign: 'center',
      marginTop: spacing.sm,
      marginBottom: spacing.xs,
    },
    secondaryBtn: {
      width: '100%',
      borderWidth: 1,
      borderColor: colors.lineStrong,
      paddingVertical: 14,
      paddingHorizontal: spacing.lg,
      borderRadius: 6,
      alignItems: 'center',
      justifyContent: 'center',
      marginTop: 8,
    },
    secondaryBtnText: {
      fontFamily: typography.mono,
      fontSize: 12,
      color: colors.fg,
      letterSpacing: 0.96,
      textTransform: 'uppercase',
    },
    meta: {
      fontFamily: typography.mono,
      fontSize: 9,
      color: colors.fgFaded,
      textAlign: 'center',
      marginTop: 14,
      lineHeight: 14,
    },
    closeBtn: {
      position: 'absolute',
      top: -spacing.sm,
      right: -spacing.sm,
      width: 36,
      height: 36,
      borderRadius: 18,
      backgroundColor: colors.bg3,
      alignItems: 'center',
      justifyContent: 'center',
      zIndex: 10,
    },
    closeBtnText: {
      fontSize: 22,
      color: colors.fgDim,
      lineHeight: 24,
    },
    codeCard: {
      width: '100%',
      borderWidth: 1,
      borderColor: colors.accent,
      backgroundColor: colors.accentSubtle,
      borderRadius: radii.sm,
      padding: spacing.md,
      marginVertical: spacing.sm,
    },
    codeCardBad: {
      borderColor: colors.danger,
    },
    codeCardTitle: {
      fontFamily: typography.mono,
      fontSize: 12,
      color: colors.accent,
      fontWeight: '600',
      marginBottom: 6,
    },
    codeCardSub: {
      fontFamily: typography.mono,
      fontSize: 10,
      color: colors.fgDim,
      marginBottom: 8,
    },
    codeCardClear: {
      fontFamily: typography.mono,
      fontSize: 11,
      color: colors.fg,
      textDecorationLine: 'underline',
    },
    textarea: {
      width: '100%',
      minHeight: 90,
      maxHeight: 120,
      fontFamily: typography.mono,
      fontSize: typography.size.xs,
      color: colors.accent,
      backgroundColor: colors.accentSubtle,
      borderWidth: 1,
      borderColor: colors.lineStrong,
      borderRadius: radii.sm,
      padding: spacing.md,
      marginVertical: spacing.sm,
    },
    statusText: {
      fontFamily: typography.mono,
      fontSize: typography.size.xs,
      color: colors.fgDim,
      marginBottom: spacing.sm,
      textAlign: 'center',
    },
    warning: {
      fontFamily: typography.mono,
      fontSize: typography.size.xs,
      color: colors.fgDim,
      textAlign: 'center',
      marginTop: spacing.xl,
      lineHeight: typography.size.xs * typography.lineHeight.loose,
    },
  });
