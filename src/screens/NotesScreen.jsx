/**
 * NotesScreen — "Encrypted notes" (local only), ported to match the web app
 * (web/app.html #notesModal): a searchable list of notes (title + preview +
 * relative time) and a title/body editor reached by tapping a note or the + /
 * "new" button. Stored on-device via ls('notes'); never sent to the server.
 *
 * Rich text (WYSIWYG): the editor renders styled runs inside the TextInput, so
 * bold / italic / underline / heading / code show as you type — no markers.
 * Bullets (•), numbers and checkboxes (☐ ☑) are real characters; Enter
 * continues a list. The body is still stored as lightweight markdown (see
 * services/richText), so existing notes open unchanged. No native dependency.
 */

import React, { useState, useRef, useCallback } from 'react';
import { View, Text, TextInput, FlatList, TouchableOpacity, StyleSheet, KeyboardAvoidingView, Platform } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTheme } from '../theme';
import { ThemedFlatList } from '../components/ThemedScroll';
import { ls } from '../services/storage';
import { BackIcon } from '../components/Icons';
import { CallPill } from '../components/ActiveCallBanner';
import { ConfirmModal } from '../components/Dialog';
import rt from '../services/richText';

function relTime(ts) {
  const diff = Date.now() - ts * 1000;
  if (diff < 60000) return 'just now';
  if (diff < 3600000) return Math.floor(diff / 60000) + 'm ago';
  if (diff < 86400000) return Math.floor(diff / 3600000) + 'h ago';
  return new Date(ts * 1000).toLocaleDateString();
}

// Accept both the new {title, body} shape and the legacy {text} shape.
function normalize(n) {
  if (n.title !== undefined || n.body !== undefined) return n;
  const text = n.text || '';
  return { id: n.id, ts: n.ts, title: (text.split('\n')[0] || 'Untitled').slice(0, 60), body: text };
}

const TOOLS = [
  { cmd: 'bold', flag: rt.B, label: 'B', weight: 'bold' },
  { cmd: 'italic', flag: rt.I, label: 'I', italic: true },
  { cmd: 'underline', flag: rt.U, label: 'U', underline: true },
  { sep: true },
  { cmd: 'h1', flag: rt.H, label: 'H' },
  { cmd: 'ul', label: '•' },
  { cmd: 'ol', label: '1.' },
  { cmd: 'check', label: '☐' },
  { sep: true },
  { cmd: 'code', flag: rt.C, label: '</>' },
];

// Styled runs rendered INSIDE the TextInput, so formatting shows while typing.
function RichRuns({ model, colors, typography }) {
  return rt.toRuns(model).map((r) => {
    const f = r.flags;
    const style = {
      fontFamily: (f & rt.B) || (f & rt.H) ? typography.bold : typography.mono,
      fontStyle: f & rt.I ? 'italic' : 'normal',
      textDecorationLine: f & rt.U ? 'underline' : 'none',
      fontSize: f & rt.H ? 20 : 14,
      color: f & rt.C ? colors.accent : colors.fg,
      backgroundColor: f & rt.C ? colors.bg3 : 'transparent',
    };
    return <Text key={r.key} style={style}>{r.text}</Text>;
  });
}

export default function NotesScreen({ navigation }) {
  const { colors, typography, spacing } = useTheme();
  const [notes, setNotes] = useState(() => (ls('notes') || []).map(normalize));
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState(null); // { id, title, body, ts } or null
  const [draftTitle, setDraftTitle] = useState('');
  const [model, setModel] = useState({ text: '', styles: [] });
  const modelRef = useRef(model);
  const [typing, setTyping] = useState(null); // style for the next typed char (toggle with no selection)
  const typingRef = useRef(null);
  const [pendingSel, setPendingSel] = useState(null);
  const selRef = useRef({ start: 0, end: 0 });
  const [, setSelTick] = useState(0);
  const [confirmDelete, setConfirmDelete] = useState(null);

  const persist = useCallback((next) => { setNotes(next); ls('notes', next); }, []);

  const setRich = (m) => { modelRef.current = m; setModel(m); };
  const setTypingStyle = (t) => { typingRef.current = t; setTyping(t); };

  function openNote(n) {
    setEditing(n);
    setDraftTitle(n.title || '');
    const m = rt.fromMarkdown(n.body || '');
    setRich(m);
    setTypingStyle(null);
    selRef.current = { start: m.text.length, end: m.text.length };
  }

  function newNote() {
    openNote({ id: Date.now().toString(36), ts: Date.now() / 1000, title: '', body: '' });
  }

  function onChangeBody(nextText) {
    const res = rt.applyTextChange(modelRef.current, nextText, typingRef.current);
    setRich(res.model);
    if (typingRef.current != null) setTypingStyle(null);
    if (res.caret != null) {
      selRef.current = { start: res.caret, end: res.caret };
      setPendingSel({ start: res.caret, end: res.caret });
    } else if (pendingSel) {
      setPendingSel(null);
    }
  }

  function onSelectionChange(e) {
    const sel = e.nativeEvent.selection;
    const prev = selRef.current;
    selRef.current = sel;
    if (pendingSel) setPendingSel(null);
    // Moving the caret (not just typing) drops a pending toggle.
    if (typingRef.current != null && (sel.end !== sel.start || Math.abs(sel.start - prev.start) > 1)) {
      setTypingStyle(null);
    }
    setSelTick((n) => n + 1);
  }

  function format(t) {
    const sel = selRef.current;
    const m = modelRef.current;
    if (['ul', 'ol', 'check', 'h1'].includes(t.cmd)) {
      const res = rt.toggleLine(m, sel, t.cmd);
      setRich(res.model);
      const c = t.cmd === 'h1' ? sel : { start: res.caret, end: res.caret };
      selRef.current = c;
      setPendingSel(c);
      return;
    }
    if (sel.end > sel.start) {
      setRich(rt.toggleInline(m, sel, t.flag));
      setPendingSel({ ...sel });
    } else {
      // No selection: the NEXT characters typed get (or lose) this style.
      const cur = typingRef.current != null ? typingRef.current
        : (sel.start > 0 && m.text[sel.start - 1] !== '\n' ? m.styles[sel.start - 1] || 0 : 0);
      setTypingStyle(cur ^ t.flag);
    }
  }

  function saveEditor() {
    const title = draftTitle.trim();
    const body = rt.toMarkdown(modelRef.current);
    if (!title && !modelRef.current.text.trim()) { setEditing(null); return; } // discard empty
    const firstLine = rt.plainPreview(body).split('\n')[0] || 'Untitled';
    const updated = { id: editing.id, ts: Date.now() / 1000, title: title || firstLine.slice(0, 60), body };
    const exists = notes.some((n) => n.id === editing.id);
    const next = exists ? notes.map((n) => (n.id === editing.id ? updated : n)) : [updated, ...notes];
    persist(next);
    setEditing(null);
  }

  const deleteDialog = (
    <ConfirmModal
      visible={!!confirmDelete}
      title="Delete note"
      message="Delete this note? This can't be undone."
      confirmLabel="Delete"
      destructive
      onConfirm={() => { const id = confirmDelete; persist(notes.filter((n) => n.id !== id)); setEditing(null); }}
      onClose={() => setConfirmDelete(null)}
    />
  );

  const filtered = query
    ? notes.filter((n) => (n.title || '').toLowerCase().includes(query.toLowerCase())
      || rt.plainPreview(n.body).toLowerCase().includes(query.toLowerCase()))
    : [...notes].sort((a, b) => (b.ts || 0) - (a.ts || 0));

  // ---- Editor view ----
  if (editing) {
    const sel = selRef.current;
    return (
      <SafeAreaView edges={['top']} style={{ flex: 1, backgroundColor: colors.bg }}>
        <View style={[styles.header, { borderColor: colors.line }]}>
          <TouchableOpacity onPress={saveEditor} style={styles.back}>
            <BackIcon size={22} color={colors.fg} />
          </TouchableOpacity>
          <Text style={[styles.title, { color: colors.fg, fontFamily: typography.bold }]}>Note</Text>
          <TouchableOpacity onPress={saveEditor} style={{ marginLeft: 'auto', padding: 6 }}>
            <Text style={{ color: colors.accent, fontFamily: typography.mono, fontSize: 13 }}>Done</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={() => setConfirmDelete(editing.id)} style={{ padding: 6 }}>
            <Text style={{ color: colors.danger, fontFamily: typography.mono, fontSize: 13 }}>Delete</Text>
          </TouchableOpacity>
          <CallPill style={{ marginLeft: 'auto' }} />
        </View>
        <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1 }}>
          <TextInput
            value={draftTitle}
            onChangeText={setDraftTitle}
            placeholder="Title…"
            placeholderTextColor={colors.fgFaded}
            style={[styles.editorTitle, { color: colors.fg, fontFamily: typography.bold }]}
          />

          <View style={[styles.toolbar, { borderColor: colors.line, backgroundColor: colors.bg2 }]}>
            {TOOLS.map((t, i) => {
              if (t.sep) return <View key={`s${i}`} style={[styles.toolSep, { backgroundColor: colors.line }]} />;
              const active = t.flag ? rt.isActive(model, sel, t.flag, typing) : false;
              return (
                <TouchableOpacity
                  key={t.cmd}
                  onPress={() => format(t)}
                  style={[styles.toolBtn, active && { backgroundColor: colors.accentSubtle || 'rgba(46,204,77,0.15)', borderRadius: 6 }]}
                  activeOpacity={0.6}
                >
                  <Text style={{ color: active ? colors.accent : colors.fg, fontSize: 14, fontFamily: t.weight === 'bold' ? typography.bold : typography.mono, fontStyle: t.italic ? 'italic' : 'normal', textDecorationLine: t.underline ? 'underline' : 'none' }}>{t.label}</Text>
                </TouchableOpacity>
              );
            })}
          </View>

          <TextInput
            onChangeText={onChangeBody}
            onSelectionChange={onSelectionChange}
            selection={pendingSel || undefined}
            placeholder="Write…"
            placeholderTextColor={colors.fgFaded}
            multiline
            scrollEnabled
            textAlignVertical="top"
            style={[styles.editorBody, { color: colors.fg, fontFamily: typography.mono }]}
          >
            <RichRuns model={model} colors={colors} typography={typography} />
          </TextInput>
        </KeyboardAvoidingView>
        {deleteDialog}
      </SafeAreaView>
    );
  }

  // ---- List view ----
  const renderItem = ({ item }) => {
    const preview = rt.plainPreview(item.body).slice(0, 80) || 'No content';
    return (
      <TouchableOpacity activeOpacity={0.8} onPress={() => openNote(item)} onLongPress={() => setConfirmDelete(item.id)}
        style={[styles.note, { backgroundColor: colors.bg2, borderColor: colors.line }]}>
        <Text numberOfLines={1} style={{ color: colors.fg, fontFamily: typography.bold, fontSize: 14 }}>{item.title || 'Untitled'}</Text>
        <Text numberOfLines={2} style={{ color: colors.fgDim, fontFamily: typography.mono, fontSize: 12, marginTop: 4, lineHeight: 17 }}>{preview}</Text>
        <Text style={{ color: colors.fgFaded, fontFamily: typography.mono, fontSize: 10, marginTop: 6 }}>{relTime(item.ts)}</Text>
      </TouchableOpacity>
    );
  };

  return (
    <SafeAreaView edges={['top']} style={{ flex: 1, backgroundColor: colors.bg }}>
      <View style={[styles.header, { borderColor: colors.line }]}>
        <TouchableOpacity onPress={() => navigation.goBack()} style={styles.back}>
          <BackIcon size={22} color={colors.fg} />
        </TouchableOpacity>
        <View>
          <Text style={[styles.title, { color: colors.fg, fontFamily: typography.bold }]}>Encrypted notes</Text>
          <Text style={{ color: colors.fgFaded, fontFamily: typography.mono, fontSize: 10 }}>AES-GCM · local only</Text>
        </View>
        <TouchableOpacity onPress={newNote} style={{ marginLeft: 'auto', padding: 6 }}>
          <Text style={{ color: colors.accent, fontSize: 24, fontFamily: typography.mono, lineHeight: 26 }}>＋</Text>
        </TouchableOpacity>
        <CallPill style={{ marginLeft: 'auto' }} />
      </View>

      <View style={styles.searchWrap}>
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder="search notes…"
          placeholderTextColor={colors.fgFaded}
          autoCapitalize="none"
          style={[styles.search, { color: colors.fg, borderColor: colors.line, backgroundColor: colors.bg2, fontFamily: typography.mono }]}
        />
      </View>

      <ThemedFlatList
        data={filtered}
        keyExtractor={(n) => n.id}
        renderItem={renderItem}
        contentContainerStyle={{ padding: spacing.base, paddingTop: 4 }}
        ListEmptyComponent={
          <View style={styles.empty}>
            <Text style={{ color: colors.fgFaded, fontFamily: typography.mono, fontSize: 14, letterSpacing: 2, opacity: 0.4 }}>[    ]</Text>
            <Text style={{ color: colors.fgDim, fontFamily: typography.mono, fontSize: 14, marginTop: 12 }}>
              {query ? `No matches for "${query}"` : 'No notes yet'}
            </Text>
            {!query ? <Text style={{ color: colors.fgFaded, fontFamily: typography.mono, fontSize: 12, marginTop: 4, textAlign: 'center' }}>Tap + to create your first encrypted note</Text> : null}
          </View>
        }
      />
      {deleteDialog}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingVertical: 10, borderBottomWidth: 1 },
  back: { padding: 6, marginRight: 6 },
  title: { fontSize: 18 },
  searchWrap: { paddingHorizontal: 14, paddingTop: 12, paddingBottom: 4 },
  search: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 9, fontSize: 13 },
  note: { borderWidth: 1, borderRadius: 12, padding: 14, marginBottom: 10 },
  empty: { alignItems: 'center', justifyContent: 'center', paddingTop: 80 },
  editorTitle: { fontSize: 20, paddingHorizontal: 16, paddingTop: 16, paddingBottom: 8 },
  editorBody: { flex: 1, fontSize: 14, lineHeight: 21, paddingHorizontal: 16, paddingBottom: 16, paddingTop: 10 },
  toolbar: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 8, paddingVertical: 6, borderTopWidth: 1, borderBottomWidth: 1 },
  toolBtn: { minWidth: 34, height: 32, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 6 },
  toolSep: { width: 1, height: 18, marginHorizontal: 4, opacity: 0.6 },
  checkRow: { flexDirection: 'row', alignItems: 'flex-start', paddingVertical: 3 },
  liRow: { flexDirection: 'row', alignItems: 'flex-start', paddingVertical: 1 },
});
