/**
 * SettingsScreen — ported to match the web app (web/app.html #settingsModal).
 *
 * Mirrors the original groups and copy exactly: Appearance, Notifications,
 * Privacy, Auto-delete account, Passcode, Identity, Security & verification,
 * Sign in on another device. Labels/sub-text/order match the web reference so
 * this reads like the app did before the GitHub ban. Toggles persist through
 * actions.setSettings; wipe/export use the real crypto/storage helpers.
 */

import React, { useState, useCallback, useEffect } from 'react';
import { ThemedScrollView } from '../components/ThemedScroll';
import {
  View,
  Text,
  ScrollView,
  TouchableOpacity,
  Alert,
  StyleSheet,
  Platform,
  Linking,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import Clipboard from '@react-native-clipboard/clipboard';
import { useApp } from '../state/store';
import { useTheme, THEMES } from '../theme';
import { useToast } from '../components/Toast';
import { exportAccountForMobile } from '../services/crypto';
import ws from '../services/websocket';
import { shortId } from '../utils/helpers';
import outbox from '../services/outbox';
import nearby from '../services/nearby';
import { wipeEverything } from '../services/wipe';
import { runningBundleHash, copyExpiring } from '../native/CallKitModule';
import { getBootLog } from '../bootlog';
import { presenceSettingChanged } from '../services/presence';
import { BackIcon } from '../components/Icons';
import { CallPill } from '../components/ActiveCallBanner';
import { Sheet, ConfirmModal, PasscodeModal } from '../components/Dialog';
import { useWaitText } from '../components/PinOverlay';
import { tryPin } from '../services/passcode';

const AUTO_DELETE = [
  { label: 'Never', value: 0 },
  { label: '1 week', value: 7 },
  { label: '2 weeks', value: 14 },
  { label: '1 month', value: 30 },
  { label: '3 months', value: 90 },
  { label: '6 months', value: 180 },
];

export default function SettingsScreen({ navigation }) {
  const { state, actions } = useApp();
  const { colors, typography, spacing, setThemeName, themeName } = useTheme();
  const [bundleHash] = useState(() => runningBundleHash());
  const toast = useToast();
  const [settings, setLocal] = useState(state.settings || {});
  const [exportCode, setExportCode] = useState(null);
  const [lockSheet, setLockSheet] = useState(false);
  const [passcodeStage, setPasscodeStage] = useState(null); // null | 'set' | 'confirm'
  const [firstPin, setFirstPin] = useState('');
  const [wipeVisible, setWipeVisible] = useState(false);
  const [wipeScope, setWipeScope] = useState(null); // 'account' | 'phone'
  const [, setTick] = useState(0);
  useEffect(() => {
    const iv = setInterval(() => setTick((n) => n + 1), 2000);
    return () => clearInterval(iv);
  }, []);

  const ago = (t) => (t ? Math.max(0, Math.round((Date.now() - t) / 1000)) + 's ago' : 'never');
  const st = ws.stats || {};
  const connLine = (ws.isConnected ? 'Connected' : 'Reconnecting…')
    + ' · last packet ' + ago(st.lastIn) + ' · ' + outbox.pendingCount() + ' unconfirmed';
  // Diagnostics are meant to be pasted to support: they carry connection
  // health only. No IDs, contact names, keys, IPs or message details.
  const copyDiagnostics = () => {
    const known = [state.myId, ...Object.keys(state.contacts || {}), ...Object.keys(state.groups || {})]
      .filter((x) => x && String(x).length >= 6);
    const scrub = (line) => {
      let out = String(line);
      for (const id of known) {
        out = out.split(id).join('<id>');
        const s = shortId(id);
        if (s && s !== id) out = out.split(s).join('<id>');
      }
      return out
        .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '<ip>')
        .replace(/\b[0-9a-f:]{2,}:[0-9a-f:]{2,}\b/gi, (m) => (m.split(':').length > 3 ? '<ip>' : m))
        .replace(/https?:\/\/\S+/g, '<url>')
        .replace(/[A-Za-z0-9+/=_]{16,}/g, '<redacted>');
    };
    const lines = [
      'Offline diagnostics',
      'platform: ' + Platform.OS + ' ' + Platform.Version,
      'build: ' + (bundleHash ? bundleHash.slice(0, 12) : '-'),
      'connected: ' + ws.isConnected,
      'connections opened ' + (st.opens || 0) + ' · closed ' + (st.closes || 0),
      'last in ' + ago(st.lastIn),
      'unconfirmed messages: ' + outbox.pendingCount(),
      'contacts: ' + Object.keys(state.contacts || {}).filter((k) => !k.startsWith('g_')).length
        + ' · groups: ' + Object.keys(state.groups || {}).length,
      '',
      ...getBootLog().slice(-60).map(scrub),
    ];
    Clipboard.setString(lines.join('\n'));
    toast.show('Diagnostics copied · no IDs or keys included');
  };

  const set = useCallback((key, value) => {
    setLocal((prev) => ({ ...prev, [key]: value }));
    actions.setSettings({ [key]: value });
  }, [actions]);

  function chooseTheme(id) {
    set('theme', id);
    set('lightTheme', id === 'light');
    if (setThemeName) setThemeName(id);
  }

  function copyId() {
    if (state.myId) { Clipboard.setString(state.myId); toast.show('ID copied'); }
  }

  // With an app lock on, the code is asked for again before anything that
  // hands out the account or takes the lock away: the phone may have been
  // picked up while it was open.
  const [asking, setAsking] = useState(null); // { then, error }
  const waiting = useWaitText();
  function withPasscode(then) {
    if (settings.passcode) setAsking({ then }); else then();
  }
  function answerPasscode(pin) {
    const { ok, error } = tryPin(pin, settings.passcode);
    if (!ok) { setAsking((a) => a && { ...a, error }); return; }
    const { then } = asking;
    setAsking(null);
    setTimeout(then, 60);
  }

  function configurePin() {
    if (settings.passcode) { withPasscode(() => setLockSheet(true)); return; }
    setFirstPin('');
    setPasscodeStage('set');
  }

  async function generateSignInCode() {
    try {
      // { code, password }: the code is encrypted with a random password that
      // is only SHOWN (never copied), so a code that leaks through the
      // clipboard, a sync service or a screenshot of the code alone is useless.
      const out = await exportAccountForMobile(state.myKeys);
      setExportCode(out);
      return out;
    } catch (e) {
      toast.show('Could not generate code');
      return null;
    }
  }

  function copyExportCode() {
    if (!exportCode) return;
    const code = exportCode.code;
    copyExpiring(code, 60);
    toast.show('Code copied · clipboard clears in 60 s');
  }

  // The backup is the sign-in code: it holds the PRIVATE keys. Explain that
  // first, and clear the clipboard again after a minute.
  const [backupVisible, setBackupVisible] = useState(false);
  function exportKeys() { setBackupVisible(true); }
  function copyBackup() {
    (async () => {
      try {
        const out = await generateSignInCode();
        if (!out) return;
        const code = out.code;
        copyExpiring(code, 60);
        toast.show('Code copied · write down the password shown under "Sign in on another device"', { duration: 6000 });
      } catch { toast.show('Export failed'); }
    })();
  }

  function wipeIdentity() { setWipeVisible(true); }
  function doWipe() {
    const scope = wipeScope;
    const done = wipeEverything(actions, { myId: state.myId, myKeys: state.myKeys }, scope);
    toast.show('Identity wiped');
    done.then((ok) => {
      if (scope !== 'account') return;
      toast.show(ok ? 'Account deleted from the server' : 'No connection. The server deletes your account when this phone is online with Offline open', { duration: 6000 });
    });
  }

  const t = { colors, typography };

  return (
    <SafeAreaView edges={['top']} style={{ flex: 1, backgroundColor: colors.bg }}>
      <View style={[styles.header, { borderColor: colors.line }]}>
        <TouchableOpacity onPress={() => navigation.goBack()} style={styles.back}>
          <BackIcon size={22} color={colors.fg} />
        </TouchableOpacity>
        <Text style={[styles.title, { color: colors.fg, fontFamily: typography.bold }]}>Settings</Text>
        <CallPill style={{ marginLeft: 'auto' }} />
      </View>

      <ThemedScrollView contentContainerStyle={{ padding: spacing.base, paddingBottom: 48 }}>
        {/* Appearance */}
        <Group title="Appearance" {...t}>
          <View style={styles.rowCol}>
            <Text style={[styles.label, { color: colors.fg, fontFamily: typography.mono }]}>Theme</Text>
            <Text style={[styles.sub, { color: colors.fgDim, fontFamily: typography.mono }]}>Terminal green, pure dark or light</Text>
            <View style={styles.chips}>
              {THEMES.map((o) => {
                const active = (themeName || 'terminal') === o.id;
                return (
                  <TouchableOpacity key={o.id} onPress={() => chooseTheme(o.id)}
                    style={[styles.chip, { borderColor: active ? colors.accent : colors.lineStrong, backgroundColor: active ? colors.accentSubtle : 'transparent' }]}>
                    <Text style={{ color: active ? colors.accent : colors.fgDim, fontFamily: typography.mono, fontSize: 12 }}>{o.label}</Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          </View>
        </Group>

        {/* Notifications */}
        <Group title="Notifications" {...t}>
          <ToggleRow label="Sound on new message" sub="Subtle chime when receiving"
            value={settings.sound !== false} onChange={(v) => set('sound', v)} {...t} />
          <ToggleRow label="Haptic feedback" sub="Vibrate on events"
            value={settings.haptic !== false} onChange={(v) => set('haptic', v)} last {...t} />
        </Group>

        {/* Privacy */}
        <Group title="Privacy" {...t}>
          <ToggleRow label="Show online status" sub="If off, you cannot see when others are online"
            value={settings.presence !== false} onChange={(v) => { set('presence', v); presenceSettingChanged(v); }} {...t} />
          <ToggleRow label="Show typing indicator" sub="Let contacts see when you type"
            value={settings.typing !== false} onChange={(v) => set('typing', v)} {...t} />
          <ToggleRow label="Read receipts" sub="Show when you've read messages"
            value={settings.receipts !== false} onChange={(v) => set('receipts', v)} {...t} />
          <ToggleRow label="Link previews" sub="Off = even more private"
            value={settings.previews !== false} onChange={(v) => set('previews', v)} last {...t} />
        </Group>

        {/* Auto-delete account */}
        <Group title="Auto-delete account" {...t}>
          <View style={styles.rowCol}>
            <Text style={[styles.label, { color: colors.fg, fontFamily: typography.mono }]}>Wipe after inactivity</Text>
            <Text style={[styles.sub, { color: colors.fgDim, fontFamily: typography.mono }]}>Account auto-deletes if unused</Text>
            <View style={styles.chips}>
              {AUTO_DELETE.map((o) => {
                const active = (settings.autoDeleteDays || 0) === o.value;
                return (
                  <TouchableOpacity key={o.value} onPress={() => set('autoDeleteDays', o.value)}
                    style={[styles.chip, { borderColor: active ? colors.accent : colors.lineStrong, backgroundColor: active ? colors.accentSubtle : 'transparent' }]}>
                    <Text style={{ color: active ? colors.accent : colors.fgDim, fontFamily: typography.mono, fontSize: 12 }}>{o.label}</Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          </View>
        </Group>

        {/* Passcode */}
        <Group title="Passcode" {...t}>
          <NavRow label="App lock" sub={settings.passcode ? 'Enabled' : 'Not set'} onPress={configurePin} last {...t} />
        </Group>

        {/* Identity */}
        <Group title="Identity" {...t}>
          <TouchableOpacity onPress={copyId} style={styles.row}>
            <Text style={[styles.label, { color: colors.fg, fontFamily: typography.mono }]}>Your ID</Text>
            <Text selectable style={{ color: colors.accent, fontFamily: typography.mono, fontSize: 12 }}>
              {state.myId ? shortId(state.myId) : '—'}
            </Text>
          </TouchableOpacity>
          <View style={styles.actionsCol}>
            <TouchableOpacity onPress={exportKeys} style={[styles.secondaryBtn, { borderColor: colors.lineStrong }]}>
              <Text style={{ color: colors.fg, fontFamily: typography.mono, fontSize: 13 }}>Export keys (backup)</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={wipeIdentity} style={[styles.dangerBtn, { borderColor: colors.danger }]}>
              <Text style={{ color: colors.danger, fontFamily: typography.bold, fontSize: 13 }}>⚠ Wipe identity & messages</Text>
            </TouchableOpacity>
          </View>
        </Group>

        <Group title="Connection" {...t}>
          {nearby.supported() && (
            <ToggleRow label="Bluetooth messages" sub={nearby.statusLine()}
              value={settings.nearby === true} onChange={(v) => set('nearby', v)} {...t} />
          )}
          <NavRow label="Copy diagnostics" sub={connLine} onPress={copyDiagnostics} last {...t} />
        </Group>

        {/* Security & verification */}
        <Group title="Security & verification" {...t}>
          <NavRow
            label="How encryption works"
            sub="Opens offlineapp.org/docs"
            onPress={() => { Linking.openURL('https://offlineapp.org/docs').catch(() => toast.show('Could not open the page')); }}
            {...t}
          />
          <NavRow
            label="Privacy policy"
            sub="Opens offlineapp.org/privacy"
            onPress={() => { Linking.openURL('https://offlineapp.org/privacy').catch(() => toast.show('Could not open the page')); }}
            {...t}
          />
          <NavRow
            label="Verifiable build"
            sub={bundleHash ? 'SHA-256 ' + bundleHash.slice(0, 16) + '…  · tap to copy' : 'Not available in this build'}
            onPress={() => { if (bundleHash) { Clipboard.setString(bundleHash); toast.show('Build hash copied'); } }}
            last
            {...t}
          />
        </Group>

        {/* Sign in on another device */}
        <Group title="Sign in on another device" {...t}>
          <View style={styles.rowCol}>
            <Text style={[styles.label, { color: colors.fg, fontFamily: typography.mono }]}>Use this identity on another device</Text>
            <Text style={[styles.sub, { color: colors.fgDim, fontFamily: typography.mono }]}>
              Generate a sign-in code to use this SAME identity on another device. Copy the code, then on the other device choose "I already have an identity", tap Paste and type the password shown here.{' '}
              <Text style={{ color: colors.danger }}>Anyone with the code AND the password can impersonate you.</Text> Never send them together.
            </Text>
            <TouchableOpacity onPress={() => withPasscode(generateSignInCode)} style={[styles.primaryBtn, { backgroundColor: colors.accent }]}>
              <Text style={{ color: colors.bg, fontFamily: typography.bold, fontSize: 13 }}>Generate sign-in code</Text>
            </TouchableOpacity>
            {exportCode != null && (
              <View style={{ marginTop: 8 }}>
                <Text numberOfLines={3} ellipsizeMode="middle" style={[styles.codeBox, { color: colors.accent, borderColor: colors.lineStrong, fontFamily: typography.mono }]}>
                  {exportCode.code}
                </Text>
                <Text style={[styles.sub, { color: colors.fgDim, fontFamily: typography.mono, marginTop: 8 }]}>Password (type it by hand on the other device):</Text>
                <Text selectable={false} style={{ color: colors.fg, fontFamily: typography.mono, fontSize: 20, letterSpacing: 2, marginTop: 4 }}>
                  {exportCode.password}
                </Text>
                <View style={{ flexDirection: 'row', gap: 6, marginTop: 6 }}>
                  <TouchableOpacity onPress={copyExportCode} style={[styles.secondaryBtn, { flex: 1, borderColor: colors.lineStrong }]}>
                    <Text style={{ color: colors.fg, fontFamily: typography.mono, fontSize: 12 }}>Copy</Text>
                  </TouchableOpacity>
                  <TouchableOpacity onPress={() => setExportCode(null)} style={[styles.secondaryBtn, { flex: 1, borderColor: colors.lineStrong }]}>
                    <Text style={{ color: colors.fg, fontFamily: typography.mono, fontSize: 12 }}>Hide</Text>
                  </TouchableOpacity>
                </View>
              </View>
            )}
          </View>
        </Group>

        <Text style={[styles.meta, { color: colors.fgFaded, fontFamily: typography.mono }]}>
          Offline · All data stays on this device.
        </Text>
      </ThemedScrollView>

      <Sheet
        visible={lockSheet}
        title="App lock"
        options={[
          { label: 'Change passcode', onPress: () => { setFirstPin(''); setPasscodeStage('set'); } },
          { label: 'Remove passcode', destructive: true, onPress: () => { set('passcode', null); toast.show('Passcode removed'); } },
        ]}
        onClose={() => setLockSheet(false)}
      />
      <PasscodeModal
        visible={!!asking}
        title="Enter passcode"
        subtitle={waiting || (asking && asking.error) || 'Enter your current passcode'}
        length={(settings.passcode || '').length || 4}
        locked={!!waiting}
        onDone={answerPasscode}
        onClose={() => setAsking(null)}
      />
      <PasscodeModal
        visible={passcodeStage === 'set'}
        title="Set passcode"
        subtitle="Choose a 4-digit passcode"
        length={4}
        onDone={(pin) => { setFirstPin(pin); setPasscodeStage('confirm'); }}
        onClose={() => setPasscodeStage(null)}
      />
      <PasscodeModal
        visible={passcodeStage === 'confirm'}
        title="Confirm passcode"
        subtitle="Enter it again to confirm"
        length={4}
        onDone={(pin) => {
          if (pin === firstPin) { set('passcode', pin); toast.show('Passcode set'); setPasscodeStage(null); }
          else { toast.show('Passcodes did not match'); setFirstPin(''); setPasscodeStage('set'); }
        }}
        onClose={() => setPasscodeStage(null)}
      />
      <Sheet
        visible={wipeVisible}
        title="Wipe identity & messages"
        options={[
          { label: 'Delete account', destructive: true, onPress: () => setWipeScope('account') },
          { label: 'Wipe this phone only', destructive: true, onPress: () => setWipeScope('phone') },
        ]}
        onClose={() => setWipeVisible(false)}
      />
      <ConfirmModal
        visible={!!wipeScope}
        title={wipeScope === 'phone' ? 'Wipe this phone only' : 'Delete account'}
        message={wipeScope === 'phone'
          ? 'This erases your keys, contacts and messages on this phone. Your ID stays, so you can keep using it on another phone or restore it from a backup. This cannot be undone.'
          : "Your keys, contacts and messages are erased from this phone, and your ID is removed from our server.\n\nIf someone sent you a message that has not arrived yet, it is deleted too. It is locked with your key, so we can never read it.\n\nYour ID stops working on all your phones, and a backup cannot bring it back. This cannot be undone."}
        confirmLabel={wipeScope === 'phone' ? 'Wipe' : 'Delete'}
        onConfirm={doWipe}
        onClose={() => setWipeScope(null)}
      />
      <ConfirmModal
        visible={backupVisible}
        title="Back up your identity"
        message={'The backup is your sign-in code. It holds your private keys, so you keep the same ID and contacts can still reach you after a new phone or reinstall.\n\nIt does NOT include messages, contacts or groups: those exist only on this phone.\n\nThe code is locked with a password that is shown, not copied. Anyone with BOTH can read new messages and pose as you. Keep them apart (for example the code in a password manager, the password on paper). To restore: "I already have an identity" → Paste, then type the password.'}
        confirmLabel="Copy backup"
        destructive={false}
        onConfirm={() => setTimeout(() => withPasscode(copyBackup), 60)}
        onClose={() => setBackupVisible(false)}
      />
    </SafeAreaView>
  );
}

function Group({ title, children, colors, typography }) {
  return (
    <View style={{ marginBottom: 22 }}>
      <Text style={{ color: colors.accent, fontFamily: typography.mono, fontSize: 11, textTransform: 'uppercase', letterSpacing: 1, marginBottom: 8 }}>{title}</Text>
      <View style={{ borderWidth: 1, borderColor: colors.line, borderRadius: 12, backgroundColor: colors.bg2, overflow: 'hidden' }}>{children}</View>
    </View>
  );
}

function ToggleRow({ label, sub, value, onChange, colors, typography, last }) {
  return (
    <View style={[styles.row, !last && styles.rowBorder, { borderColor: colors.line }]}>
      <View style={{ flex: 1, paddingRight: 12 }}>
        <Text style={[styles.label, { color: colors.fg, fontFamily: typography.mono }]}>{label}</Text>
        {sub ? <Text style={[styles.sub, { color: colors.fgDim, fontFamily: typography.mono }]}>{sub}</Text> : null}
      </View>
      <Pill value={value} onChange={onChange} colors={colors} />
    </View>
  );
}

function NavRow({ label, sub, onPress, colors, typography, last }) {
  return (
    <TouchableOpacity onPress={onPress} style={[styles.row, !last && styles.rowBorder, { borderColor: colors.line }]}>
      <View style={{ flex: 1 }}>
        <Text style={[styles.label, { color: colors.fg, fontFamily: typography.mono }]}>{label}</Text>
        {sub ? <Text style={[styles.sub, { color: colors.fgDim, fontFamily: typography.mono }]}>{sub}</Text> : null}
      </View>
      <Text style={{ color: colors.fgDim, fontSize: 18 }}>›</Text>
    </TouchableOpacity>
  );
}

function Pill({ value, onChange, colors }) {
  return (
    <TouchableOpacity activeOpacity={0.8} onPress={() => onChange(!value)}
      style={{ width: 44, height: 26, borderRadius: 999, padding: 3, backgroundColor: value ? colors.accent : colors.bg3, borderWidth: 1, borderColor: value ? colors.accent : colors.lineStrong }}>
      <View style={{ width: 18, height: 18, borderRadius: 999, backgroundColor: value ? colors.bg : colors.fgDim, alignSelf: value ? 'flex-end' : 'flex-start' }} />
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingVertical: 12, borderBottomWidth: 1 },
  back: { padding: 6, marginRight: 6 },
  title: { fontSize: 18 },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 14, paddingVertical: 13 },
  rowCol: { paddingHorizontal: 14, paddingVertical: 13 },
  rowBorder: { borderBottomWidth: StyleSheet.hairlineWidth },
  label: { fontSize: 14 },
  sub: { fontSize: 11, marginTop: 3 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', marginTop: 10, marginHorizontal: -3 },
  chip: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: 999, borderWidth: 1, margin: 3 },
  actionsCol: { padding: 12, gap: 8 },
  secondaryBtn: { borderWidth: 1, borderRadius: 8, paddingVertical: 11, alignItems: 'center' },
  primaryBtn: { borderRadius: 8, paddingVertical: 12, alignItems: 'center', marginTop: 10 },
  dangerBtn: { borderWidth: 1, borderRadius: 8, paddingVertical: 11, alignItems: 'center' },
  codeBox: { borderWidth: 1, borderRadius: 6, padding: 10, fontSize: 10, minHeight: 120, textAlignVertical: 'top' },
  meta: { fontSize: 11, textAlign: 'center', marginTop: 8 },
});
