/**
 * ChatListScreen — home screen, rebuilt to match the web app (web/app.html).
 *
 * Layout mirrors the web PWA:
 *   • Brand header: logo + "Offline" + a gently blinking green "live" dot on the
 *     left; a connection-status chip and a settings (gear) button on the right.
 *   • A scrolling body (chats tab): "new conversation" (paste an id + scan-QR +
 *     add), "create group chat", a search field, then YOUR ID directly under the
 *     search bar (tap to copy; Copy / QR / Share actions), then the contact list.
 *   • A floating bottom nav bar: calls · chats · notes (icons), like the web app.
 *
 * Calls tab shows the call log. Notes opens the Notes screen. Rows swipe to
 * delete (calls also swipe to call). The old top text-tabs are gone.
 */

import React, { useMemo, useState, useCallback, useRef } from 'react';
import { View, Text, Image, FlatList, TouchableOpacity, TextInput, StyleSheet, Animated, Easing, Share, ActivityIndicator } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Swipeable, RectButton } from 'react-native-gesture-handler';
import Clipboard from '@react-native-clipboard/clipboard';
import { useApp } from '../state/store';
import callSession from '../services/callSession';
import { useTheme } from '../theme';
import { ThemedFlatList } from '../components/ThemedScroll';
import { useToast } from '../components/Toast';
import Avatar from '../components/Avatar';
import { CallPill } from '../components/ActiveCallBanner';
import { ConfirmModal, Sheet } from '../components/Dialog';
import ReportSheet, { canReport } from '../components/ReportSheet';
import ws from '../services/websocket';
import { sendDeleteChatForBoth, saveContacts } from '../services/messages';
import { shortId } from '../utils/helpers';
import { formatTime, timeLocked, LOCKED_LABEL } from '../utils/format';
import { inviteLink, codeFromText, splitCode } from '../services/links';
import { lookUpPerson } from '../services/people';
import { isOnline } from '../services/presence';
import { SettingsIcon, PhoneIcon, ChatIcon, NotesIcon, QrIcon, QrScanIcon, CopyIcon, ShareIcon, VideoIcon, MicIcon, ImageIcon, PhoneOffIcon, LockIcon, PinIcon, BellOffIcon, UnreadIcon, TrashIcon, CheckIcon, ShieldIcon, BlockIcon, ReportIcon } from '../components/Icons';

const logoSrc = require('../assets/logo.png');

function lastOf(messages) {
  if (!messages || messages.length === 0) return null;
  return messages[messages.length - 1];
}

function preview(msg, myId) {
  if (!msg) return 'No messages yet';
  if (timeLocked(msg, myId)) return LOCKED_LABEL;
  if (msg.type === 'voice') return 'Voice message';
  if (msg.type === 'video') return 'Video';
  if (msg.type === 'image' || msg.image) return 'Photo';
  if (msg.type === 'missed-call') return msg.video ? 'Missed video call' : 'Missed call';
  if (msg.type === 'call') return msg.video ? 'Video call' : 'Call';
  return msg.text || '…';
}

// A small monochrome icon shown before the preview text (no emoji).
function PreviewIcon({ msg, myId, color }) {
  if (!msg) return null;
  if (timeLocked(msg, myId)) return <LockIcon size={12} color={color} />;
  if (msg.type === 'voice') return <MicIcon size={12} color={color} />;
  if (msg.type === 'video') return <VideoIcon size={12} color={color} />;
  if (msg.type === 'image' || msg.image) return <ImageIcon size={12} color={color} />;
  if (msg.type === 'missed-call') return <PhoneOffIcon size={12} color={color} />;
  if (msg.type === 'call') return msg.video ? <VideoIcon size={12} color={color} /> : <PhoneIcon size={12} color={color} />;
  return null;
}

// Gently blinking "live" dot, matching the web app's blink-slow animation.
function LiveDot({ color }) {
  const opacity = React.useRef(new Animated.Value(1)).current;
  React.useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, { toValue: 0.25, duration: 1000, easing: Easing.inOut(Easing.ease), useNativeDriver: true }),
        Animated.timing(opacity, { toValue: 1, duration: 1000, easing: Easing.inOut(Easing.ease), useNativeDriver: true }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [opacity]);
  return <Animated.View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: color, opacity }} />;
}

export default function ChatListScreen({ navigation }) {
  const { state, actions } = useApp();
  const { colors, typography, spacing } = useTheme();
  const toast = useToast();
  const [tab, setTab] = useState('chats');
  const [search, setSearch] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const swipeRefs = useRef({});
  // Swipe guard: a row being dragged/open must never open the chat on release.
  const swipingRef = useRef(false);
  const openRowRef = useRef(null);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [rowMenu, setRowMenu] = useState(null); // chat row held down
  const [blockTarget, setBlockTarget] = useState(null);
  const [reportTarget, setReportTarget] = useState(null);

  const myId = state.myId || '';
  const shareUrl = inviteLink(myId, state.myKeys?.pubB64);
  const connected = !!state.wsConnected;

  // ---- ID actions ----
  const copyId = useCallback(() => { if (myId) { Clipboard.setString(myId); toast.show('ID copied'); } }, [myId, toast]);
  const shareLink = useCallback(async () => { if (shareUrl) { try { await Share.share({ url: shareUrl }); } catch (e) {} } }, [shareUrl]);

  // ---- Add a contact by pasted id/link (same flow as QRScreen) ----
  const addByCode = useCallback(async () => {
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
      setCode('');
      navigation.navigate('Chat', { contactId: id });
    } catch (e) {
      toast.show('Lookup failed');
    } finally {
      setBusy(false);
    }
  }, [code, myId, state.contacts, actions, navigation, toast]);

  function confirmDeleteRow(item) {
    swipeRefs.current[item.id]?.close?.();
    setDeleteTarget(item);
  }
  function doDelete(item = deleteTarget) {
    setDeleteTarget(null);
    if (!item) return;
    item.isGroup ? actions.removeGroup(item.id) : actions.removeContact(item.id);
  }
  async function doDeleteForBoth(item) {
    setDeleteTarget(null);
    if (!item || item.isGroup) return;
    try {
      const contacts = { ...state.contacts };
      await sendDeleteChatForBoth(ws, state.myKeys, state.myId, item.id, contacts, () => saveContacts(contacts));
      toast.show('Chat deleted for both');
    } catch (e) {
      toast.show('Could not reach them — deleted on this phone', 'error');
    }
    doDelete(item);
  }
  // Hold a chat row: the common actions for that chat in one sheet.
  function rowMenuOptions(item) {
    if (!item) return [];
    const c = item.data;
    const pinned = (state.pinnedChats || []).includes(item.id);
    const unread = c.unread || 0;
    const call = (video) => callSession.placeCall(navigation, item.id, { isGroup: item.isGroup, video });
    const opts = [
      { label: pinned ? 'Unpin' : 'Pin to top', Icon: PinIcon, onPress: () => togglePin(item) },
      { label: unread > 0 ? 'Mark as read' : 'Mark as unread', Icon: UnreadIcon, onPress: () => toggleUnread(item) },
      { label: c.muted ? 'Unmute' : 'Mute', Icon: BellOffIcon, onPress: () => toggleMute(item) },
    ];
    if (!c.blocked) {
      opts.push({ label: 'Voice call', Icon: PhoneIcon, onPress: () => call(false) });
      opts.push({ label: 'Video call', Icon: VideoIcon, onPress: () => call(true) });
    }
    if (!item.isGroup) {
      opts.push({ label: 'Copy ID', Icon: CopyIcon, onPress: () => { Clipboard.setString(item.id); toast.show('ID copied'); } });
      opts.push({ label: c.verified ? 'Verified ✓' : 'Verify safety number', Icon: ShieldIcon, onPress: () => navigation.navigate('VerifyContact', { contactId: item.id }) });
      opts.push(c.blocked
        ? { label: 'Unblock contact', Icon: BlockIcon, onPress: () => { actions.updateContact(item.id, { blocked: false }); toast.show('Contact unblocked'); } }
        : { label: 'Block contact', Icon: BlockIcon, destructive: true, onPress: () => setBlockTarget(item) });
    }
    if (canReport(c, item.isGroup, myId)) opts.push({ label: 'Report', Icon: ReportIcon, destructive: true, onPress: () => setReportTarget(item) });
    opts.push({ label: item.isGroup ? 'Leave group' : 'Delete contact', Icon: TrashIcon, destructive: true, onPress: () => confirmDeleteRow(item) });
    return opts;
  }
  function holdRow(item) {
    if (swipingRef.current) return;
    swipeRefs.current[item.id]?.close?.();
    setRowMenu(item);
  }

  function deleteCall(item) { actions.deleteMessage(item.id, item.msg.id); }

  const RightAction = ({ label, color, onPress }) => (
    <TouchableOpacity onPress={onPress} style={[styles.swipeBtn, { backgroundColor: color }]}>
      <Text style={{ color: '#fff', fontFamily: typography.bold, fontSize: 13 }}>{label}</Text>
    </TouchableOpacity>
  );

  // Icon + label swipe button (chat rows).
  const SwipeAction = ({ label, color, Icon, onPress }) => (
    <TouchableOpacity onPress={onPress} style={[styles.swipeBtn, { backgroundColor: color }]}>
      <Icon size={20} color="#fff" />
      <Text style={{ color: '#fff', fontFamily: typography.bold, fontSize: 11, marginTop: 3 }}>{label}</Text>
    </TouchableOpacity>
  );

  function togglePin(item) {
    const pins = new Set(state.pinnedChats || []);
    if (pins.has(item.id)) pins.delete(item.id); else pins.add(item.id);
    actions.setPinnedChats([...pins]);
    swipeRefs.current[item.id]?.close?.();
  }
  function toggleMute(item) {
    const patch = { muted: !item.data.muted };
    item.isGroup ? actions.updateGroup(item.id, patch) : actions.updateContact(item.id, patch);
    toast.show((item.data.muted ? 'Unmuted' : 'Muted') + ' ' + (item.data.name || shortId(item.id)));
    swipeRefs.current[item.id]?.close?.();
  }
  function toggleUnread(item) {
    const cur = item.data.unread || 0;
    const patch = { unread: cur > 0 ? 0 : 1 };
    item.isGroup ? actions.updateGroup(item.id, patch) : actions.updateContact(item.id, patch);
    swipeRefs.current[item.id]?.close?.();
  }

  const items = useMemo(() => {
    const list = [];
    for (const [id, c] of Object.entries(state.contacts || {})) {
      if (id.startsWith('g_')) continue;
      list.push({ id, isGroup: false, data: c });
    }
    for (const [id, g] of Object.entries(state.groups || {})) {
      if (!state.contacts || !state.contacts[id]) list.push({ id, isGroup: true, data: g });
    }
    return list;
  }, [state.contacts, state.groups]);

  // Chats tab shows all contacts + groups (like the web renderContacts), pinned
  // first then by recency.
  const rows = useMemo(() => {
    const pinned = new Set(state.pinnedChats || []);
    const q = search.trim().toLowerCase();
    let filtered = items;
    if (q) {
      filtered = filtered.filter((it) => {
        const name = (it.data.name || it.data.alias || it.id).toLowerCase();
        return name.includes(q) || it.id.toLowerCase().includes(q);
      });
    }
    return [...filtered].sort((a, b) => {
      const ap = pinned.has(a.id) ? 1 : 0;
      const bp = pinned.has(b.id) ? 1 : 0;
      if (ap !== bp) return bp - ap;
      return (lastOf(b.data.messages)?.ts || 0) - (lastOf(a.data.messages)?.ts || 0);
    });
  }, [items, search, state.pinnedChats]);

  const callRows = useMemo(() => {
    if (tab !== 'calls') return [];
    const calls = [];
    for (const [id, c] of Object.entries(state.contacts || {})) {
      for (const m of c.messages || []) {
        if (m.type === 'call' || m.type === 'missed-call') {
          calls.push({ id, name: c.name || c.alias || shortId(id), msg: m });
        }
      }
    }
    calls.sort((a, b) => (b.msg.ts || 0) - (a.msg.ts || 0));
    return calls;
  }, [tab, state.contacts]);

  function openChat(row) {
    // Ignore the tap that ends a swipe, and use a tap on an open row to close it.
    if (swipingRef.current) return;
    if (openRowRef.current) {
      const r = swipeRefs.current[openRowRef.current];
      openRowRef.current = null;
      r?.close?.();
      return;
    }
    navigation.navigate('Chat', { contactId: row.id, isGroup: row.isGroup });
  }
  const swipeHandlers = (id) => ({
    onSwipeableOpenStartDrag: () => { swipingRef.current = true; },
    onSwipeableCloseStartDrag: () => { swipingRef.current = true; },
    onSwipeableWillOpen: () => {
      if (openRowRef.current && openRowRef.current !== id) swipeRefs.current[openRowRef.current]?.close?.();
      openRowRef.current = id;
    },
    onSwipeableOpen: () => { openRowRef.current = id; setTimeout(() => { swipingRef.current = false; }, 250); },
    onSwipeableClose: () => { if (openRowRef.current === id) openRowRef.current = null; setTimeout(() => { swipingRef.current = false; }, 250); },
  });

  const renderRow = ({ item }) => {
    const c = item.data;
    const name = c.name || c.alias || shortId(item.id);
    const last = lastOf(c.messages);
    const unread = c.unread || 0;
    const pinned = (state.pinnedChats || []).includes(item.id);
    return (
      <Swipeable
        ref={(r) => { swipeRefs.current[item.id] = r; }}
        friction={1.6}
        leftThreshold={50}
        rightThreshold={50}
        overshootLeft={false}
        overshootRight={false}
        {...swipeHandlers(item.id)}
        renderLeftActions={() => (
          <View style={{ flexDirection: 'row' }}>
            <SwipeAction label={pinned ? 'Unpin' : 'Pin'} color={colors.accent} Icon={PinIcon} onPress={() => togglePin(item)} />
            <SwipeAction label={unread > 0 ? 'Read' : 'Unread'} color="#3a6ea5" Icon={UnreadIcon} onPress={() => toggleUnread(item)} />
          </View>
        )}
        renderRightActions={() => (
          <View style={{ flexDirection: 'row' }}>
            <SwipeAction label={c.muted ? 'Unmute' : 'Mute'} color="#6b6f6b" Icon={BellOffIcon} onPress={() => toggleMute(item)} />
            <SwipeAction label="Delete" color={colors.danger} Icon={TrashIcon} onPress={() => confirmDeleteRow(item)} />
          </View>
        )}>
        <RectButton style={[styles.row, { backgroundColor: colors.bg }]} underlayColor={colors.accent} activeOpacity={0.06} onPress={() => openChat(item)} onLongPress={() => holdRow(item)} delayLongPress={380}>
          <View>
            <Avatar name={name} id={item.id} size={46} isGroup={item.isGroup} />
            {!item.isGroup && isOnline(c) ? <View style={[styles.dot, { backgroundColor: colors.accent, borderColor: colors.bg }]} /> : null}
          </View>
          <View style={styles.rowBody}>
            <View style={styles.rowTop}>
              <View style={{ flexDirection: 'row', alignItems: 'center', flex: 1, marginRight: 8 }}>
                <Text numberOfLines={1} style={[styles.name, { color: colors.fg, fontFamily: typography.bold }]}>{name}</Text>
                {c.verified ? <View style={{ marginLeft: 5 }}><CheckIcon size={13} color={colors.accent} /></View> : null}
                {c.muted ? <View style={{ marginLeft: 5 }}><BellOffIcon size={12} color={colors.fgFaded} /></View> : null}
                {pinned ? <View style={{ marginLeft: 5 }}><PinIcon size={12} color={colors.fgFaded} /></View> : null}
              </View>
              {last ? <Text style={[styles.time, { color: colors.fgFaded, fontFamily: typography.mono }]}>{formatTime(last.ts)}</Text> : null}
            </View>
            <View style={styles.rowTop}>
              <View style={{ flexDirection: 'row', alignItems: 'center', flex: 1, marginRight: 8 }}>
                {!c.typing ? (() => { const ic = PreviewIcon({ msg: last, myId: state.myId, color: colors.fgDim }); return ic ? <View style={{ marginRight: 5 }}>{ic}</View> : null; })() : null}
                <Text numberOfLines={1} style={[styles.preview, { color: c.typing ? colors.accent : colors.fgDim, fontFamily: typography.mono, flex: 1 }]}>
                  {c.typing ? 'typing…' : preview(last, state.myId)}
                </Text>
              </View>
              {unread > 0 ? (
                <View style={[styles.badge, { backgroundColor: colors.accent }]}>
                  <Text style={{ color: colors.bg, fontSize: 11, fontFamily: typography.bold }}>{unread}</Text>
                </View>
              ) : null}
            </View>
          </View>
        </RectButton>
      </Swipeable>
    );
  };

  const renderCall = ({ item }) => {
    const m = item.msg;
    const kind = m.video ? 'video call' : 'call';
    const missed = m.type === 'missed-call';
    const out = m.dir === 'out';
    const answered = !!m.answered;
    let arrow, sub, nameColor;
    if (missed) { arrow = '↙'; nameColor = colors.danger; sub = 'Missed ' + kind; }
    else if (out) {
      arrow = '↗';
      if (answered) { nameColor = colors.fg; sub = 'Outgoing ' + kind; }
      else { nameColor = colors.fgDim; sub = 'No answer'; }
    } else { arrow = '↙'; nameColor = colors.fg; sub = 'Incoming ' + kind; }
    const startThisCall = () => {
      const type = m.video ? 'video' : 'audio';
      callSession.placeCall(navigation, item.id, { isGroup: !!state.groups[item.id], video: type === 'video' });
    };
    return (
      <Swipeable overshootRight={false} {...swipeHandlers('call-' + m.id)} ref={(r) => { swipeRefs.current['call-' + m.id] = r; }} renderRightActions={() => (
        <View style={{ flexDirection: 'row' }}>
          <RightAction label="Message" color={colors.accentDim} onPress={() => navigation.navigate('Chat', { contactId: item.id })} />
          <RightAction label="Delete" color={colors.danger} onPress={() => deleteCall(item)} />
        </View>
      )}>
        <RectButton style={[styles.row, { backgroundColor: colors.bg }]} underlayColor={colors.accent} activeOpacity={0.06} onPress={() => { if (!swipingRef.current && !openRowRef.current) startThisCall(); else openChat({ id: '__noop__' }); }}>
          <Avatar name={item.name} id={item.id} size={46} />
          <View style={styles.rowBody}>
            <View style={styles.rowTop}>
              <Text numberOfLines={1} style={[styles.name, { color: nameColor, fontFamily: typography.bold }]}>{item.name}</Text>
              <Text style={[styles.time, { color: colors.fgFaded, fontFamily: typography.mono }]}>{formatTime(m.ts)}</Text>
            </View>
            <Text style={[styles.preview, { color: colors.fgDim, fontFamily: typography.mono }]}>
              <Text style={{ color: missed ? colors.danger : colors.fgDim }}>{arrow} </Text>{sub}
            </Text>
          </View>
        </RectButton>
      </Swipeable>
    );
  };

  // "New conversation" + search + your-id, shown above the chat list.
  const ChatsHeader = (
    <View style={{ paddingHorizontal: 14, paddingTop: 12 }}>
      <Text style={[styles.sectionLabel, { color: colors.fgDim }]}>▸ NEW CONVERSATION</Text>
      <View style={styles.addRow}>
        <TextInput
          value={code}
          onChangeText={setCode}
          placeholder="paste their id…"
          placeholderTextColor={colors.fgFaded}
          autoCapitalize="none"
          autoCorrect={false}
          onSubmitEditing={addByCode}
          style={[styles.addInput, { color: colors.fg, borderColor: colors.line, backgroundColor: colors.bg2, fontFamily: typography.mono }]}
        />
        <TouchableOpacity onPress={() => navigation.navigate('ScanQR')} style={[styles.addIconBtn, { borderColor: colors.lineStrong }]} accessibilityLabel="Scan QR code">
          <QrScanIcon size={20} color={colors.accent} />
        </TouchableOpacity>
        <TouchableOpacity onPress={addByCode} disabled={busy} style={[styles.addBtn, { borderColor: colors.accent, backgroundColor: colors.accentSubtle }]}>
          {busy ? <ActivityIndicator color={colors.accent} /> : <Text style={{ color: colors.accent, fontFamily: typography.bold, fontSize: 13 }}>add</Text>}
        </TouchableOpacity>
      </View>
      <TouchableOpacity onPress={() => navigation.navigate('GroupCreate')} style={[styles.groupBtn, { borderColor: colors.lineStrong }]}>
        <Text style={{ color: colors.accent, fontFamily: typography.mono, fontSize: 13 }}>+ Create group chat</Text>
      </TouchableOpacity>

      <View style={[styles.searchWrap]}>
        <TextInput
          value={search}
          onChangeText={setSearch}
          placeholder="search chats…"
          placeholderTextColor={colors.fgFaded}
          autoCapitalize="none"
          style={[styles.search, { color: colors.fg, borderColor: colors.line, backgroundColor: colors.bg2, fontFamily: typography.mono }]}
        />
      </View>

      {/* Your ID — directly under the search bar; tap to copy. */}
      <Text style={[styles.sectionLabel, { color: colors.fgDim, marginTop: 14 }]}>▸ YOUR ID</Text>
      <TouchableOpacity activeOpacity={0.7} onPress={copyId} style={[styles.myId, { backgroundColor: colors.accentSubtle, borderColor: colors.lineStrong }]}>
        <Text selectable numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.6} style={{ color: colors.accent, fontFamily: typography.mono, fontSize: 13, lineHeight: 18 }}>{myId || 'loading…'}</Text>
      </TouchableOpacity>
      <View style={styles.idActions}>
        <TouchableOpacity onPress={copyId} style={[styles.idActionBtn, { borderColor: colors.lineStrong }]}>
          <CopyIcon size={14} color={colors.fgDim} /><Text style={[styles.idActionTxt, { color: colors.fgDim, fontFamily: typography.mono }]}>Copy</Text>
        </TouchableOpacity>
        <TouchableOpacity onPress={() => navigation.navigate('QR')} style={[styles.idActionBtn, { borderColor: colors.lineStrong }]}>
          <QrIcon size={14} color={colors.fgDim} /><Text style={[styles.idActionTxt, { color: colors.fgDim, fontFamily: typography.mono }]}>QR</Text>
        </TouchableOpacity>
        <TouchableOpacity onPress={shareLink} style={[styles.idActionBtn, { borderColor: colors.lineStrong }]}>
          <ShareIcon size={14} color={colors.fgDim} /><Text style={[styles.idActionTxt, { color: colors.fgDim, fontFamily: typography.mono }]}>Share</Text>
        </TouchableOpacity>
      </View>

      <Text style={[styles.sectionLabel, { color: colors.fgDim, marginTop: 16, marginBottom: 2 }]}>▸ CHATS</Text>
    </View>
  );

  const onChats = tab === 'chats';
  const data = tab === 'calls' ? callRows : rows;
  const emptyText = onChats
    ? (search ? 'No matches' : 'No contacts yet.\nShare your ID or paste someone else\'s above.')
    : 'No calls yet.';

  const navItems = [
    { key: 'calls', label: 'calls', Icon: PhoneIcon, onPress: () => setTab('calls') },
    { key: 'chats', label: 'chats', Icon: ChatIcon, onPress: () => setTab('chats') },
    { key: 'notes', label: 'notes', Icon: NotesIcon, onPress: () => navigation.navigate('Notes') },
  ];

  return (
    <SafeAreaView edges={['top']} style={{ flex: 1, backgroundColor: colors.bg }}>
      {/* Brand header */}
      <View style={[styles.header, { borderColor: colors.line }]}>
        <View style={styles.brandWrap}>
          <Image source={logoSrc} style={styles.logo} resizeMode="contain" />
          <Text style={[styles.brandText, { color: colors.fg, fontFamily: typography.medium || typography.bold }]}>Offline</Text>
          <LiveDot color={colors.accent} />
        </View>
        <CallPill />
        <View style={styles.headerRight}>
          <View style={[styles.statusChip, { borderColor: connected ? colors.accent : colors.lineStrong }]}>
            <Text style={{ color: connected ? colors.accent : colors.fgDim, fontFamily: typography.bold, fontSize: 11, letterSpacing: 1 }}>
              {connected ? 'ONLINE' : 'CONNECTING…'}
            </Text>
          </View>
          <TouchableOpacity onPress={() => navigation.navigate('Settings')} style={styles.gearBtn} accessibilityLabel="Settings">
            <SettingsIcon size={22} color={colors.fgDim} />
          </TouchableOpacity>
        </View>
      </View>

      <ThemedFlatList
        data={data}
        keyExtractor={(r, i) => (tab === 'calls' ? r.id + '-' + r.msg.id + '-' + i : r.id)}
        renderItem={tab === 'calls' ? renderCall : renderRow}
        ListHeaderComponent={onChats ? ChatsHeader : <Text style={[styles.sectionLabel, { color: colors.fgDim, paddingHorizontal: 14, paddingTop: 14 }]}>▸ CALLS</Text>}
        ItemSeparatorComponent={() => <View style={[styles.sep, { backgroundColor: colors.line }]} />}
        ListEmptyComponent={
          <View style={styles.empty}>
            <Text style={{ color: colors.fgDim, fontFamily: typography.mono, textAlign: 'center', lineHeight: 20 }}>{emptyText}</Text>
          </View>
        }
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingBottom: 110 }}
      />

      <Sheet
        visible={!!rowMenu}
        title={rowMenu ? (rowMenu.data.name || rowMenu.data.alias || shortId(rowMenu.id)) : ''}
        options={rowMenuOptions(rowMenu)}
        onClose={() => setRowMenu(null)}
      />
      <ConfirmModal
        visible={!!blockTarget}
        title="Block contact"
        message="Blocked contacts can no longer message you. You can unblock them later."
        confirmLabel="Block"
        destructive
        onConfirm={() => { const it = blockTarget; setBlockTarget(null); if (it) { actions.updateContact(it.id, { blocked: true }); toast.show('Contact blocked'); } }}
        onClose={() => setBlockTarget(null)}
      />
      <ReportSheet target={reportTarget} onClose={() => setReportTarget(null)} />
      <Sheet
        visible={!!deleteTarget && !deleteTarget.isGroup}
        title={deleteTarget ? `Delete chat with ${deleteTarget.data.name || deleteTarget.data.alias || shortId(deleteTarget.id)}?` : ''}
        options={[
          { label: 'Delete for both', destructive: true, Icon: TrashIcon, onPress: () => doDeleteForBoth(deleteTarget) },
          { label: 'Delete for me', destructive: true, onPress: () => doDelete(deleteTarget) },
        ]}
        onClose={() => setDeleteTarget(null)}
      />
      <ConfirmModal
        visible={!!deleteTarget && !!deleteTarget.isGroup}
        title="Delete conversation"
        message={deleteTarget ? `Remove ${deleteTarget.data.name || deleteTarget.data.alias || shortId(deleteTarget.id)} from this device?` : ''}
        confirmLabel="Delete"
        destructive
        onConfirm={() => doDelete()}
        onClose={() => setDeleteTarget(null)}
      />

      {/* Floating bottom nav */}
      <View style={styles.bottomNavWrap} pointerEvents="box-none">
        <View style={[styles.bottomNav, { backgroundColor: colors.bg2, borderColor: colors.lineStrong }]}>
          {navItems.map(({ key, label, Icon, onPress }) => {
            const active = tab === key;
            return (
              <TouchableOpacity key={key} onPress={onPress} style={[styles.navBtn, active && { backgroundColor: colors.accentSubtle }]} activeOpacity={0.7}>
                <Icon size={20} color={active ? colors.accent : colors.fgDim} />
                <Text style={{ color: active ? colors.accent : colors.fgDim, fontFamily: typography.mono, fontSize: 9, letterSpacing: 0.5, marginTop: 2 }}>{label}</Text>
              </TouchableOpacity>
            );
          })}
        </View>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 14, paddingVertical: 10, borderBottomWidth: 1, minHeight: 50 },
  brandWrap: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  logo: { width: 24, height: 24 },
  brandText: { fontSize: 14, letterSpacing: 0.3 },
  headerRight: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  statusChip: { borderWidth: 1, borderRadius: 999, paddingHorizontal: 9, paddingVertical: 4 },
  gearBtn: { padding: 5 },

  sectionLabel: { fontSize: 10, letterSpacing: 2, marginBottom: 8, fontWeight: '600' },
  addRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  addInput: { flex: 1, borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 9, fontSize: 13 },
  addIconBtn: { borderWidth: 1, borderRadius: 10, width: 42, height: 40, alignItems: 'center', justifyContent: 'center' },
  addBtn: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 14, height: 40, alignItems: 'center', justifyContent: 'center' },
  groupBtn: { borderWidth: 1, borderRadius: 10, paddingVertical: 11, alignItems: 'center', marginTop: 10 },

  searchWrap: { paddingTop: 14 },
  search: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 9, fontSize: 13 },

  myId: { borderWidth: 1, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 10 },
  idActions: { flexDirection: 'row', gap: 6, marginTop: 8 },
  idActionBtn: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 5, borderWidth: 1, borderRadius: 8, paddingVertical: 8 },
  idActionTxt: { fontSize: 11 },

  row: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 12 },
  rowBody: { flex: 1, marginLeft: 12 },
  rowTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  name: { fontSize: 15 },
  time: { fontSize: 11 },
  preview: { fontSize: 13, flex: 1, marginRight: 8, marginTop: 2 },
  badge: { minWidth: 20, height: 20, borderRadius: 10, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 6, marginTop: 2 },
  dot: { position: 'absolute', right: 0, bottom: 0, width: 13, height: 13, borderRadius: 7, borderWidth: 2 },
  swipeBtn: { justifyContent: 'center', alignItems: 'center', width: 84 },
  sep: { height: 1, marginLeft: 74, opacity: 0.5 },
  empty: { alignItems: 'center', justifyContent: 'center', padding: 40 },

  bottomNavWrap: { position: 'absolute', left: 0, right: 0, bottom: 0, alignItems: 'center', paddingBottom: 18 },
  bottomNav: { flexDirection: 'row', gap: 10, paddingHorizontal: 12, paddingVertical: 6, borderWidth: 1, borderRadius: 16, shadowColor: '#000', shadowOpacity: 0.5, shadowRadius: 18, shadowOffset: { width: 0, height: 10 }, elevation: 12 },
  navBtn: { alignItems: 'center', justifyContent: 'center', minWidth: 54, paddingVertical: 4, paddingHorizontal: 10, borderRadius: 11 },
});
