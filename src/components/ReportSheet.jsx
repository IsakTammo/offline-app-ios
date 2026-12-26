/**
 * ReportSheet — report a person (or the owner of a group) for spam or abuse.
 *
 * Works like Signal's: Offline is told which id was reported and nothing
 * else. No messages leave the phone, and the sheet says so. Opened from the
 * chat menu and from holding a chat in the list; `target` is { id, isGroup }.
 */
import React from 'react';
import { useApp } from '../state/store';
import { useToast } from './Toast';
import { Sheet } from './Dialog';
import { reportUser } from '../services/api';
import { signWithIdentity } from '../services/crypto';

/** Can this chat be reported? Not twice, and not a group we own ourselves. */
export function canReport(chat, isGroup, myId) {
  if (!chat || chat.reported) return false;
  return !isGroup || (!!chat.creator && chat.creator !== myId);
}

export default function ReportSheet({ target, onClose, onLeft }) {
  const { state, actions } = useApp();
  const toast = useToast();
  const { id, isGroup } = target || {};
  const chat = (isGroup ? state.groups : state.contacts)?.[id] || {};

  const report = async (andBlock) => {
    // Blocking works without internet and does not wait for the report.
    if (andBlock && !isGroup) actions.updateContact(id, { blocked: true });
    let sent = false;
    try {
      const res = await reportUser(state.myId, isGroup ? chat.creator : id, signWithIdentity);
      sent = !!(res && res.ok);
    } catch (e) { /* told below */ }
    if (!sent) {
      toast.show(andBlock && !isGroup ? 'Blocked. The report could not be sent, try again.' : 'The report could not be sent, try again.', { duration: 3500 });
      return;
    }
    if (isGroup && andBlock) {
      actions.removeGroup(id);
      toast.show('Reported and left group');
      onLeft?.();
      return;
    }
    if (isGroup) actions.updateGroup(id, { reported: true });
    else actions.updateContact(id, { reported: true });
    toast.show(andBlock ? 'Reported and blocked' : 'Reported');
  };

  const options = [{ label: 'Report', destructive: true, onPress: () => report(false) }];
  if (isGroup) options.push({ label: 'Report and leave', destructive: true, onPress: () => report(true) });
  else if (!chat.blocked) options.push({ label: 'Report and block', destructive: true, onPress: () => report(true) });

  return (
    <Sheet
      visible={!!target}
      title={isGroup ? 'Report this group?' : 'Report this person?'}
      message={`Offline will be notified that ${isGroup ? 'the owner of this group' : 'this person'} may be sending spam or abuse. Offline cannot see the content of any chats.`}
      options={options}
      onClose={onClose}
    />
  );
}
