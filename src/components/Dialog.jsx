/**
 * Dialog — in-app themed modals that replace the bare iOS Alert / ActionSheet.
 * Everything here uses the app theme so it matches Offline's own design.
 *
 * Exports:
 *   <Sheet visible options onClose title message /> bottom action sheet
 *   <PromptModal visible title message value ... /> single text field
 *   <ConfirmModal visible title message ... />      confirm / cancel
 *   <PasscodeModal visible title ... onDone />       numeric keypad entry
 */

import React, { useState, useEffect } from 'react';
import {
  View, Text, Pressable, TextInput, StyleSheet, KeyboardAvoidingView, Platform,
} from 'react-native';
import { useTheme } from '../theme';
import { Modal } from './AppLock';

function Backdrop({ children, onClose }) {
  return (
    <Pressable style={bd.fill} onPress={onClose}>
      <Pressable style={bd.stop} onPress={() => {}}>{children}</Pressable>
    </Pressable>
  );
}

const bd = StyleSheet.create({
  fill: { flex: 1, backgroundColor: 'rgba(0,0,0,0.55)', justifyContent: 'center', alignItems: 'center', padding: 24 },
  stop: { width: '100%', alignItems: 'stretch' },
});

// ── Bottom action sheet ──────────────────────────────────────────────────────
export function Sheet({ visible, title, message, subtitle, subtitleLabel, options = [], onClose }) {
  const { colors, typography } = useTheme();
  if (!visible) return null;
  return (
    <Modal transparent animationType="fade" visible={visible} onRequestClose={onClose}>
      <Pressable style={shStyles.fill} onPress={onClose}>
        <Pressable style={[shStyles.card, { backgroundColor: colors.bg2 }]} onPress={() => {}}>
          <View style={[shStyles.inner, { backgroundColor: colors.bg3, borderColor: colors.lineStrong }]}>
            {title ? <Text style={[shStyles.title, { color: colors.fgDim, fontFamily: typography.mono }, subtitle || message ? { paddingBottom: 4 } : null, message ? { color: colors.fg, fontFamily: typography.bold, fontSize: 15 } : null]}>{title}</Text> : null}
            {subtitle ? (
              <View style={shStyles.sub}>
                {subtitleLabel ? <Text style={{ color: colors.fgDim, fontFamily: typography.mono, fontSize: 11, marginBottom: 2 }}>{subtitleLabel}</Text> : null}
                <Text selectable style={{ color: colors.accent, fontFamily: typography.mono, fontSize: 12, textAlign: 'center' }}>{subtitle}</Text>
              </View>
            ) : null}
            {message ? <Text style={[shStyles.msg, { color: colors.fgDim, fontFamily: typography.mono, borderBottomColor: colors.line }]}>{message}</Text> : null}
            {options.map((opt, i) => (
              <Pressable
                key={i}
                style={({ pressed }) => [shStyles.opt, { borderTopColor: colors.line, borderTopWidth: i === 0 ? 0 : StyleSheet.hairlineWidth, backgroundColor: pressed ? (colors.bg) : 'transparent' }]}
                onPress={() => { onClose?.(); setTimeout(() => opt.onPress?.(), 60); }}
              >
                {opt.Icon ? <View style={{ marginRight: 12 }}><opt.Icon size={18} color={opt.destructive ? colors.danger : colors.fg} /></View> : null}
                <Text style={{ color: opt.destructive ? colors.danger : colors.fg, fontFamily: typography.bold, fontSize: 15 }}>{opt.label}</Text>
              </Pressable>
            ))}
          </View>
          <Pressable style={[shStyles.cancel, { backgroundColor: colors.bg3, borderColor: colors.lineStrong }]} onPress={onClose}>
            <Text style={{ color: colors.accent, fontFamily: typography.bold, fontSize: 15 }}>Cancel</Text>
          </Pressable>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const shStyles = StyleSheet.create({
  fill: { flex: 1, backgroundColor: 'rgba(0,0,0,0.55)', justifyContent: 'flex-end', padding: 12, paddingBottom: 28 },
  card: { backgroundColor: 'transparent' },
  inner: { borderRadius: 16, borderWidth: 1, overflow: 'hidden', marginBottom: 10 },
  title: { fontSize: 12, textAlign: 'center', paddingVertical: 12, paddingHorizontal: 16 },
  msg: { fontSize: 13, lineHeight: 18, textAlign: 'center', paddingHorizontal: 20, paddingBottom: 14, borderBottomWidth: StyleSheet.hairlineWidth },
  sub: { alignItems: 'center', paddingHorizontal: 16, paddingBottom: 12 },
  opt: { flexDirection: 'row', alignItems: 'center', paddingVertical: 16, paddingHorizontal: 20 },
  cancel: { borderRadius: 16, borderWidth: 1, paddingVertical: 16, alignItems: 'center' },
});

// ── Single-field prompt ──────────────────────────────────────────────────────
export function PromptModal({ visible, title, message, placeholder, initialValue = '', confirmLabel = 'Save', onConfirm, onClose }) {
  const { colors, typography } = useTheme();
  const [val, setVal] = useState(initialValue);
  useEffect(() => { if (visible) setVal(initialValue); }, [visible, initialValue]);
  if (!visible) return null;
  return (
    <Modal transparent animationType="fade" visible={visible} onRequestClose={onClose}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1 }}>
        <Backdrop onClose={onClose}>
          <View style={[dlg.card, { backgroundColor: colors.bg3, borderColor: colors.lineStrong }]}>
            <Text style={[dlg.title, { color: colors.fg, fontFamily: typography.bold }]}>{title}</Text>
            {message ? <Text style={[dlg.msg, { color: colors.fgDim, fontFamily: typography.mono }]}>{message}</Text> : null}
            <TextInput
              value={val}
              onChangeText={setVal}
              placeholder={placeholder}
              placeholderTextColor={colors.fgFaded}
              autoFocus
              style={[dlg.input, { color: colors.fg, borderColor: colors.accent, fontFamily: typography.mono }]}
            />
            <View style={dlg.row}>
              <Pressable style={dlg.btn} onPress={onClose}><Text style={{ color: colors.fgDim, fontFamily: typography.bold }}>Cancel</Text></Pressable>
              <Pressable style={dlg.btn} onPress={() => { onConfirm?.(val); onClose?.(); }}><Text style={{ color: colors.accent, fontFamily: typography.bold }}>{confirmLabel}</Text></Pressable>
            </View>
          </View>
        </Backdrop>
      </KeyboardAvoidingView>
    </Modal>
  );
}

// ── Confirm / cancel ─────────────────────────────────────────────────────────
export function ConfirmModal({ visible, title, message, confirmLabel = 'Confirm', destructive = true, cancel = true, onConfirm, onClose }) {
  const { colors, typography } = useTheme();
  if (!visible) return null;
  return (
    <Modal transparent animationType="fade" visible={visible} onRequestClose={onClose}>
      <Backdrop onClose={onClose}>
        <View style={[dlg.card, { backgroundColor: colors.bg3, borderColor: colors.lineStrong }]}>
          <Text style={[dlg.title, { color: colors.fg, fontFamily: typography.bold }]}>{title}</Text>
          {message ? <Text style={[dlg.msg, { color: colors.fgDim, fontFamily: typography.mono }]}>{message}</Text> : null}
          <View style={dlg.row}>
            {cancel ? <Pressable style={dlg.btn} onPress={onClose}><Text style={{ color: colors.fgDim, fontFamily: typography.bold }}>Cancel</Text></Pressable> : null}
            <Pressable style={dlg.btn} onPress={() => { onConfirm?.(); onClose?.(); }}><Text style={{ color: destructive ? colors.danger : colors.accent, fontFamily: typography.bold }}>{confirmLabel}</Text></Pressable>
          </View>
        </View>
      </Backdrop>
    </Modal>
  );
}

// ── Numeric passcode keypad (matches the unlock screen) ──────────────────────
export function PasscodeModal({ visible, title = 'Set passcode', subtitle, length = 4, locked = false, onDone, onClose }) {
  const { colors, typography } = useTheme();
  const [code, setCode] = useState('');
  useEffect(() => { if (visible) setCode(''); }, [visible]);
  if (!visible) return null;

  const press = (d) => {
    if (locked || code.length >= length) return;
    const next = code + d;
    setCode(next);
    if (next.length === length) {
      setTimeout(() => { onDone?.(next); setCode(''); }, 120);
    }
  };
  const back = () => setCode((c) => c.slice(0, -1));

  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', '⌫'];
  return (
    <Modal transparent animationType="fade" visible={visible} onRequestClose={onClose}>
      <View style={[pk.fill, { backgroundColor: colors.bg }]}>
        <Pressable style={pk.close} onPress={onClose}><Text style={{ color: colors.fgDim, fontFamily: typography.bold, fontSize: 15 }}>Cancel</Text></Pressable>
        <Text style={[pk.title, { color: colors.fg, fontFamily: typography.bold }]}>{title}</Text>
        {subtitle ? <Text style={[pk.sub, { color: colors.fgDim, fontFamily: typography.mono }]}>{subtitle}</Text> : null}
        <View style={pk.dots}>
          {Array.from({ length }).map((_, i) => (
            <View key={i} style={[pk.dot, { borderColor: colors.accent, backgroundColor: i < code.length ? colors.accent : 'transparent' }]} />
          ))}
        </View>
        <View style={pk.pad}>
          {keys.map((k, i) => (
            <Pressable
              key={i}
              disabled={k === ''}
              style={({ pressed }) => [pk.key, { backgroundColor: k === '' ? 'transparent' : pressed ? colors.accent : (colors.bg3) }]}
              onPress={() => { if (k === '⌫') back(); else if (k) press(k); }}
            >
              <Text style={{ color: colors.fg, fontSize: 24, fontFamily: typography.mono }}>{k}</Text>
            </Pressable>
          ))}
        </View>
      </View>
    </Modal>
  );
}

const dlg = StyleSheet.create({
  card: { borderRadius: 16, borderWidth: 1, padding: 20 },
  title: { fontSize: 17, marginBottom: 6 },
  msg: { fontSize: 13, marginBottom: 14, lineHeight: 18 },
  input: { borderBottomWidth: 1.5, fontSize: 16, paddingVertical: 8, marginBottom: 18 },
  row: { flexDirection: 'row', justifyContent: 'flex-end', gap: 22 },
  btn: { paddingVertical: 6, paddingHorizontal: 8 },
});

const pk = StyleSheet.create({
  fill: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 40 },
  close: { position: 'absolute', top: 60, left: 24 },
  title: { fontSize: 20, marginBottom: 6 },
  sub: { fontSize: 13, marginBottom: 30, textAlign: 'center' },
  dots: { flexDirection: 'row', gap: 18, marginBottom: 44 },
  dot: { width: 15, height: 15, borderRadius: 8, borderWidth: 1.5 },
  pad: { flexDirection: 'row', flexWrap: 'wrap', width: 280, justifyContent: 'space-between', rowGap: 18 },
  key: { width: 80, height: 80, borderRadius: 40, alignItems: 'center', justifyContent: 'center' },
});

export default { Sheet, PromptModal, ConfirmModal, PasscodeModal };
