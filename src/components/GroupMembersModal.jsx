/**
 * GroupMembersModal — the group's member list.
 *
 * Everyone sees who is in the group (and who owns it). The owner can also
 * add contacts, remove members and hand ownership to another member. Each
 * change is sent to the members as a "gupd" (see messages.sendGroupUpdate);
 * a removal re-keys the group so the removed member can't read new messages.
 */
import React, { useMemo, useState } from 'react';
import { View, Text, Pressable, ScrollView, StyleSheet } from 'react-native';
import { useApp } from '../state/store';
import { useTheme } from '../theme';
import { useToast } from './Toast';
import Avatar from './Avatar';
import { Modal } from './AppLock';
import { ConfirmModal } from './Dialog';
import ws from '../services/websocket';
import { sendGroupInvite, sendGroupUpdate } from '../services/messages';
import { shortId } from '../utils/helpers';
import { MAX_GROUP_MEMBERS } from '../utils/constants';

const ids = (members) => (members || []).map((m) => (typeof m === 'string' ? m : m && m.id)).filter(Boolean);

export default function GroupMembersModal({ visible, groupId, onClose }) {
  const { state, actions } = useApp();
  const { colors, typography } = useTheme();
  const toast = useToast();
  const [confirm, setConfirm] = useState(null);

  const group = (state.groups || {})[groupId] || {};
  const myId = state.myId;
  const isOwner = group.creator === myId;
  const members = ids(group.members);
  const nameOf = (id) => {
    if (id === myId) return 'You';
    const c = (state.contacts || {})[id];
    return (c && (c.name || c.alias)) || shortId(id);
  };
  const addable = useMemo(() => Object.keys(state.contacts || {})
    .filter((id) => !id.startsWith('g_') && !members.includes(id) && !state.contacts[id]?.blocked),
  [state.contacts, members]);

  if (!visible) return null;

  const sysLine = (text) => actions.addGroupMessage(groupId, {
    id: 'sys-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    type: 'system', text, ts: Math.floor(Date.now() / 1000),
  }, false);

  const apply = (next, change, recipients) => {
    actions.updateGroup(groupId, next);
    const full = { ...group, ...next, id: groupId };
    sendGroupUpdate(ws, state.myKeys, state.contacts || {}, full, recipients, change).catch(() => {});
    return full;
  };

  const addMember = (id) => {
    if (members.length >= MAX_GROUP_MEMBERS) { toast.show(`A group can have up to ${MAX_GROUP_MEMBERS} members`); return; }
    const nextMembers = [...members, id];
    const full = apply({ members: nextMembers }, { kind: 'add', target: id },
      nextMembers.filter((m) => m !== myId && m !== id));
    // The new member gets the full invite.
    sendGroupInvite(ws, state.myKeys, state.contacts || {}, full, [id]).catch(() => {});
    sysLine('You added ' + nameOf(id));
    toast.show(nameOf(id) + ' added');
  };

  const removeMember = (id) => {
    const nextMembers = members.filter((m) => m !== id);
    // The keys are changed at once, so the removed one can read nothing more.
    apply({ members: nextMembers,
      inviteAcked: (group.inviteAcked || []).filter((m) => m !== id) },
    { kind: 'remove', target: id }, members.filter((m) => m !== myId));
    sysLine('You removed ' + nameOf(id));
    toast.show(nameOf(id) + ' removed');
  };

  const makeOwner = (id) => {
    apply({ creator: id }, { kind: 'owner', target: id }, members.filter((m) => m !== myId));
    sysLine('You made ' + nameOf(id) + ' the owner');
    toast.show(nameOf(id) + ' is now the owner');
  };

  const btn = (label, onPress, danger) => (
    <Pressable onPress={onPress} style={[st.btn, { borderColor: danger ? colors.danger : colors.lineStrong }]}>
      <Text style={{ color: danger ? colors.danger : colors.accent, fontFamily: typography.bold, fontSize: 12 }}>{label}</Text>
    </Pressable>
  );

  return (
    <Modal transparent animationType="fade" visible onRequestClose={onClose}>
      <Pressable style={st.fill} onPress={onClose}>
        <Pressable style={[st.card, { backgroundColor: colors.bg2, borderColor: colors.lineStrong }]} onPress={() => {}}>
          <Text style={[st.title, { color: colors.fg, fontFamily: typography.bold }]}>
            {isOwner ? 'Edit group members' : 'Group members'}
          </Text>
          <ScrollView style={{ maxHeight: 460 }}>
            <Text style={[st.section, { color: colors.fgDim, fontFamily: typography.mono }]}>MEMBERS · {members.length}</Text>
            {members.map((id) => (
              <View key={id} style={[st.row, { borderColor: colors.line }]}>
                <Avatar name={nameOf(id)} id={id} size={34} />
                <View style={{ flex: 1, marginLeft: 10 }}>
                  <Text style={{ color: colors.fg, fontFamily: typography.bold, fontSize: 14 }} numberOfLines={1}>{nameOf(id)}</Text>
                  <Text style={{ color: colors.fgDim, fontFamily: typography.mono, fontSize: 11 }}>
                    {id === group.creator ? 'Owner' : shortId(id)}
                  </Text>
                </View>
                {isOwner && id !== myId ? (
                  <View style={{ flexDirection: 'row' }}>
                    {btn('Make owner', () => setConfirm({
                      title: 'Make owner',
                      message: nameOf(id) + ' becomes the owner. You stay in the group but can no longer edit members.',
                      confirmLabel: 'Make owner',
                      onConfirm: () => makeOwner(id),
                    }))}
                    {btn('Remove', () => setConfirm({
                      title: 'Remove member',
                      message: 'Remove ' + nameOf(id) + ' from the group?',
                      confirmLabel: 'Remove',
                      onConfirm: () => removeMember(id),
                    }), true)}
                  </View>
                ) : null}
              </View>
            ))}
            {isOwner ? (
              <>
                <Text style={[st.section, { color: colors.fgDim, fontFamily: typography.mono }]}>ADD CONTACTS</Text>
                {addable.length === 0 ? (
                  <Text style={{ color: colors.fgDim, fontFamily: typography.mono, fontSize: 12, paddingVertical: 8 }}>
                    All your contacts are in this group
                  </Text>
                ) : addable.map((id) => (
                  <View key={id} style={[st.row, { borderColor: colors.line }]}>
                    <Avatar name={nameOf(id)} id={id} size={34} />
                    <Text style={{ flex: 1, marginLeft: 10, color: colors.fg, fontFamily: typography.bold, fontSize: 14 }} numberOfLines={1}>{nameOf(id)}</Text>
                    {btn('Add', () => addMember(id))}
                  </View>
                ))}
              </>
            ) : null}
          </ScrollView>
          <Pressable style={[st.close, { borderColor: colors.lineStrong }]} onPress={onClose}>
            <Text style={{ color: colors.accent, fontFamily: typography.bold, fontSize: 15 }}>Done</Text>
          </Pressable>
        </Pressable>
      </Pressable>
      <ConfirmModal
        visible={!!confirm}
        title={confirm?.title}
        message={confirm?.message}
        confirmLabel={confirm?.confirmLabel}
        destructive
        onConfirm={() => { const c = confirm; setConfirm(null); c?.onConfirm?.(); }}
        onClose={() => setConfirm(null)}
      />
    </Modal>
  );
}

const st = StyleSheet.create({
  fill: { flex: 1, backgroundColor: 'rgba(0,0,0,0.55)', justifyContent: 'flex-end', padding: 12, paddingBottom: 28 },
  card: { borderRadius: 18, borderWidth: 1, padding: 16 },
  title: { fontSize: 16, textAlign: 'center', marginBottom: 6 },
  section: { fontSize: 11, letterSpacing: 1, marginTop: 14, marginBottom: 4 },
  row: { flexDirection: 'row', alignItems: 'center', paddingVertical: 9, borderBottomWidth: StyleSheet.hairlineWidth },
  btn: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 9, paddingVertical: 6, marginLeft: 6 },
  close: { marginTop: 14, borderWidth: 1, borderRadius: 14, paddingVertical: 13, alignItems: 'center' },
});
