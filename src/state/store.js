/**
 * Offline global app state.
 *
 * Exposes AppProvider + useApp(). useApp() returns { state, actions }.
 *
 * Shape (pinned by usage across the recovered screens):
 *   state = {
 *     myId, myKeys,
 *     contacts: { [id]: { name, alias, messages:[], members, isGroup,
 *                         publicKey, unread, typing, online, lastSeen, creator } },
 *     groups:   { [id]: { ...same-ish, members, creator } },
 *     call,                 // active call object or null
 *     replyTo,              // message being replied to or null
 *     activeContact,        // id or null
 *     disappearTimer,       // seconds (0 = off)
 *     pinnedChats: [],
 *     settings: { receipts, previews, ... },
 *   }
 *
 * contacts/groups are mirrored into ls('contacts')/ls('groups') so the
 * transport layer (services/messages.js), which reads/writes ls directly,
 * stays in sync.
 *
 * NOTE: state SHAPE and action names are recovered from usage; the reducer
 * body is reconstructed.
 */

import React, { createContext, useContext, useReducer, useMemo, useEffect, useRef } from 'react';
import { ls } from '../services/storage';
import { noteLeftGroup } from '../services/messages';

const defaultSettings = { receipts: true, previews: true, sound: true, pin: null };

function initState() {
  return {
    myId: ls('myId') || null,
    myKeys: null, // loaded by useAppBoot (loadKeypair)
    contacts: ls('contacts') || {},
    groups: ls('groups') || {},
    call: null,
    replyTo: null,
    activeContact: null,
    disappearTimer: ls('disappearTimer') || 0,
    pinnedChats: ls('pinnedChats') || [],
    settings: { ...defaultSettings, ...(ls('settings') || {}) },
    wsConnected: false,
    logWarning: null, // the public key log (keylog.js): 'log' | 'self' | 'silent'
  };
}

function reducer(state, action) {
  switch (action.type) {
    case 'setMyId':
      return { ...state, myId: action.id };
    case 'setMyKeys':
      return { ...state, myKeys: action.keys };
    case 'setCall':
      return { ...state, call: action.call };
    case 'setReplyTo':
      return { ...state, replyTo: action.message };
    case 'setActiveContact':
      return { ...state, activeContact: action.id };
    case 'setDisappearTimer':
      return { ...state, disappearTimer: action.seconds };
    case 'setSettings':
      return { ...state, settings: { ...state.settings, ...action.patch } };
    case 'setPinnedChats':
      return { ...state, pinnedChats: action.chats };
    case 'setContacts':
      return { ...state, contacts: action.contacts || {} };
    case 'setGroups':
      return { ...state, groups: action.groups || {} };
    case 'setLogWarning':
      return { ...state, logWarning: action.why };
    case 'setWsConnected':
      return { ...state, wsConnected: !!action.connected };
    case 'resetState':
      return {
        myId: null, myKeys: null, contacts: {}, groups: {}, call: null,
        replyTo: null, activeContact: null, disappearTimer: 0, pinnedChats: [],
        settings: { ...defaultSettings }, wsConnected: false,
      };

    case 'markSeen': {
      const key = action.isGroup ? 'groups' : 'contacts';
      const c = state[key][action.id];
      if (!c || !c.messages) return state;
      const now = Math.floor(Date.now() / 1000);
      let changed = false;
      const messages = c.messages.map((m) => {
        if (m.disappear && !m.seenAt && !m.own) { changed = true; return { ...m, seenAt: now }; }
        return m;
      });
      return changed ? { ...state, [key]: { ...state[key], [action.id]: { ...c, messages } } } : state;
    }
    case 'updateMessageStatus': {
      const { id, msgId, status } = action;
      const c = state.contacts[id];
      if (!c) return state;
      const rank = { sent: 1, delivered: 2, read: 3 };
      const messages = (c.messages || []).map((m) => {
        if (m.id !== msgId) return m;
        // Never downgrade a receipt (e.g. a late "delivered" after "read").
        if (rank[m.status] && rank[status] && rank[status] < rank[m.status]) return m;
        const next = { ...m, status };
        if (status === 'read' && m.disappear && !m.readAt) next.readAt = Math.floor(Date.now() / 1000);
        return next;
      });
      return { ...state, contacts: { ...state.contacts, [id]: { ...c, messages } } };
    }
    // One reaction per person per message (like iMessage / WhatsApp):
    // a new emoji replaces their old one, an empty emoji removes it.
    case 'addMessageReaction':
    case 'setReaction': {
      const { id, msgId, emoji, fromId, isGroup } = action;
      const bag = isGroup ? state.groups : state.contacts;
      const c = bag[id];
      if (!c || !fromId) return state;
      let changed = false;
      const messages = (c.messages || []).map((m) => {
        if (m.id !== msgId) return m;
        let reactions = (m.reactions || [])
          .map((r) => {
            const users = (r.users || []).filter((u) => u !== fromId);
            return { ...r, users, count: users.length };
          })
          .filter((r) => r.users.length > 0);
        if (emoji) {
          const idx = reactions.findIndex((r) => r.emoji === emoji);
          if (idx >= 0) reactions[idx] = { ...reactions[idx], users: [...reactions[idx].users, fromId], count: reactions[idx].users.length + 1 };
          else reactions = [...reactions, { emoji, users: [fromId], count: 1 }];
        }
        changed = true;
        return { ...m, reactions };
      });
      if (!changed) return state;
      const key = isGroup ? 'groups' : 'contacts';
      return { ...state, [key]: { ...bag, [id]: { ...c, messages } } };
    }

    case 'patchMessage': {
      const { id, msgId, patch, isGroup } = action;
      const key = isGroup ? 'groups' : 'contacts';
      const c = state[key][id];
      if (!c) return state;
      let hit = false;
      const messages = (c.messages || []).map((m) => {
        if (m.id !== msgId) return m;
        hit = true;
        return { ...m, ...(typeof patch === 'function' ? patch(m) : patch) };
      });
      if (!hit) return state;
      return { ...state, [key]: { ...state[key], [id]: { ...c, messages } } };
    }

    case 'addMessage': {
      const { id, msg } = action;
      const existing = state.contacts[id] || { messages: [] };
      const messages = [...(existing.messages || []), msg];
      const next = { ...existing, messages };
      delete next.viaLink; // no longer just a link we tapped
      if (msg.own) next.wrote = true; // someone we have written to (see media.js), also when the message is gone
      return { ...state, contacts: { ...state.contacts, [id]: next } };
    }
    case 'deleteMessage': {
      const { id, msgId } = action;
      const existing = state.contacts[id];
      if (!existing) return state;
      const messages = (existing.messages || []).filter((m) => m.id !== msgId);
      return { ...state, contacts: { ...state.contacts, [id]: { ...existing, messages } } };
    }
    case 'deleteGroupMessage': {
      const { id, msgId } = action;
      const g = state.groups[id];
      if (!g) return state;
      const messages = (g.messages || []).filter((m) => m.id !== msgId);
      return { ...state, groups: { ...state.groups, [id]: { ...g, messages } } };
    }
    case 'updateContact': {
      const { id, patch } = action;
      const existing = state.contacts[id] || {};
      return { ...state, contacts: { ...state.contacts, [id]: { ...existing, ...patch } } };
    }
    case 'removeContact': {
      const next = { ...state.contacts };
      delete next[action.id];
      return { ...state, contacts: next };
    }
    case 'addGroupMessage': {
      const { id, msg, unread } = action;
      const existing = state.groups[id];
      if (!existing) return state;
      if ((existing.messages || []).some((m) => m.id === msg.id)) return state;
      const messages = [...(existing.messages || []), msg];
      const nextUnread = unread === 'reset' ? 0 : (existing.unread || 0) + (unread ? 1 : 0);
      return { ...state, groups: { ...state.groups, [id]: { ...existing, messages, unread: nextUnread, ...(msg.own ? { wrote: true } : {}) } } };
    }
    case 'updateGroup': {
      const { id, patch } = action;
      const existing = state.groups[id] || {};
      return { ...state, groups: { ...state.groups, [id]: { ...existing, ...patch } } };
    }
    case 'removeGroup': {
      const next = { ...state.groups };
      delete next[action.id];
      return { ...state, groups: next };
    }
    default:
      return state;
  }
}

const AppContext = createContext(null);

export function AppProvider({ children }) {
  const [state, dispatch] = useReducer(reducer, undefined, initState);

  // Persist the slices that the transport layer reads from ls.
  const prev = useRef({});
  useEffect(() => {
    if (prev.current.contacts !== state.contacts) ls('contacts', state.contacts);
    if (prev.current.groups !== state.groups) ls('groups', state.groups);
    if (prev.current.settings !== state.settings) ls('settings', state.settings);
    if (prev.current.pinnedChats !== state.pinnedChats) ls('pinnedChats', state.pinnedChats);
    if (prev.current.disappearTimer !== state.disappearTimer) ls('disappearTimer', state.disappearTimer);
    // null deletes it: a wipe at launch must not leave the old id behind.
    if (prev.current.myId !== state.myId) ls('myId', state.myId || null);
    prev.current = state;
  }, [state]);

  const actions = useMemo(
    () => ({
      setMyId: (id) => dispatch({ type: 'setMyId', id }),
      setMyKeys: (keys) => dispatch({ type: 'setMyKeys', keys }),
      setCall: (call) => dispatch({ type: 'setCall', call }),
      setReplyTo: (message) => dispatch({ type: 'setReplyTo', message }),
      setActiveContact: (id) => dispatch({ type: 'setActiveContact', id }),
      setDisappearTimer: (seconds) => dispatch({ type: 'setDisappearTimer', seconds }),
      setSettings: (patch) => dispatch({ type: 'setSettings', patch }),
      setPinnedChats: (chats) => dispatch({ type: 'setPinnedChats', chats }),
      setContacts: (contacts) => dispatch({ type: 'setContacts', contacts }),
      setGroups: (groups) => dispatch({ type: 'setGroups', groups }),
      setLogWarning: (why) => dispatch({ type: 'setLogWarning', why }),
      setWsConnected: (connected) => dispatch({ type: 'setWsConnected', connected }),
      updateSettings: (patch) => dispatch({ type: 'setSettings', patch }),
      resetState: () => dispatch({ type: 'resetState' }),
      markSeen: (id, isGroup = false) => dispatch({ type: 'markSeen', id, isGroup }),
      updateMessageStatus: (id, msgId, status) => dispatch({ type: 'updateMessageStatus', id, msgId, status }),
      addMessageReaction: (id, msgId, emoji, fromId) => dispatch({ type: 'setReaction', id, msgId, emoji, fromId }),
      patchMessage: (id, msgId, patch, isGroup) => dispatch({ type: 'patchMessage', id, msgId, patch, isGroup }),
      setReaction: (id, msgId, emoji, fromId, isGroup) => dispatch({ type: 'setReaction', id, msgId, emoji, fromId, isGroup }),
      addMessage: (id, msg) => dispatch({ type: 'addMessage', id, msg }),
      deleteMessage: (id, msgId) => dispatch({ type: 'deleteMessage', id, msgId }),
      deleteGroupMessage: (id, msgId) => dispatch({ type: 'deleteGroupMessage', id, msgId }),
      updateContact: (id, patch) => dispatch({ type: 'updateContact', id, patch }),
      removeContact: (id) => dispatch({ type: 'removeContact', id }),
      updateGroup: (id, patch) => dispatch({ type: 'updateGroup', id, patch }),
      addGroupMessage: (id, msg, unread) => dispatch({ type: 'addGroupMessage', id, msg, unread }),
      removeGroup: (id) => { noteLeftGroup(id); dispatch({ type: 'removeGroup', id }); },
    }),
    []
  );

  const value = useMemo(() => ({ state, actions }), [state, actions]);
  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp() {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp must be used within AppProvider');
  return ctx;
}

export default { AppProvider, useApp };
