import { useEffect, useRef, useCallback } from 'react';
import { AppState } from 'react-native';
import { useApp } from '../state/store';
import ws from '../services/websocket';
import { handleIncomingMessage, unsealPacket, trusts, configureSealedSender, saveContacts, saveGroups, sendReceipt, sendKeyReset, resendPending, forgetBundle, rememberBundle, notePublished, sweepBundles, sendGroupInvite, sharesGroup, hasLeftGroup, rejoinedGroup, publishDeliveryKey, rotateDeliveryKey, myDeliveryKey, receiptsInFront, openedLong, openedLine, sendChain, sendWay, takeCards, tell, trustNew } from '../services/messages';
import { setCallerDirectory } from '../native/CallKitModule';
import outbox from '../services/outbox';
import nearby from '../services/nearby';
import { blog } from '../bootlog';
import { dropRatchet, sessionPeerKey, sweepRatchets, signWithIdentity, ensurePrekeys, currentBundle, makeOneTimePrekeys, dropAllOneTimePrekeys, bundleSigMessage, randomHex } from '../services/crypto';
import { shortId } from '../utils/helpers';
import { isExpired } from '../utils/disappear';
import { fetchIdentity, publishKeys } from '../services/api';
import { outOfTickets, stockTickets } from '../services/tickets';
import { startDaily, stopDaily } from '../services/daily';
import { checkKey, checkSelf, isProven, sweepProofs } from '../services/keylog';
import { registerPushToken, watchPushTokens } from '../services/push';
import { CallKit } from '../native/CallKitModule';
import { ls } from '../services/storage';
import { wipeEverything, flushPendingDeletes, pendingDeletes, unusedTooLong } from '../services/wipe';
import { playMessageSound } from '../services/sound';
import callSession from '../services/callSession';
import { prefetchTurnCredentials } from '../services/turn';
import { configureMedia, onChunk as onVideoChunk, onNeed as onVideoNeed, onHere as onMediaHere, onPicture, onReady as onMediaReady, mayReceiveFrom, pictureFields, resumeMedia, sweepMedia } from '../services/media';
import { configureGroupLine, onLeft as onGroupLeft, setHere, takeAlong } from '../services/groupLine';
import pairLine, { configurePairLine, lookFor, onLeft as onPairLeft, setHere as setPairHere } from '../services/pairLine';
import { forgetWay, renameUs, sweep as sweepWays } from '../services/gates';
import { askNewPhone, configureNewPhone, startOver } from '../services/newPhone';
import { lookAtGates, startWaking, tellAll, tellRelay, tokensChanged } from '../services/wake';
import { configureLong, onLong, onHere as onLongHere, onMissing, onReady as onLongReady, resumeLong } from '../services/long';
import { startDrops } from '../services/drops';
import { configurePresence, enabled as presenceShown, nowKnown, setForeground as setPresenceForeground, onStatus } from '../services/presence';
import board from '../services/board';
import { lockShown } from '../services/passcode';

export default function useAppBoot() {
  const { state, actions } = useApp();
  const stateRef = useRef(state);
  stateRef.current = state;
  // Is this chat what one sees now? Not behind a locked phone or the passcode.
  const inSight = (id) => stateRef.current.activeContact === id && AppState.currentState === 'active' && !lockShown();

  useEffect(() => {
    callSession.bindCallSession(() => stateRef.current, actions);
  }, [actions]);

  useEffect(() => {
    if (!state.myId || !state.myKeys) return;

    // Resend 1:1 messages the recipient has not confirmed (see outbox.js).
    let resending = false;
    const flushOutbox = async (opts) => {
      const online = ws.isConnected;
      if (resending || !(online || nearby.linked())) return;
      // A call being connected goes first; the 15 s timer picks this up after.
      if (callSession.isConnecting()) return;
      // Without internet: only what the phones nearby have not been given yet
      // (from before the app was last closed). Not again and again.
      const entries = online ? outbox.due(opts)
        : outbox.due({ ...opts, reconnect: true }).filter((e) => !nearby.holds(e.to, e.id));
      if (!entries.length) return;
      resending = true;
      try {
        const st = stateRef.current;
        const contacts = { ...st.contacts };
        const n = await resendPending(ws, st.myKeys, contacts, entries, () => saveContacts(contacts));
        if (n) blog('[outbox] resent ' + n);
      } catch (e) {
        blog('[outbox] resend failed ' + (e && e.message));
      } finally {
        resending = false;
      }
    };
    const outboxTimer = setInterval(() => flushOutbox(), 15000);

    // Groups we own: invite every member who has not confirmed the invite yet.
    const inviteUnconfirmed = (onlyMember) => {
      try {
        const st = stateRef.current;
        const groups = st.groups || {};
        for (const gid of Object.keys(groups)) {
          let g = groups[gid];
          if (!g || g.kicked || (g.creator && g.creator !== st.myId)) continue;
          if (!g.creator) {
            g = { ...g, id: gid, creator: st.myId };
            actions.updateGroup(gid, { id: gid, creator: g.creator });
          }
          const acked = g.inviteAcked || [];
          const todo = (g.members || [])
            .map((m) => (typeof m === 'string' ? m : m && m.id))
            // Already on its way: outbox.js sends it again when they are here.
            .filter((m) => m && m !== st.myId && !acked.includes(m) && !outbox.isGroupEntry(m, 'ginv-' + gid) && (!onlyMember || m === onlyMember));
          if (todo.length) {
            sendGroupInvite(ws, st.myKeys, st.contacts || {}, { ...g, id: gid }, todo).catch(() => {});
            blog('[group] invite ' + gid + ' -> ' + todo.length);
          }
        }
      } catch (e) {}
    };

    const typingTimers = {};
    const onTyping = (id, yes) => {
      // Says nothing about "online": that is a setting of its own.
      clearTimeout(typingTimers[id]);
      if (yes) typingTimers[id] = setTimeout(() => actions.updateContact(id, { typing: false }), 5000);
      if (!yes === !((stateRef.current.contacts || {})[id] || {}).typing) return;
      actions.updateContact(id, { typing: yes });
    };
    const onReceipt = (id, type, msgId) => {
      const copy = outbox.isGroupEntry(id, msgId);
      outbox.ack(id, msgId);
      if (!copy) { actions.updateMessageStatus(id, msgId, type); return; }
      if (!String(msgId).startsWith('ginv-')) return;
      const gid = String(msgId).slice(5);
      const g = (stateRef.current.groups || {})[gid];
      if (g && !(g.inviteAcked || []).includes(id)) actions.updateGroup(gid, { inviteAcked: [...(g.inviteAcked || []), id] });
    };
    // Last time we saw any live packet from each contact (drives "online").
    const lastMark = {};
    ws.onActivity = (fromId) => {
      if (!fromId) return;
      // They are reachable right now: push anything they have not confirmed.
      flushOutbox({ to: fromId, activity: true });
      // NOTE: no "online" from this. Any packet can be cover traffic or a
      // message that sat in the queue for hours; presence.js decides online.
      lastMark[fromId] = Date.now();
    };

    let wasConnected = false;
    ws.onConnectionChange = (connected) => {
      if (connected && !wasConnected) {
        setTimeout(() => flushOutbox({ reconnect: true }), 300);
      }
      wasConnected = connected;
      actions.setWsConnected(connected);
    };

    // Process packets strictly one at a time: decrypting advances the
    // ratchet, and two packets interleaving across awaits would corrupt it
    // (messages then fail to decrypt until the chat is reopened / reset).
    let chain = Promise.resolve();
    // Call setup has its own lane. Its packets don't step the ratchet (see
    // CT1 in crypto.js), so they never have to wait behind a backlog of
    // queued messages or video pieces — that wait made answering from the
    // lock screen take many seconds to connect.
    let callChain = Promise.resolve();
    ws.onMessage = (msg) => {
      const isCall = !!(msg && (msg.call_signal || msg.call_kind || msg.call_terminal));
      // A packet that never settles (a stalled network lookup) must not hold
      // up every packet behind it: give each one some seconds, then move on.
      // Acked once handled (or given up on), so the relay drops its copy.
      // A packet seen twice is dropped by firstSighting.
      const run = () => Promise.race([handlePacket(msg), new Promise((r) => setTimeout(r, isCall ? 4000 : 10000))])
        .finally(() => { if (msg && msg.id) ws.ack(msg.id); });
      if (isCall) {
        callChain = callChain.then(run).catch((e) => console.warn('[ws] call handler', e && e.message));
        return callChain;
      }
      chain = chain
        .then(() => callSession.afterConnecting())
        .then(run)
        .catch((e) => console.warn('[ws] handler', e && e.message));
      return chain;
    };

    nearby.start({
      onPacket: (ciphertext) => ws.onMessage({ ciphertext, near: true }),
      onPhone: () => setTimeout(() => flushOutbox(), 500),
    });

    const nameOf = (id) => {
      if (!id) return 'Someone';
      const c = (stateRef.current.contacts || {})[id];
      return (c && (c.name || c.alias)) || shortId(id);
    };
    const groupSystemLine = (groupId, text, unread) => {
      actions.addGroupMessage(groupId, {
        id: 'sys-' + randomHex(6),
        type: 'system', text, ts: Math.floor(Date.now() / 1000),
      }, unread);
    };
    /*
     * Group packets. They come through our 1:1 session with the sender (see
     * GROUPS in messages.js), who need not be a contact. Each is confirmed
     * with a receipt; until then the sender keeps trying.
     */
    const memberOf = (group, id) => (group.members || []).some((m) => (typeof m === 'string' ? m : m && m.id) === id);
    const groupReceipt = (senderId, pub, id) => {
      if (id) sendReceipt(ws, stateRef.current.myKeys, senderId, { [senderId]: { publicKey: pub } }, id, 'delivered');
    };
    // A message can overtake the invite to its group: keep it a moment.
    const held = {};
    const releaseHeld = (gid) => {
      if (!held[gid]) return;
      setTimeout(() => {
        const list = held[gid] || [];
        delete held[gid];
        list.forEach((h) => onGroupPacket(...h));
      }, 100);
    };
    const deletedInGroup = new Set(); // a delete can overtake its message too
    const onGroupPacket = (senderId, senderPubB64, type, data) => {
      const groupId = data.groupId;
      if (!groupId) return;
      const group = (stateRef.current.groups || {})[groupId];
      if (!group) {
        if (hasLeftGroup(groupId)) { groupReceipt(senderId, senderPubB64, data.id); return; }
        const list = held[groupId] || (Object.keys(held).length < 20 ? (held[groupId] = []) : null);
        if (list && list.length < 100) list.push([senderId, senderPubB64, type, data]);
        return;
      }
      if (group.kicked) { groupReceipt(senderId, senderPubB64, data.id); return; }
      if (!memberOf(group, senderId)) return; // no receipt: maybe just added
      groupReceipt(senderId, senderPubB64, data.id);
      if (type === 'gcards') { if (group.creator === senderId) takeCards(group, data); return; }
      // "Delete for everyone" from the member who sent it.
      if (type === 'gdel') {
        const target = (group.messages || []).find((m) => m.id === data.target);
        if (target) { if (target.from === senderId) actions.deleteGroupMessage(groupId, data.target); } else deletedInGroup.add(senderId + '|' + data.target);
        return;
      }
      if (type === 'greact') {
        if (data.target) actions.setReaction(groupId, data.target, data.emoji || '', senderId, true);
        return;
      }
      // Screenshot / screen-record alert within a group.
      if (type === 'gnotice') {
        const verb = data.notice === 'screenrec' ? 'screen recorded the chat' : 'took a screenshot of chat';
        actions.addGroupMessage(groupId, {
          id: 'sys-' + data.id, type: 'system', text: `${shortId(senderId)} ${verb}`,
          ts: Math.floor(Date.now() / 1000), from: senderId,
        }, false);
        return;
      }
      if (!data.id || deletedInGroup.has(senderId + '|' + data.id)) return;
      if ((group.messages || []).some((m) => m.id === data.id)) return; // a resend
      const inMsg = {
        id: data.id,
        text: data.text || '',
        ts: data.ts || Date.now() / 1000,
        from: senderId,
        senderName: shortId(senderId),
        replyTo: data.replyTo && typeof data.replyTo.text === 'string' ? { text: data.replyTo.text, id: String(data.replyTo.id || '') } : null,
        disappear: data.disappear || 0,
        unlockAt: data.unlockAt || 0,
        ...pictureFields(data),
      };
      const groupOpen = inSight(groupId);
      if (groupOpen) inMsg.seenAt = Math.floor(Date.now() / 1000);
      actions.addGroupMessage(groupId, inMsg, groupOpen ? 'reset' : true);
      if (inMsg.vid) onPicture(groupId, true, inMsg.id, data, senderId);
      lastMark[senderId] = Date.now();
      const sc = stateRef.current.contacts?.[senderId];
      if (sc) {
        actions.updateContact(senderId, { lastActive: Math.max(sc.lastActive || 0, Math.floor(Math.min(Date.now() / 1000, Number(data.ts) || 0))) });
      }
      if (!group.muted) playMessageSound();
    };

    // Who sent a packet is decided by the SEALED2 envelope alone (the relay
    // is never trusted for it). The key inside must be the one we already
    // trust for that id: the saved contact key, or, for someone new, the key
    // the server registered for that id. A saved contact's key never changes
    // (a new install is a new id), so a different key is refused outright.
    const verifiedKey = {};
    const mismatchWarnedAt = {};
    const warnKeyMismatch = (id) => {
      if (mismatchWarnedAt[id] && Date.now() - mismatchWarnedAt[id] < 3600000) return;
      mismatchWarnedAt[id] = Date.now();
      (async () => {
        const saved = (stateRef.current.contacts || {})[id];
        const info = await fetchIdentity(id);
        if (!saved || !info || !info.identity_key || info.identity_key === saved.publicKey) return;
        actions.addMessage(id, {
          id: 'sys-' + randomHex(6),
          type: 'system',
          text: `Warning: the server reports a different key for ${nameOf(id)}. Messages with that key are blocked. If they did not tell you about a new phone, someone may be trying to impersonate them. Check the safety number with them in person.`,
          ts: Math.floor(Date.now() / 1000),
          from: id,
        });
      })().catch(() => {});
    };
    // The public key log has another key for a contact than the one we have.
    const warnFalseKey = (id) => {
      const c = (stateRef.current.contacts || {})[id];
      if (!c || c.falseKey) return;
      actions.updateContact(id, { falseKey: true });
      actions.addMessage(id, {
        id: 'sys-' + randomHex(6),
        type: 'system',
        text: `Warning: the key you have for ${nameOf(id)} is not the one in the public key log. Someone may be reading along. Compare the safety number with them in person before you write anything private.`,
        ts: Math.floor(Date.now() / 1000),
        from: id,
      });
    };
    const resolveSender = async (id, pub, card, near = false) => {
      if (!id || !pub || id === stateRef.current.myId) return false;
      const known = (stateRef.current.contacts || {})[id];
      if (known && known.publicKey) {
        if (known.publicKey === pub) return true;
        warnKeyMismatch(id);
        return false;
      }
      if (verifiedKey[id] === pub) return true;
      // A group member we have a session with: their key is pinned to it.
      const pinned = sessionPeerKey(id);
      if (pinned) return pinned === pub;
      if (near) return false; // over Bluetooth: people we know already, no questions to the server
      try {
        const said = await trustNew(id, pub, card);
        if (said === true) verifiedKey[id] = pub;
        return said;
      } catch (e) { return false; }
    };
    const lastAutoReset = {};
    const dropSession = (id) => {
      const fresh = { ...stateRef.current.contacts };
      if (!fresh[id]) { // a group member who is not a contact
        dropRatchet(id, true);
        ls('rtReset:' + id, Math.floor(Date.now() / 1000));
        return;
      }
      fresh[id] = { ...fresh[id], resetAt: Math.floor(Date.now() / 1000) };
      delete fresh[id].opk;
      dropRatchet(id, true);
      saveContacts(fresh);
      actions.setContacts(fresh);
    };
    const markReset = (id) => {
      forgetBundle(id); // maybe a new phone: ask for their prekeys again
      dropSession(id);
    };

    const handlePacket = async (rawMsg) => {
      const myKeysNow = stateRef.current.myKeys;
      if (!myKeysNow) return;
      const msg = await unsealPacket(rawMsg, myKeysNow, (id, pub, card) => resolveSender(id, pub, card, rawMsg.near));
      if (!msg) return; // not sealed, old format, or not authentic
      if (ws.onActivity) { try { ws.onActivity(msg.from_id); } catch (e) {} }
      const myKeys = stateRef.current.myKeys;
      const contacts = { ...stateRef.current.contacts };
      if (!myKeys) return;
      // Save the mutated snapshot (which may include newly pre-populated senders
      // and updated ratchet state) rather than a fresh stateRef read that would
      // lose those mutations.
      const saveContactsCb = () => saveContacts(contacts);

      // A piece of a video (see media.js). Kept encrypted until complete.
      if (msg.ciphertext.startsWith('vchk|')) {
        if (mayReceiveFrom(msg.from_id)) await onVideoChunk(msg.from_id, msg.ciphertext);
        return;
      }

      const parsed = await handleIncomingMessage(msg, myKeys, contacts, stateRef.current.myId, saveContactsCb);
      if (parsed) await onParsed(parsed, contacts);
    };

    /** What was in a packet, or in the pieces of a long message. */
    const onParsed = async (parsed, contacts) => {
      const { senderId, senderPubB64, type, ...data } = parsed;
      const myKeys = stateRef.current.myKeys;

      if (type === 'pres') return; // from an older app: it is on the board now
      if (data.gk || data.gc) takeAlong(senderId, data);
      if (type === 'gk') { groupReceipt(senderId, senderPubB64, data.id); return; }
      if (type === 'long') {
        onLong(senderId, senderPubB64, data);
        return;
      }
      if (type === 'vneed') {
        const vid = String(data.vid || '');
        if (data.ready) { if (!onLongReady(senderId, vid)) onMediaReady(senderId, vid); return; }
        if (!onMissing(senderId, vid)) onVideoNeed(senderId, data);
        return;
      }

      if (type === 'gmsg' || type === 'gdel' || type === 'greact' || type === 'gnotice' || type === 'gcards') {
        onGroupPacket(senderId, senderPubB64, type, data);
        return;
      }
      // A group member confirmed their copy.
      if ((type === 'delivered' || type === 'read') && outbox.isGroupEntry(senderId, data.id)) { onReceipt(senderId, type, data.id); return; }

      // NOTE: decrypting adds an unknown sender to the local `contacts` copy,
      // so "is this a new sender?" must be asked of the stored state. (It used
      // to check the copy: the sender's chat appeared but without their key,
      // and every reply failed with "no public key".)
      const known = (stateRef.current.contacts || {})[senderId];
      if (known && !known.publicKey && senderPubB64) {
        actions.updateContact(senderId, { publicKey: senderPubB64 });
        setTimeout(() => inviteUnconfirmed(senderId), 300);
      }
      if (!known && type === 'call' && (data.isGroupCall || String(data.data || '').includes('"isGroupCall":true'))) {
        // A group member we haven't added: keep their key for the call only.
        callSession.cacheKey(senderId, senderPubB64);
      } else if (!known && ['delivered', 'read', 'key_reset', '__key_reset_needed__'].includes(type)) {
        // Session upkeep with a group member: not a reason to open a chat.
      } else if (!known) {
        // senderPubB64 was proven by the envelope and matches the server's key.
        actions.updateContact(senderId, { messages: [], publicKey: senderPubB64, toProve: true });
      }

      if (type === '__key_reset_needed__') {
        // A genuine message from this contact (the envelope proved that) that
        // our session can't open: the two sides drifted apart. Start over,
        // at most once every 5 minutes, and tell them to do the same.
        if (lastAutoReset[senderId] && Date.now() - lastAutoReset[senderId] < 5 * 60 * 1000) return;
        lastAutoReset[senderId] = Date.now();
        markReset(senderId);
        sendKeyReset(ws, myKeys, senderId, { [senderId]: { publicKey: senderPubB64 } }).catch(() => {});
        return;
      }

      if (type === 'key_reset') {
        markReset(senderId);
        startOver(senderId); // what they could not open
        return;
      }

      // Call setup must be fresh: an old offer replayed later never rings.
      if (type === 'call' && data.sealedTs && Date.now() / 1000 - data.sealedTs > 120) return;

      switch (type) {
        case 'voice':
        case 'video':
        case 'msg': {
          const picture = { ...data, type };
          const inMsg = {
            id: data.id || Date.now().toString(36),
            text: data.text || '',
            ts: data.ts || Date.now() / 1000,
            from: senderId,
            status: 'delivered',
            replyTo: data.replyTo || null,
            disappear: data.disappear || 0,
            unlockAt: data.unlockAt || 0,
            ...(type === 'voice' ? { type: 'voice', audio: data.audio, duration: data.duration } : {}),
            ...pictureFields(picture),
          };
          const senderContact = stateRef.current.contacts?.[senderId];
          const receiptsOn = stateRef.current.settings?.receipts !== false;
          if ((senderContact?.messages || []).some((m) => m.id === inMsg.id)) {
            // A resend of something we already have: the sender never got our
            // receipt, so confirm again (otherwise it keeps resending).
            const known = (senderContact.messages || []).find((m) => m.id === inMsg.id);
            sendReceipt(ws, myKeys, senderId, contacts, inMsg.id,
              receiptsOn && known && known.status === 'read' ? 'read' : 'delivered');
            break;
          }
          const chatOpen = inSight(senderId);
          actions.addMessage(senderId, chatOpen ? { ...inMsg, status: 'read', seenAt: Math.floor(Date.now() / 1000) } : inMsg);
          if (inMsg.vid) setTimeout(() => onPicture(senderId, false, inMsg.id, picture, senderId), 0);
          actions.updateContact(senderId, {
            unread: chatOpen ? 0 : (senderContact?.unread || 0) + 1,
            // When they WROTE it, not when it reached us (it may have waited
            // in the queue while we were offline).
            lastActive: Math.max(senderContact?.lastActive || 0, Math.floor(Math.min(Date.now() / 1000, Number(data.ts) || 0))),
            typing: false,
          });
          clearTimeout(typingTimers[senderId]);
          if (!senderContact?.muted) {
            playMessageSound();
          }
          // "Delivered" is always sent: it is how the sender knows to stop
          // resending. The Read receipts setting only controls "read".
          if (inMsg.id) {
            sendReceipt(ws, myKeys, senderId, contacts, inMsg.id, receiptsOn && chatOpen ? 'read' : 'delivered');
          }
          break;
        }
        case 'delchat': {
          // The other person deleted the whole chat for both of us.
          if (data.id) sendReceipt(ws, myKeys, senderId, contacts, data.id, 'delivered');
          actions.updateContact(senderId, { messages: [], unread: 0 });
          break;
        }
        case 'del': {
          // "Delete for everyone": only a message that this sender sent.
          if (data.id) sendReceipt(ws, myKeys, senderId, contacts, data.id, 'delivered');
          const c = (stateRef.current.contacts || {})[senderId];
          const target = (c?.messages || []).find((m) => m.id === data.target);
          if (target && !target.own && (target.from === senderId || !target.from)) {
            actions.deleteMessage(senderId, data.target);
          }
          break;
        }
        case 'typing':
          onTyping(senderId, true);
          break;
        case 'stop-typing':
          onTyping(senderId, false);
          break;
        case 'delivered':
        case 'read':
          if (data.id) onReceipt(senderId, type, data.id);
          break;
        case 'reaction': {
          if (data.id) sendReceipt(ws, myKeys, senderId, contacts, data.id, 'delivered');
          if (data.target) actions.setReaction(senderId, data.target, data.emoji || '', senderId, false);
          break;
        }
        case 'notice': {
          // Screenshot / screen-recording alert from the peer (1:1).
          if (data.id) sendReceipt(ws, myKeys, senderId, contacts, data.id, 'delivered');
          const lineId = 'sys-' + (data.id || randomHex(6));
          if ((stateRef.current.contacts?.[senderId]?.messages || []).some((m) => m.id === lineId)) break; // a resend
          const who = shortId(senderId);
          const verb = data.notice === 'screenrec' ? 'screen recorded the chat' : 'took a screenshot of chat';
          actions.addMessage(senderId, {
            id: lineId,
            type: 'system',
            text: `${who} ${verb}`,
            ts: Math.floor(Date.now() / 1000),
            from: senderId,
          });
          break;
        }
        case 'ginv': {
          const groupId = data.groupId;
          // Confirm so the inviter stops re-sending (see outbox.js).
          if (data.id) sendReceipt(ws, myKeys, senderId, contacts, data.id, 'delivered');
          const existing = groupId ? stateRef.current.groups[groupId] : null;
          // Only the group's owner can invite, and the invite must name them.
          if (existing && existing.creator && existing.creator !== senderId) break;
          if (!existing && data.creator && data.creator !== senderId) break;
          if (groupId && (!existing || existing.kicked)) {
            // Someone who is not in our contacts: a request, not a membership.
            const stranger = !known || !!known.blocked;
            actions.updateGroup(groupId, {
              id: groupId,
              name: data.name || 'Group',
              members: data.members || [senderId],
              creator: senderId,
              updTs: Number(data.ts) || 0,
              messages: existing?.messages || [],
              unread: 0,
              kicked: false,
              isGroup: true,
              ...(stranger ? { muted: true } : {}),
            });
            groupSystemLine(groupId, nameOf(senderId) + (stranger
              ? ' (not in your contacts) added you to this group. It is muted; delete it if you do not know them.'
              : ' added you to the group'), true);
            rejoinedGroup(groupId);
            releaseHeld(groupId);
          }
          break;
        }
        case 'gupd': {
          // Owner changed members / ownership (see sendGroupUpdate).
          const groupId = data.groupId;
          if (data.id) sendReceipt(ws, myKeys, senderId, contacts, data.id, 'delivered');
          if (!groupId) break;
          const myId = stateRef.current.myId;
          const g = (stateRef.current.groups || {})[groupId];
          if (g && g.creator !== senderId) break; // only the owner may change it
          const members = Array.isArray(data.members) ? data.members : [];
          const imIn = members.includes(myId);
          const ch = data.change || {};
          if (!g) {
            if (!imIn || hasLeftGroup(groupId)) break;
            if (data.creator && data.creator !== senderId) break;
            actions.updateGroup(groupId, {
              id: groupId, name: data.name || 'Group', members, creator: senderId,
              messages: [], unread: 0, isGroup: true, updTs: Number(data.ts) || 0,
              ...(!known ? { muted: true } : {}),
            });
            groupSystemLine(groupId, nameOf(senderId) + ' added you to the group', true);
            releaseHeld(groupId);
            break;
          }
          // Each change carries the whole member list, so one that arrives
          // after a newer one is out of date.
          const updTs = Number(data.ts) || 0;
          if (updTs && g.updTs && updTs <= g.updTs) break;
          const patch = { members, creator: data.creator || g.creator, name: data.name || g.name };
          // (A new owner's clock may differ, so their changes start afresh.)
          patch.updTs = patch.creator === g.creator ? updTs : 0;
          if (!imIn) { patch.kicked = true; }
          // Nothing that waits for a removed member may reach them later.
          if (ch.kind === 'remove' && ch.target) outbox.forgetGroup(groupId, ch.target);
          actions.updateGroup(groupId, patch);
          const by = nameOf(senderId);
          const tgt = ch.target === myId ? 'you' : nameOf(ch.target);
          if (ch.kind === 'add') groupSystemLine(groupId, by + ' added ' + tgt, true);
          else if (ch.kind === 'remove') groupSystemLine(groupId, by + ' removed ' + tgt, true);
          else if (ch.kind === 'owner') groupSystemLine(groupId, by + ' made ' + tgt + ' the owner', true);
          else if (ch.kind === 'rename') groupSystemLine(groupId, by + ' renamed the group to "' + (data.name || '') + '"', true);
          break;
        }
        case 'call':
          callSession.handleCallSignal(senderId, data);
          break;
        default:
          break;
      }
    };

    configureSealedSender(state.myId, (id) => {
      const c = (stateRef.current.contacts || {})[id];
      if (c && c.publicKey) return c.publicKey;
      return verifiedKey[id] || (callSession.cachedKey ? callSession.cachedKey(id) : null);
    }, () => stateRef.current.myKeys, () => stateRef.current);
    // Group keys of earlier builds are not used any more: erase them.
    for (const gid of Object.keys(stateRef.current.groups || {})) {
      const g = stateRef.current.groups[gid];
      if (g && (g.keyB64 || g.prevKeyB64)) actions.updateGroup(gid, { keyB64: undefined, prevKeyB64: undefined });
    }
    const matters = (id) => {
      const c = (stateRef.current.contacts || {})[id];
      return c ? !c.blocked : sharesGroup(id);
    };
    const pubOf = (id) => ((stateRef.current.contacts || {})[id] || {}).publicKey || sessionPeerKey(id);
    configureNewPhone({ matters, pubOf, dropSession, flush: (id) => flushOutbox({ to: id, activity: true }) });
    // What the board shows us (board.js): receipts, "typing" and who is here.
    board.configureBoard({
      people: () => Object.entries(stateRef.current.contacts || {}).filter(([id, c]) => !id.startsWith('g_') && c && c.publicKey && !c.blocked).map(([id]) => id),
      receipt: onReceipt,
      typing: onTyping,
      status: onStatus,
      keys: (id, fresh) => { lookFor(id); if (fresh) nowKnown(id); },
      left: (id) => { onPairLeft(id); onGroupLeft(id); },
      // They just came: what they have not confirmed goes again.
      here: (id) => {
        outbox.here(id);
        flushOutbox({ to: id, activity: true });
        onLongHere(id);
        onMediaHere(id);
      },
      pubs: () => [...new Set([...Object.keys(stateRef.current.contacts || {}), ...board.everyone()])]
        .filter(matters).map((id) => [id, pubOf(id)]).filter(([, pub]) => pub),
      newPhone: (id) => askNewPhone(id, 20000),
    });
    configurePresence(() => stateRef.current, actions);
    Object.entries(stateRef.current.contacts || {}).filter(([id, c]) => !id.startsWith('g_') && c)
      .flatMap(([id, c]) => (c.messages || []).slice(-30).filter((m) => m.own && m.id && m.type !== 'system' && m.status !== 'read').map((m) => [id, m]))
      .sort((a, b) => (a[1].ts || 0) - (b[1].ts || 0)).slice(-400)
      .forEach(([id, m]) => board.expect(id, m.id, m.status === 'delivered' ? ['read'] : undefined));
    outbox.expectAll();
    startDrops(state.myId);
    configureLong({
      deliver: (id, pub, message) => {
        chain = chain.then(async () => {
          const contacts = { ...stateRef.current.contacts };
          const parsed = openedLong(id, pub, message, contacts);
          if (parsed) await onParsed(parsed, contacts);
        }).catch((e) => console.warn('[long] handler', e && e.message));
      },
      tell: (id, what) => tell(ws, id, what).catch(() => {}),
      known: (id) => mayReceiveFrom(id),
    });
    configureGroupLine({
      state: () => stateRef.current,
      give: (id, payload) => sendChain(ws, stateRef.current.myKeys, id, payload).catch(() => {}),
      deliver: (gid, from, text) => {
        chain = chain.then(async () => {
          const parsed = openedLine(gid, from, text);
          if (parsed) await onParsed(parsed, { ...stateRef.current.contacts });
        }).catch((e) => console.warn('[group] handler', e && e.message));
      },
      shown: () => presenceShown(),
    });
    configurePairLine({
      packet: (ciphertext, isCall, via, waited = false) => ws.onMessage({ ciphertext, via, waited, ...(isCall ? { call_signal: true } : {}) }),
      may: (id) => { const c = (stateRef.current.contacts || {})[id]; return !(c && c.blocked); },
      me: () => stateRef.current.myId,
    });
    startWaking(state.myId, {
      tell: (id) => sendWay(ws, id),
      people: () => board.everyone().filter(matters),
      matters,
      trusts,
    });
    // Whoever has not answered for more than a day may have another phone.
    const silentTimer = setInterval(() => { if (ws.isConnected) for (const id of outbox.silent()) askNewPhone(id, 60000, true); }, 20 * 60 * 1000);
    configureMedia(ws, () => stateRef.current, actions);
    setTimeout(() => { resumeMedia(); resumeLong(); }, 1500);
    setTimeout(() => sweepMedia(), 15000);
    const mediaSweepTimer = setInterval(() => sweepMedia(), 15 * 60 * 1000);
    ws.connect(state.myId);

    // Publish our signed prekey bundle (rotated weekly) and keep the server
    // stocked with one-time prekeys, so contacts can open PQXDH sessions.
    const publishPrekeys = async () => {
      try {
        const me = stateRef.current;
        if (!me.myId || !me.myKeys) return;
        const rotated = ensurePrekeys();
        const reset = !!ls('opkReset');
        const b = currentBundle();
        if (!b) return;
        let keysTs = Number(ls('keysTs')) || 0;
        const tag = me.myId + '|' + b.spk_id + '|' + b.kem_id;
        if (rotated || ls('keysPublished') !== tag || !keysTs) keysTs = Math.floor(Date.now() / 1000);
        const bundleSig = signWithIdentity(bundleSigMessage(me.myId, b, keysTs));
        if (reset) dropAllOneTimePrekeys();
        let res = await publishKeys(me.myId, b, keysTs, bundleSig, reset ? makeOneTimePrekeys(50) : [], reset, signWithIdentity);
        if (reset) { ls('opkReset', 0); board.sayNewPhone(me.myKeys.pubB64); }
        if (res && typeof res.opk_count === 'number' && res.opk_count < 20) {
          res = await publishKeys(me.myId, b, keysTs, bundleSig, makeOneTimePrekeys(50), false, signWithIdentity);
        }
        const others = ls('keysPublished') !== tag && !!ls('keysPublished');
        ls('keysPublished', tag);
        notePublished(b, keysTs, bundleSig);
        if (others) tellAll();
        ls('keysTs', keysTs);
        blog('[pq] bundle published, one-time keys: ' + (res && res.opk_count));
        return true;
      } catch (e) { blog('[pq] publish failed: ' + (e && e.message)); return false; }
    };
    // All that says who we are, once a day (daily.js).
    const daily = async () => {
      const failed = (what) => (e) => { blog(what + (e && e.message)); return false; };
      tellRelay(state.myId, true);
      const all = await Promise.all([
        publishPrekeys(),
        stockTickets(state.myId).then(() => true, failed('[tickets] ')),
        publishDeliveryKey(state.myId, signWithIdentity).then(() => true, failed('[dk] publish failed: ')),
      ]);
      // Our own key in the public key log.
      const own = await checkSelf(state.myId, stateRef.current.myKeys.pubB64).catch(() => 'later');
      blog('[keylog] own key: ' + own);
      if (own === 'bad') actions.setLogWarning('self');
      else if (own === 'silent') actions.setLogWarning('silent');
      return own === 'ok' && all.every(Boolean);
    };
    startDaily(daily, !ls('dailyAt') || !!ls('opkReset') || !String(ls('keysPublished')).startsWith(state.myId + '|') || outOfTickets());

    // Repair contacts saved by earlier builds without a public key (they
    // could be read but never answered): look the key up on the server.
    // Then (re)invite members of our groups who never confirmed the invite —
    // an invite to a contact without a key was silently skipped before.
    (async () => {
      const cs = stateRef.current.contacts || {};
      for (const cid of Object.keys(cs)) {
        if (cid.startsWith('g_') || cs[cid]?.publicKey) continue;
        try {
          const info = await fetchIdentity(cid);
          if (info && info.identity_key && await checkKey(cid, info.identity_key) === 'ok') {
            actions.updateContact(cid, { publicKey: info.identity_key });
            blog('[contacts] repaired key for ' + shortId(cid));
          }
        } catch (e) {}
      }
      setTimeout(() => inviteUnconfirmed(), 500);
    })();

    // The key log: people from before it (someone new is looked up before the
    // first message). One now and then, not our whole contact list in a row.
    const watchLog = async () => {
      if (!ws.isConnected || AppState.currentState !== 'active' || Math.random() > 1 / 3) return;
      const todo = Object.entries(stateRef.current.contacts || {})
        .filter(([cid, c]) => !cid.startsWith('g_') && c?.publicKey && !isProven(cid, c.publicKey));
      if (!todo.length) return;
      const [cid, c] = todo[Math.floor(Math.random() * todo.length)];
      const said = await checkKey(cid, c.publicKey, { prio: 2, wait: 120000 });
      if (said === 'bad' || (said === 'missing' && await fetchIdentity(cid))) warnFalseKey(cid);
    };
    const logTimer = setInterval(() => watchLog().catch(() => {}), 60 * 1000);

    registerPushToken().catch(() => {});
    const unwatchTokens = watchPushTokens();

    // CallKit / VoIP push -> call session. Pending calls cover pushes that
    // arrived (and were possibly answered) before JS was running.
    const unsubs = [
      CallKit.on('voipPush', (e) => callSession.onVoipPush(e)),
      CallKit.on('answerCall', (e) => callSession.onKitAnswer(e || {})),
      CallKit.on('endCall', (e) => callSession.onKitEnd(e || {})),
      CallKit.on('muteCall', (e) => callSession.onKitMute(e || {})),
    ];
    callSession.syncPendingKitCalls().catch(() => {});

    prefetchTurnCredentials();
    receiptsInFront(AppState.currentState === 'active');
    ws.sendPresence(AppState.currentState === 'active');
    setPresenceForeground(AppState.currentState === 'active');
    const appStateListener = AppState.addEventListener('change', (nextState) => {
      // 'inactive' (Control Centre, a call banner) is not leaving the app.
      if (nextState === 'active' || nextState === 'background') { setPresenceForeground(nextState === 'active'); setHere(nextState === 'active'); setPairHere(nextState === 'active'); }
      // Back in the app: the old socket may have died while iOS had us
      // suspended — reconnect at once instead of waiting for a ping timeout.
      if (nextState === 'active') { ws.resume(); prefetchTurnCredentials(); }
      if (nextState !== 'inactive') { ws.sendPresence(nextState === 'active'); receiptsInFront(nextState === 'active'); } else ws.notInFront();
      callSession.onAppStateChange(nextState);
      if (nextState === 'active') {
        callSession.syncPendingKitCalls().catch(() => {});
      }
    });

    return () => {
      clearInterval(outboxTimer);
      clearInterval(mediaSweepTimer);
      clearInterval(silentTimer);
      stopDaily();
      clearInterval(logTimer);
      ws.disconnect();
      appStateListener.remove();
      unwatchTokens();
      unsubs.forEach((u) => { try { u(); } catch (e) {} });
      ws.onActivity = null;
    };
  }, [state.myId, state.myKeys]);

  // Someone was removed from a group while we are in a call with it.
  useEffect(() => { callSession.groupsChanged(); }, [state.groups]);

  // Messages without internet, to people nearby. Off until turned on.
  useEffect(() => {
    nearby.setOn(!!state.myId && state.settings?.nearby === true);
  }, [state.myId, state.settings?.nearby]);

  // A wipe made without internet: tell the server as soon as we can.
  useEffect(() => {
    const flush = () => { if (pendingDeletes()) flushPendingDeletes(); };
    flush();
    const iv = setInterval(flush, 60000);
    const sub = AppState.addEventListener('change', (st) => { if (st === 'active') flush(); });
    return () => { clearInterval(iv); sub.remove(); };
  }, []);

  // AUTO-WIPE: if the app hasn't been opened for the chosen period, delete the
  // identity and everything with it. Checked BEFORE recording this launch
  // (it used to record "now" first, so it could never fire), then activity is
  // refreshed while the app is open.
  useEffect(() => {
    if (!state.myId) return;
    const autoDeleteDays = state.settings?.autoDeleteDays || 0;
    // Also when the app comes back after iOS kept it suspended for days, and
    // when a call wakes it. Being woken is not use: only an open app counts.
    const wipeIfUnused = () => {
      if (!unusedTooLong(ls('lastActivity'), autoDeleteDays)) return false;
      wipeEverything(actions, { myId: state.myId, myKeys: stateRef.current.myKeys }, 'auto');
      return true;
    };
    if (wipeIfUnused()) return;
    const mark = () => ls('lastActivity', Date.now());
    if (AppState.currentState === 'active' || !ls('lastActivity')) mark();
    const iv = setInterval(() => { if (AppState.currentState === 'active') mark(); }, 60000);
    const sub = AppState.addEventListener('change', (st) => { if (st === 'active' && !wipeIfUnused()) mark(); });
    return () => { clearInterval(iv); sub.remove(); };
  }, [state.myId, state.settings?.autoDeleteDays]);

  useEffect(() => {
    if (!state.myId) return;
    const timer = setInterval(() => {
      const { contacts, groups, myId } = stateRef.current;
      for (const [cid, c] of Object.entries(contacts || {})) {
        for (const m of c.messages || []) if (isExpired(m, myId, false)) actions.deleteMessage(cid, m.id);
      }
      for (const [gid, g] of Object.entries(groups || {})) {
        for (const m of g.messages || []) if (isExpired(m, myId, true) && !outbox.unsent(m.id)) actions.deleteGroupMessage(gid, m.id);
      }
    }, 10000);
    return () => clearInterval(timer);
  }, [state.myId]);

  useEffect(() => {
    if (!state.myId) return;
    const contacts = state.contacts || {};
    if (Object.keys(contacts).length > 0) {
      saveContacts(contacts);
    }
  }, [state.contacts]);

  useEffect(() => {
    if (!state.myId) return;
    const groups = state.groups || {};
    if (Object.keys(groups).length > 0) {
      saveGroups(groups);
    }
  }, [state.groups]);

  // Contact deleted or group left: erase the sessions nobody needs.
  const nContacts = Object.keys(state.contacts || {}).length;
  const nGroups = Object.keys(state.groups || {}).length;
  useEffect(() => {
    if (!state.myId) return undefined;
    const t = setTimeout(() => {
      const st = stateRef.current;
      if (!st.myId) return;
      const keep = (id) => !!(st.contacts || {})[id] || sharesGroup(id);
      sweepRatchets(keep);
      sweepBundles(keep);
      board.sweep(keep);
      pairLine.sweep(keep);
      sweepWays(keep);
      sweepProofs((id) => id === st.myId || keep(id));
    }, 5000);
    lookAtGates();
    return () => clearTimeout(t);
  }, [nContacts, nGroups, state.myId]);

  useEffect(() => {
    if (!state.myId) return;
    const settings = state.settings;
    if (settings) {
      ls('settings', settings);
    }
  }, [state.settings]);

  useEffect(() => {
    if (!state.myId) return;
    ls('pinnedChats', state.pinnedChats || []);
  }, [state.pinnedChats]);

  // Blocking someone makes a new delivery key: the blocked person can no
  // longer send to us freely (contacts get the new key with our next message;
  // until then their packets cost them a ticket each).
  useEffect(() => {
    if (!state.myId || !state.myKeys) return;
    const cs = state.contacts || {};
    const blocked = Object.keys(cs).filter((id) => cs[id] && cs[id].blocked).sort();
    const before = Array.isArray(ls('dkBlocked')) ? ls('dkBlocked') : null;
    if (before && blocked.join(',') === before.join(',')) return;
    ls('dkBlocked', blocked);
    if (!before || !blocked.some((id) => !before.includes(id))) return;
    rotateDeliveryKey();
    // Our gate knows us by another name from now on: they can't wake us any more.
    renameUs();
    tokensChanged();
    tellAll(true);
    publishDeliveryKey(state.myId, signWithIdentity)
      .catch((e) => blog('[dk] publish failed: ' + (e && e.message)));
  }, [state.contacts, state.myId, state.myKeys]);

  // Names for the lock screen: the native push handler matches a call's
  // caller hint against these (see callHintFor in messages.js). Runs after the
  // effect above, so a key changed by blocking is the one stored.
  const lastDir = useRef('');
  useEffect(() => {
    if (!state.myId) return;
    const cs = state.contacts || {};
    const ids = {};
    for (const id of Object.keys(cs)) {
      const c = cs[id];
      if (!c || c.blocked || !c.publicKey) continue;
      ids[id] = String(c.name || c.alias || shortId(id)).slice(0, 64);
    }
    const json = JSON.stringify({ dk: myDeliveryKey(), ids });
    if (json === lastDir.current) return;
    lastDir.current = json;
    setCallerDirectory(json);
  }, [state.contacts, state.myId]);
}
