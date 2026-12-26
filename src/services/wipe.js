/**
 * wipe — delete this identity and everything stored with it.
 *
 * Used by Settings → Wipe identity and by the auto-wipe after inactivity.
 *
 * The server is told too (POST /delete-account). The request is signed before
 * the keys are erased and kept until the server has answered, so a wipe
 * without internet still deletes the account once the phone is online.
 */
import { postJson } from './api';
import mix, { relayTime } from './mix';
import { blog } from '../bootlog';
import { signWithIdentity, hasIdentity, wipeKeys } from './crypto';
import { ls, clearAll, newStorageKey } from './storage';
import { clearBundles } from './messages';
import outbox from './outbox';
import nearby from './nearby';
import { resetReplay } from './replay';
import board from './board';
import { reset as resetDrops } from './drops';
import { reset as resetLong } from './long';
import { reset as resetGroupLine } from './groupLine';
import { reset as resetPairLine } from './pairLine';
import { reset as resetLookup } from './lookup';
import { forgetUs, nameForRelay, reset as resetGates } from './gates';
import { reset as resetWaking } from './wake';
import { reset as resetNewPhone } from './newPhone';
import { gateBy } from './servers';
import { unb64 } from '../utils/helpers';
import { resetLog } from './keylog';
import callSession from './callSession';
import ws from './websocket';
import { wipeMedia } from './media';
import { setCallerDirectory } from '../native/CallKitModule';

const KEYS = ['pub', 'priv', 'kemPub', 'kemPriv', 'xPub', 'xPriv', 'pqPublished', 'prekeys2', 'tickets', 'dailyAt', 'askPhone', 'newPhoneSaid', 'doneWord', 'groupSeeds', 'log', 'logOk', 'logSeen', 'logOpen', 'logAlarm', 'keysPublished', 'keysTs', 'opkReset', 'seenEnv', 'seenBy', 'pinTries', 'myId', 'contacts',
  'groups', 'settings', 'pinnedChats', 'notes', 'lastActivity', 'blocked', 'vpending', 'vdone', 'dk', 'dkPublished', 'peerDk', 'dkBlocked', 'pushTokens', 'boardKnows', 'boardShown', 'boardBack', 'boardLog', 'boardNo', 'presTold',
  'gate', 'crowdMost', 'gateMet', 'ways', 'tellWay', 'inbox', 'wakebox', 'ourWay', 'signInAt', 'pairLine', 'groupHave', 'groupQuiet', 'groupPend', 'groupLies', 'groupGiven', 'longIn', 'longOut', 'myBundle', 'sealTag', 'stamps', 'stampsUsed', 'stampTest'];
const PENDING = 'pendingDelete';
const GATES = 'pendingForget'; // [[number of a gate, what to tell it]]

function signedRequest(who, scope) {
  if (!who || !who.myId || !hasIdentity()) return null;
  const known = ls('pushTokens') || {};
  // What the relay wakes this phone by: a name at our gate, or as before that the tokens.
  const tokens = ls('wakebox') ? [Array.from(unb64(nameForRelay()), (x) => x.toString(16).padStart(2, '0')).join('')]
    : [known.alert, known.voip].filter(Boolean);
  const ts = relayTime();
  const sig = signWithIdentity(['offline-delete-v1', who.myId, scope, tokens.join(','), ts].join('|'));
  return { user_id: who.myId, scope, tokens, ts, sig };
}

/** True when the server has handled the request (or no longer knows the id). */
async function sendDelete(req) {
  try {
    return (await postJson('/delete-account', req, { own: true, wait: 12000 })).ok === true;
  } catch (e) {
    return e.status === 404;
  }
}

let sending = null;

/** Auto-wipe: has the app been left unopened longer than the chosen days? */
export function unusedTooLong(lastActivity, days) {
  return days > 0 && !!lastActivity && (Date.now() - lastActivity) / 86400000 > days;
}

/** Our gate shall not wake this phone any more. */
async function tellGates() {
  for (const one of ls(GATES) || []) {
    const gate = gateBy(one[0]);
    try {
      // eslint-disable-next-line no-await-in-loop
      if (gate) await mix.tellGate(gate, one[1]);
      const left = (ls(GATES) || []).filter((x) => x[1].s !== one[1].s || x[0] !== one[0]);
      ls(GATES, left.length ? left : null);
    } catch (e) {}
  }
}

/** Is there something that a server has not been told yet? */
export const pendingDeletes = () => !!((ls(PENDING) || []).length || (ls(GATES) || []).length);
/** Send every stored deletion. Resolves true when none is left. */
export function flushPendingDeletes() {
  if (sending) return sending;
  sending = (async () => {
    const gates = tellGates();
    const tried = new Set();
    let req;
    // Re-read the list each time: a wipe may add to it while we are sending.
    while ((req = (ls(PENDING) || []).find((r) => !tried.has(r.sig)))) {
      const { sig, scope } = req;
      tried.add(sig);
      if (await sendDelete(req)) {
        const left = (ls(PENDING) || []).filter((r) => r.sig !== sig);
        ls(PENDING, left.length ? left : null);
        blog('[wipe] server confirmed (' + scope + ')');
      }
    }
    await gates;
    return !(ls(PENDING) || []).length;
  })().finally(() => { sending = null; });
  return sending;
}

/** The owner signed in to this id again: don't delete it after all. */
export function cancelPendingDelete(userId) {
  const left = (ls(PENDING) || []).filter((r) => r.user_id !== userId);
  ls(PENDING, left.length ? left : null);
}

/**
 * who = { myId, myKeys }. scope: 'account' deletes the id on the server for
 * good, 'phone' only forgets this phone, 'auto' deletes it unless another
 * phone still uses the id. Resolves true once the server has confirmed.
 */
export function wipeEverything(actions, who, scope) {
  let pending = ls(PENDING) || [], gates = ls(GATES) || [];
  try {
    const req = signedRequest(who, scope);
    if (req) pending = [...pending, req];
  } catch (e) { blog('[wipe] could not sign: ' + (e && e.message)); }
  try { if (ls('gate')) gates = [...gates, ...forgetUs()]; } catch (e) {}
  // The same for everybody, and says where the servers are that we have to tell.
  const servers = ls('gateList');
  // End any call and close the socket first so nothing writes the old
  // identity/chats back to storage while we clear it.
  try { callSession.hangup(); } catch (e) {}
  try { ws.disconnect(); } catch (e) {}
  try { clearBundles(); } catch (e) {}
  try { outbox.reset(); } catch (e) {}
  try { nearby.reset(); } catch (e) {}
  try { resetReplay(); } catch (e) {}
  try { board.reset(); resetDrops(); resetLong(); resetGroupLine(); resetPairLine(); resetWaking(); resetNewPhone(); resetGates(); resetLookup(); } catch (e) {}
  try { resetLog(); } catch (e) {}
  // Reset in-memory state too, or old chats reappear under a new identity.
  try { actions.resetState(); } catch (e) {}
  try { wipeMedia(); } catch (e) {}
  try { setCallerDirectory(''); } catch (e) {}
  try { clearAll(); } catch (e) {}
  wipeKeys();
  try { newStorageKey(); } catch (e) {}
  for (const k of KEYS) {
    try { ls(k, null); } catch (e) {}
  }
  if (pending.length) ls(PENDING, pending);
  if (gates.length) ls(GATES, gates);
  if (servers) ls('gateList', servers);
  return flushPendingDeletes();
}

export default { wipeEverything, flushPendingDeletes, cancelPendingDelete };
