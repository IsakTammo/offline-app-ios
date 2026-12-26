/**
 * GroupCreateScreen — pick contacts + name, create a group conversation.
 *
 * Creates state.groups[groupId] = { name, members:[...ids, myId], creator,
 * isGroup:true, messages:[] } via actions.updateGroup, then opens it as a
 * group Chat. Group shape matches ChatScreen usage (members/creator/isGroup).
 *
 * RECONSTRUCTED screen (not in recovered transcript). Functional/buildable.
 */

import React, { useState } from 'react';
import { View, Text, TextInput, FlatList, TouchableOpacity, StyleSheet } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useApp } from '../state/store';
import { useTheme } from '../theme';
import { ThemedFlatList } from '../components/ThemedScroll';
import { useToast } from '../components/Toast';
import Avatar from '../components/Avatar';
import { generateSessionId } from '../services/crypto';
import { shortId } from '../utils/helpers';
import ws from '../services/websocket';
import { sendGroupInvite } from '../services/messages';
import { BackIcon } from '../components/Icons';
import { CallPill } from '../components/ActiveCallBanner';
import { MAX_GROUP_MEMBERS } from '../utils/constants';

export default function GroupCreateScreen({ navigation }) {
  const { state, actions } = useApp();
  const { colors, typography, spacing } = useTheme();
  const toast = useToast();

  const [name, setName] = useState('');
  const [selected, setSelected] = useState({});

  // Only 1:1 contacts are selectable as group members.
  const candidates = Object.entries(state.contacts || {})
    .filter(([, c]) => !c.isGroup)
    .map(([id, c]) => ({ id, name: c.name || c.alias || shortId(id) }));

  function toggle(id) {
    // Up to 50 members including you.
    if (!selected[id] && Object.values(selected).filter(Boolean).length >= MAX_GROUP_MEMBERS - 1) {
      toast.show(`A group can have up to ${MAX_GROUP_MEMBERS} members`);
      return;
    }
    setSelected((s) => ({ ...s, [id]: !s[id] }));
  }

  function create() {
    const members = Object.keys(selected).filter((id) => selected[id]);
    if (members.length === 0) { toast.show('Pick at least one contact'); return; }
    const groupName = name.trim() || `Group (${members.length + 1})`;
    const groupId = 'g_' + generateSessionId();
    const group = {
      id: groupId,
      name: groupName,
      members: [...members, state.myId].filter(Boolean),
      creator: state.myId,
      isGroup: true,
      messages: [],
    };
    actions.updateGroup(groupId, group);
    // Without this invite the group only ever existed on this phone.
    sendGroupInvite(ws, state.myKeys, state.contacts || {}, group).catch(() => {});
    navigation.replace('Chat', { contactId: groupId, isGroup: true });
  }

  const renderItem = ({ item }) => {
    const on = !!selected[item.id];
    return (
      <TouchableOpacity style={styles.row} activeOpacity={0.7} onPress={() => toggle(item.id)}>
        <Avatar name={item.name} id={item.id} size={40} />
        <Text style={[styles.rowName, { color: colors.fg, fontFamily: typography.mono }]}>{item.name}</Text>
        <View style={[styles.check, { borderColor: on ? colors.accent : colors.line, backgroundColor: on ? colors.accent : 'transparent' }]}>
          {on ? <Text style={{ color: colors.bg, fontWeight: '800' }}>✓</Text> : null}
        </View>
      </TouchableOpacity>
    );
  };

  return (
    <SafeAreaView edges={['top']} style={{ flex: 1, backgroundColor: colors.bg }}>
      <View style={[styles.header, { borderColor: colors.line }]}>
        <TouchableOpacity onPress={() => navigation.goBack()} style={styles.back}>
          <BackIcon size={22} color={colors.fg} />
        </TouchableOpacity>
        <Text style={[styles.title, { color: colors.fg, fontFamily: typography.bold }]}>New group</Text>
        <TouchableOpacity onPress={create} style={{ marginLeft: 'auto', padding: 6 }}>
          <Text style={{ color: colors.accent, fontFamily: typography.bold, fontSize: 15 }}>Create</Text>
        </TouchableOpacity>
        <CallPill style={{ marginLeft: 'auto' }} />
      </View>

      <Text style={[styles.intro, { color: colors.fgDim, fontFamily: typography.mono }]}>
        Create an end-to-end encrypted group chat. You'll generate a shared key locally.
      </Text>

      <TextInput
        value={name}
        onChangeText={setName}
        placeholder="Group name…"
        placeholderTextColor={colors.fgFaded}
        maxLength={40}
        style={[styles.input, { color: colors.fg, borderColor: colors.line, fontFamily: typography.mono }]}
      />

      <ThemedFlatList
        data={candidates}
        keyExtractor={(c) => c.id}
        renderItem={renderItem}
        ListEmptyComponent={
          <View style={{ padding: 40 }}>
            <Text style={{ color: colors.fgDim, fontFamily: typography.mono, textAlign: 'center' }}>
              No contacts yet. Add someone first.
            </Text>
          </View>
        }
        ItemSeparatorComponent={() => <View style={[styles.sep, { backgroundColor: colors.line }]} />}
        ListFooterComponent={
          candidates.length > 0 ? (
            <View style={{ padding: 14 }}>
              <TouchableOpacity onPress={create} style={[styles.createBtn, { backgroundColor: colors.accent }]}>
                <Text style={{ color: colors.bg, fontFamily: typography.bold, fontSize: 15 }}>→ Create group</Text>
              </TouchableOpacity>
              <Text style={[styles.meta, { color: colors.fgFaded, fontFamily: typography.mono }]}>
                Members are picked from your contacts. Every message is encrypted separately for each member.
              </Text>
            </View>
          ) : null
        }
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingVertical: 12, borderBottomWidth: 1 },
  back: { padding: 6, marginRight: 6 },
  title: { fontSize: 18 },
  intro: { fontSize: 12, lineHeight: 18, marginHorizontal: 14, marginTop: 12 },
  input: { borderWidth: 1, borderRadius: 12, padding: 13, margin: 14, fontSize: 14 },
  createBtn: { borderRadius: 10, paddingVertical: 14, alignItems: 'center' },
  meta: { fontSize: 11, lineHeight: 16, marginTop: 10, textAlign: 'center' },
  row: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 11 },
  rowName: { flex: 1, marginLeft: 12, fontSize: 14 },
  check: { width: 26, height: 26, borderRadius: 13, borderWidth: 1.5, alignItems: 'center', justifyContent: 'center' },
  sep: { height: 1, marginLeft: 68, opacity: 0.5 },
});
