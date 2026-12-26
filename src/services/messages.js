import { ls } from './storage';
import {
  encryptMessageDR,
  decryptMessageDR,
  encryptControl,
  decryptControl,
  sessionPeerKey,
  newMediaKey,
  boxSeal,
  boxOpen,
  encryptSealed2,
  decryptSealed2,
  makeCapsule,
  kemTag,
  isDummyMessage,
  sessionOpen,
  sessionWaitsOn,
  dropRatchet,
  verifyBundle, needsNoId,
  randomHex,
  DR_TAG,
  CTL_TAG,
  makeOneTimePrekeys,
} from './crypto';
import { ls as lsStore } from './storage';
import { b64, unb64 } from '../utils/helpers';
import outbox from './outbox';
import nearby from './nearby';
import { carry, headFor, isLong } from './long';
import { extraFor, sendToGroup, leave as leaveLine } from './groupLine';
import { afterThat, canLine, heardWay, introduce, introduced, metStranger, newPhone as newLines, phoneOf, sayHello, sendLine, strangerTo, unread, wayFor } from './pairLine';
import { gateOf, noteWay, readWay, wayTo } from './gates';
import { canWake } from './wake';
import { cardOf, ourCard, readCard, takeCard } from './cards';
import board from './board';
import { firstSighting } from './replay';
import { memberIds } from '../utils/known';
import { fetchIdentity, fetchPrekey, publishAccess } from './api';
import mix, { MIXED, NOW } from './mix';
import { takeTicket, ticketWas } from './tickets';
import { checkKey, isProven, headForOthers, headFromOthers, proofFor, proofOf } from './keylog';
import { sha256 } from '@noble/hashes/sha256';
import { hmac } from '@noble/hashes/hmac';

const wsReady = (ws) => !!(ws && ws.isConnected);

/*
 * SEALED SENDER (SEALED2). Every packet, calls included, is sealed to the
 * recipient: our id and key are INSIDE the envelope, and the envelope can
 * only be made with our identity private key, so the recipient knows it is
 * really from us.
 *
 * It goes on the line between the two of us (pairLine.js), where the relay
 * does not see who it is for either, also the first time. Only what goes to an
 * older app is handed to the relay with the recipient's id on it (POST /send):
 * it sees who those are for, not our id and not our address. There is no other
 * way out. Nothing is ever sent unsealed.
 */
let sealCtx = { myId: null, getKey: null, getMyKeys: null, getState: null };
export function configureSealedSender(myId, getKey, getMyKeys, getState) {
  sealCtx = { myId: myId || null, getKey: getKey || null, getMyKeys: getMyKeys || null, getState: getState || null };
}

/*
 * DELIVERY KEYS (like Signal's "sealed sender" access keys). Each of us has a
 * random key; the relay keeps only its hash. The anonymous POST /send needs
 * the RECIPIENT's key, so only people we have written to (who got our key
 * inside an encrypted message) can reach us freely. Everyone else pays with a
 * ticket (tickets.js), and gets a limited number of them, which stops ring and
 * queue spam. Blocking someone makes a new key, so they lose it.
 */
export function myDeliveryKey() {
  let dk = lsStore('dk');
  if (typeof dk !== 'string' || dk.length < 16) {
    const k = new Uint8Array(16);
    globalThis.crypto.getRandomValues(k);
    dk = b64(k);
    lsStore('dk', dk);
  }
  return dk;
}
export function rotateDeliveryKey() {
  lsStore('dk', null);
  return myDeliveryKey();
}
/** Tell the relay the hash of our current delivery key (once per key). */
export async function publishDeliveryKey(myId, sign) {
  const dk = myDeliveryKey();
  const tag = myId + '|' + dk;
  if (lsStore('dkPublished') === tag) return;
  const hashB64 = b64(sha256(new Uint8Array(unb64(dk))));
  await publishAccess(myId, hashB64, sign);
  lsStore('dkPublished', tag);
}
function peerDks() {
  const v = lsStore('peerDk');
  return v && typeof v === 'object' ? v : {};
}
export function rememberPeerDk(id, dk) {
  if (!id || !dk) return;
  const all = peerDks();
  if (all[id] === dk) return;
  all[id] = dk;
  lsStore('peerDk', all);
}
/*
 * CALLER HINT for the lock screen. The wake-up push can't say who is calling:
 * neither the relay nor the gate knows. So the ringing offer carries a one-time
 * tag: HMAC(recipient's delivery key, our id | nonce). Only the recipient's
 * phone, which knows its own delivery key, can match it to one of its contacts
 * and show the name at once. It is another one for every call.
 * The nonce also says where the offer is on our line (see findCall).
 */
function hintTag(dk, id, nonce, group) {
  const idBytes = new TextEncoder().encode((group ? 'group|' : '') + id + '|');
  const msg = new Uint8Array(idBytes.length + nonce.length);
  msg.set(idBytes, 0); msg.set(nonce, idBytes.length);
  return b64(hmac(sha256, new Uint8Array(unb64(dk)), msg).slice(0, 16));
}
export function callHintFor(myId, peerId, nonce = globalThis.crypto.getRandomValues(new Uint8Array(12)), group = false) {
  const dk = peerDks()[peerId];
  if (!dk || !myId) return '';
  try { return b64(nonce) + '.' + hintTag(dk, myId, nonce, group); } catch (e) { return ''; }
}
/** Who it was that made us ring: { id, nonce }, or null. */
export function callerOf(hint) {
  const [nonce, tag] = String(hint || '').split('.');
  if (!nonce || !tag) return null;
  const { contacts = {}, groups = {} } = appState();
  const bytes = new Uint8Array(unb64(nonce)), dk = myDeliveryKey();
  const members = Object.values(groups).filter((g) => g && !g.kicked).flatMap((g) => memberIds(g.members));
  for (const id of new Set([...Object.keys(contacts), ...members])) {
    if (hintTag(dk, id, bytes, false) === tag || hintTag(dk, id, bytes, true) === tag) return { id, nonce: bytes };
  }
  return null;
}
/** The key that lets us send to this person without saying who we are, or null. */
export const deliveryKeyOf = (id) => peerDks()[id] || null;
export function forgetPeerDk(id, dk) {
  const all = peerDks();
  if (all[id] !== dk) return;
  delete all[id];
  lsStore('peerDk', all);
}

/*
 * Keys of people who are not saved contacts (group members we never added,
 * someone who wrote first): looked up once from the relay and kept here, so
 * a message to them is never dropped for want of a key.
 */
const knownKeys = new Map();
export function learnKey(id, pub) {
  if (id && typeof pub === 'string' && pub) knownKeys.set(id, pub);
}
/** Is this the key we know them by, or if there is none, one that is proven to be theirs? */
export function trusts(id, pub) {
  const k = (sealCtx.getKey ? sealCtx.getKey(id) : null) || knownKeys.get(id);
  return k ? k === pub : isProven(id, pub);
}
async function keyFor(id, hint) {
  if (hint) return hint;
  const k = sealCtx.getKey ? sealCtx.getKey(id) : null;
  if (k) return k;
  if (knownKeys.has(id)) return knownKeys.get(id);
  const s = lsStore('cb:' + id);
  if (s && s.pub && isProven(id, s.pub)) { knownKeys.set(id, s.pub); return s.pub; }
  for (let i = 0; i < 4; i++) {
    const info = await fetchIdentity(id);
    // The server alone is not believed: the key log must have it too.
    const said = info && typeof info.identity_key === 'string' && info.identity_key ? await checkKey(id, info.identity_key) : 'later';
    if (said === 'bad' || said === 'missing') return null;
    if (said === 'ok') {
      knownKeys.set(id, info.identity_key);
      rememberBundle(id, info.identity_key, info);
      return info.identity_key;
    }
    if (i < 3) await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
  }
  return null;
}

/**
 * Someone we have never heard of has written to us. Is that key theirs? card:
 * what they sent along about themselves, undefined if we have not looked yet.
 * Resolves true, false, or 'card': look at that first. The relay is only asked
 * about people with an older app, who send none.
 */
export async function trustNew(id, pub, card) {
  if (isProven(id, pub)) return true;
  if (!card) return 'card';
  const { said, info, once } = readCard(id, pub, card);
  if (said === 'bad') return false;
  if (said === 'ok') { if (info && rememberBundle(id, pub, info) && once) rememberOnce(id, pub, once); return true; }
  const asked = await fetchIdentity(id);
  if (!asked || asked.identity_key !== pub) return false;
  // "later" is let in, or a message would be lost. It is asked again before we
  // answer (toProve, see sendMessage).
  if (['bad', 'missing'].includes(await checkKey(id, pub, { wait: 5000 }))) return false;
  rememberBundle(id, pub, asked);
  return true;
}
/** Our card, for someone who has not heard from us yet. */
let noCard = 0;
const onceFor = new Map(); // the same for all we send them until they answer
async function cardFor(to) {
  if (board.knows(to) || board.old(to) || !gateOf(to) || !strangerTo(to)) return '';
  const { myId } = sealCtx, keys = sealCtx.getMyKeys ? sealCtx.getMyKeys() : null;
  // Only when we have just signed up: the witness has to see us first.
  if (!proofOf(myId) && keys && Date.now() - noCard > 600000) {
    await Promise.race([checkKey(myId, keys.pubB64), new Promise((r) => setTimeout(r, 5000))]);
    if (!proofOf(myId)) noCard = Date.now();
  }
  if (!onceFor.has(to)) onceFor.set(to, makeOneTimePrekeys(1)[0]);
  return ourCard(myId, onceFor.get(to));
}

/*
 * Every envelope is locked with the recipient's current ML-KEM prekey as well
 * (see SEALED2 in crypto.js). The packets of one call share one secret, so
 * call set-up stays fast; everything else gets a new one each time.
 */
const callCapsules = new Map(); // "call|id" -> { kem, cap, at }
const CAPSULE_MS = 10 * 60 * 1000;
function capsuleFor(to, kem, callKey) {
  if (!callKey) return makeCapsule(kem);
  const k = callKey + '|' + to;
  const have = callCapsules.get(k);
  if (have && have.kem === kem && Date.now() - have.at < CAPSULE_MS) return have.cap;
  const cap = makeCapsule(kem);
  callCapsules.delete(k);
  callCapsules.set(k, { kem, cap, at: Date.now() });
  if (callCapsules.size > 120) callCapsules.delete(callCapsules.keys().next().value);
  return cap;
}

/** Our signed prekeys are on the server now (called after publishing). */
export function notePublished(bundle, keysTs, keysSig) {
  lsStore('myBundle', { ...bundle, keys_ts: keysTs, keys_sig: keysSig });
  lsStore('sealTag', kemTag(bundle.kem));
}

/**
 * A packet from someone says which ML-KEM key they have now. calm: it is the
 * phone we know. Then it is only the weekly change, the old key works for a
 * month, and they send us the new one themselves (sendWay). Asking the relay
 * would tell it that somebody here writes to them.
 */
const CALM_MS = 86400 * 1000;
function notePeerKeys(id, pub, tag, ts, calm, old) {
  const slot = bundleSlot(id, pub);
  if (tag && !old && slot.heard !== tag) { slot.heard = tag; if (slot.bundle) keepSlot(id, slot); }
  if (slot.bundle) {
    if (!tag || ts * 1000 < slot.at - 300000) return; // sent before we last asked
    if (kemTag(slot.bundle.kem) === tag) {
      if (Date.now() - ts * 1000 < 120000) { slot.at = Date.now(); slot.stale = false; }
      return;
    }
    // Not the one we know: a new phone or the weekly change. Ask once.
    if (slot.asked && slot.asked.tag === tag && Date.now() - slot.asked.at < CALL_BUNDLE_MS) return;
    if (calm) {
      if (!slot.other || slot.other.tag !== tag) slot.other = { tag, until: Date.now() + CALM_MS * (1 + Math.random()) };
      if (Date.now() < slot.other.until) return;
    }
    slot.asked = { tag, at: Date.now() };
    slot.stale = true;
  }
  peerBundle(id, pub, CTL_BUNDLE_MS, true).catch(() => {});
}

async function seal(obj, recipientPub, { retry = false, callKey = null } = {}) {
  if (!sealCtx.myId) throw new Error('not signed in');
  // Ringing, or not confirmed the first time: they may have a new phone.
  const bundle = await peerBundle(obj.to_id, recipientPub, ageFor(obj.to_id, obj.call_kind || retry), true);
  if (!bundle) throw new Error('no post-quantum key for this person yet');
  if (!board.old(obj.to_id) && canWake(obj.to_id)) sayHello(obj.to_id, bundle.spk); // if there is no line to them yet
  const card = await cardFor(obj.to_id);
  return encryptSealed2(
    sealCtx.myId, recipientPub, capsuleFor(obj.to_id, bundle.kem, callKey),
    card + obj.ciphertext, undefined, {
      once: !callKey, dk: myDeliveryKey(), tag: lsStore('sealTag'), log: headForOthers(), toId: obj.to_id,
      // Not for someone we blocked, who is in a group with us: they cannot wake us.
      way: ((appState().contacts || {})[obj.to_id] || {}).blocked ? '' : wayFor(obj.to_id),
      fill: !callKey && !obj.ephemeral && !obj.silent,
    },
  );
}

// Seconds between tries when the network or the server does not answer.
const PAUSES = [1, 2, 4, 8, 15, 30, 60];
// A phone that just woke may still hold a dead connection. A call packet that
// gets no reply is sent once more (a second copy is ignored by the recipient).
// Not the packet that makes the phone ring: that could ring twice, and the
// caller re-sends its offer without ringing anyway.
const CALL_WAITS_MS = [2500, 5000];

/**
 * Hand a sealed packet to the relay with their id on it. `prio` and `wait`: see
 * mix.request. `spare`: not worth a ticket. Resolves once the relay has it.
 */
async function post(obj, { prio = 0, wait = 20000, wanted = null, spare = false }) {
  const isCall = !!(obj.call_signal || obj.call_terminal || obj.call_kind);
  const hint = obj.call_kind ? callHintFor(sealCtx.myId, obj.to_id, undefined, obj.call_kind.startsWith('group')) : '';
  const waits = !isCall ? null : obj.call_kind ? [10000] : CALL_WAITS_MS;
  const tries = waits ? waits.length : obj.ephemeral ? 1 : PAUSES.length + 1;
  let ticket = null;
  let refused = 0;
  for (let i = 0; ;) {
    const access = peerDks()[obj.to_id];
    if (access) ticket = null;
    else if (spare) throw new Error('no delivery key');
    // eslint-disable-next-line no-await-in-loop
    else if (!ticket) ticket = await takeTicket(sealCtx.myId, isCall);
    let status = 0;
    try {
      // eslint-disable-next-line no-await-in-loop
      status = (await mix.request('POST', '/send', {
        to_id: obj.to_id, ciphertext: obj.ciphertext, ...(obj.ephemeral ? { ephemeral: true } : {}), ...(ticket ? { ticket } : { access }),
        ...(obj.silent ? { silent: true } : {}),
        // Call hints (no names, no sender): so the relay can ring the phone and
        // hold the call setup for a few seconds while it wakes.
        ...(obj.call_kind ? { call_kind: obj.call_kind } : {}),
        ...(hint ? { call_hint: hint } : {}),
        ...(obj.call_signal ? { call_signal: true } : {}),
        ...(obj.call_terminal ? { call_terminal: true } : {}),
      }, { cls: isCall ? NOW : MIXED, prio, wait: waits ? waits[i] : wait, wanted })).status;
    } catch (e) {
      if (e.code !== 'network') throw e;
      if (wanted && !wanted()) return;
    }
    if (ticket && (status === 200 || status === 403)) ticketWas(status === 200);
    if (status === 200) return;
    if (status === 401 || status === 403) {
      // They have a new delivery key, or the ticket was no good: once more.
      if (status === 401) forgetPeerDk(obj.to_id, access);
      ticket = null;
      if (++refused > 3) throw new Error('send ' + status);
      continue;
    }
    if (status && status !== 429 && status < 500) throw new Error('send ' + status);
    if (++i >= tries) throw new Error('send ' + (status || 'no answer'));
    // eslint-disable-next-line no-await-in-loop
    if (!waits) await new Promise((r) => setTimeout(r, PAUSES[i - 1] * (700 + 600 * Math.random())));
  }
}

const ON_LINE = 'line';
/**
 * A sealed packet on its way, over the relay and to phones nearby. ON_LINE once
 * the relay has it where they will find it, true if it has it under their id,
 * false if it does not have it.
 */
async function deliver(ws, sealed, { mark, near, retry, ...how } = {}) {
  // Phones nearby, over Bluetooth, if that is on (see nearby.js).
  if (near) nearby.offer(sealed.ciphertext, mark, { online: wsReady(ws), again: retry });
  if (how.nearOnly) return true;
  // Without internet that was all: the outbox comes back when we have it.
  if (retry && !wsReady(ws)) return false;
  const { to_id: to, call_kind: kind } = sealed;
  const going = sendLine(to, mark ? mark.id : null, sealed.ciphertext, {
    call: !!(sealed.call_signal || sealed.call_terminal || kind), kind, silent: retry || !!(sealed.ephemeral || sealed.silent),
    hint: (nonce) => callHintFor(sealCtx.myId, to, nonce, String(kind).startsWith('group')),
  });
  if (going) return (await going) ? ON_LINE : false;
  // Never with their id on it, unless they have an older app: the outbox comes back.
  if (!older(to)) return false;
  // They may have to answer with our key, before we have theirs. Also those who
  // have an older app: when they read this they may have updated it.
  if (!board.knows(to)) board.startBack(to);
  // What arrived over Bluetooth meanwhile need not go to the relay later.
  await post(sealed, { ...how, wanted: mark ? () => !outbox.wasAcked(mark.to, mark.id) : null });
  return true;
}

/**
 * Do they have an older app, that can only be written to with the id on it? What
 * they have signed says so, or they told us. That the relay does not say
 * where they are is no sign of that: it could keep it from us.
 */
export function older(id) {
  const slot = bundles[id] || lsStore('cb:' + id);
  return board.old(id) || (!gateOf(id) && !!slot && !!slot.bundle && !needsNoId(slot.bundle));
}
/**
 * What do they get: photos, videos and long messages the way older apps know
 * them? Also when we do not know which app they have, right after we have
 * updated ours: a new app can read both.
 */
export const oldWay = (id) => board.old(id) || !(gateOf(id) || board.reaches(id));
/** So find out first, if they are to get something that differs. */
const finding = {}; // id -> being asked
export function findApp(id, ms = 4000) {
  if (!oldWay(id) || older(id) || !mix.up) return Promise.resolve();
  if (!finding[id]) {
    finding[id] = keyFor(id).then((pub) => pub && peerBundle(id, pub, ageFor(id, false), true)).catch(() => {}).then(() => { delete finding[id]; });
  }
  return Promise.race([finding[id], new Promise((r) => setTimeout(r, ms))]);
}
/** They have just signed up, and the relay does not know yet where they are. */
const FIND_MS = [500, 1500, 4000];
async function findWay(id) {
  for (const ms of FIND_MS) {
    if (gateOf(id) || older(id)) return;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, ms));
    // eslint-disable-next-line no-await-in-loop
    if (!gateOf(id)) await fetchIdentity(id);
  }
}

async function sealAndSend(ws, obj, pubHint, how = {}) {
  const pub = await keyFor(obj.to_id, pubHint);
  if (!pub || !sealCtx.myId) throw new Error('no key for recipient'); // never send unsealed
  if (!gateOf(obj.to_id) && !obj.ephemeral && !how.nearOnly && await peerBundle(obj.to_id, pub, ageFor(obj.to_id, false), true)) await findWay(obj.to_id);
  const sealed = { ...obj, ciphertext: await seal(obj, pub, how) };
  // Messages and receipts, not calls, "typing", online status or video pieces.
  const live = obj.ephemeral || obj.silent || obj.call_signal || obj.call_terminal || obj.call_kind;
  return deliver(ws, sealed, {
    mark: how.mark || null, near: how.near === undefined ? how.retry || !live : how.near, retry: how.retry, prio: how.prio, wait: how.wait, spare: how.spare, nearOnly: how.nearOnly,
  });
}

function wsSend(ws, obj, pubHint, how = {}) {
  if (!obj) return Promise.resolve(false);
  // Calls are sealed too: the server sees who a call is for, never who is
  // calling. (Group names are not sent in the clear either.)
  const isCall = 'call_terminal' in obj || obj.call_signal || obj.call_kind;
  if (isCall && 'caller_label' in obj) { obj = { ...obj }; delete obj.caller_label; }
  return sealAndSend(ws, obj, pubHint, how).catch((e) => { console.warn('[send]', e && e.message); return false; });
}

/** Sealed send that resolves once the packet has left (for big uploads, one at a time). */
export async function sendSealedNow(ws, obj, pub) {
  await sealAndSend(ws, obj, pub);
}

/**
 * A control packet (see CT1 in crypto.js): receipts, typing, online status and
 * the like. Same size and same way out as a real message. `flags` are the
 * relay's: ephemeral (never queued), silent (no push). `opts.prio` and
 * `opts.wait`: how soon it leaves, and when it is no longer worth sending.
 */
export async function sendControl(ws, myKeys, id, pub, payload, flags = {}, opts = {}) {
  // Nothing that only matters now is worth a ticket.
  const spare = !!flags.ephemeral && !opts.near;
  if (spare && !canLine(id, true) && (gateOf(id) || !deliveryKeyOf(id))) return;
  const enc = await encryptControl(
    id, pub, typeof payload === 'string' ? payload : JSON.stringify(payload),
    () => controlBundle(id, pub, opts.fresh ? CALL_BUNDLE_MS : ageFor(id, false)),
  );
  wsSend(ws, { to_id: id, ciphertext: 'msg|' + myKeys.pubB64 + '|' + enc, ...flags }, pub, {
    near: opts.near, nearOnly: opts.nearOnly, spare, prio: opts.prio === undefined ? (spare ? 2 : 1) : opts.prio, wait: opts.wait || (spare ? 6000 : 30000),
  });
}

/**
 * A word on their line that changes nothing they see: where we are reached
 * now, and our new prekeys (see tellAll in wake.js). Wakes nobody. True when it
 * is there, or they would not find it: then it goes along with our next message.
 */
export async function sendWay(ws, id) {
  const keys = sealCtx.getMyKeys ? sealCtx.getMyKeys() : null;
  const c = (appState().contacts || {})[id], pub = (c && c.publicKey) || sessionPeerKey(id);
  if (!keys || !pub || (c && c.blocked) || !canLine(id, true)) return true;
  const enc = await encryptControl(id, pub, JSON.stringify({ type: 'way', keys: lsStore('myBundle') || undefined }), () => controlBundle(id, pub, ageFor(id, false)));
  return (await sealAndSend(ws, { to_id: id, ciphertext: 'msg|' + keys.pubB64 + '|' + enc, silent: true }, pub, { near: false })) === ON_LINE;
}

/*
 * Whoever has nothing of ours but our id writes to that. Our answer would tell
 * them how to do without. But somebody who only reads never answers, so we do
 * not wait for it.
 */
const WAY_MS = 1000, WAY_AGAIN_MS = 6 * 3600 * 1000;
const given = new Map(); // id -> when
function giveWay(ws, id) {
  if (board.knows(id) || Date.now() - (given.get(id) || 0) < WAY_AGAIN_MS) return;
  given.set(id, Date.now());
  setTimeout(async () => {
    if (!board.knows(id) && !await sendWay(ws, id).catch(() => false)) given.delete(id);
  }, WAY_MS);
}

/*
 * They write from another phone now. That one has nothing of what we gave them,
 * and what we knew of the old one is not true any more. Nobody else has to say
 * so, and whoever does it later is late (see otherPhone).
 */
function theyMoved(id) {
  given.delete(id);
  newLines(id);
  board.newPhone(id, true);
  outbox.newPhone(id);
}

/**
 * Open a SEALED2 envelope addressed to us. resolveSender(id, pub) decides
 * whether pub is the key we trust for id. Returns the packet with the
 * AUTHENTICATED sender (from_id, senderPub) and send time, or null for
 * anything else: unsealed packets, old SEALED1 packets and forgeries are
 * all dropped. The server's from_id is never used.
 */
export async function unsealPacket(msg, myKeys, resolveSender) {
  if (!msg || typeof msg.ciphertext !== 'string' || !msg.ciphertext.startsWith('SEALED2\n') || !myKeys) return null;
  try {
    const o = await decryptSealed2(msg.ciphertext, resolveSender, takeCard);
    const now = Date.now() / 1000;
    if (o.ts > now + 300) return null; // from the future: not trusted
    if (o.senderId === sealCtx.myId) return null;
    const way = readWay(o.way), phone = way ? phoneOf(o.senderId, way, o.ts) : 'same';
    if (phone === 'new' && msg.waited === false && unread(o.senderId)) { afterThat(o.senderId, msg); return null; }
    learnKey(o.senderId, o.senderPubB64);
    if (phone === 'new') theyMoved(o.senderId);
    if (o.deliveryKey && phone !== 'old') rememberPeerDk(o.senderId, o.deliveryKey);
    if (phone !== 'old') board.noteKeys(o.senderId, o.marks, o.ts);
    let calm = false;
    if (way) { noteWay(o.senderId, way, o.ts); calm = heardWay(o.senderId, way, o.ts); }
    if (msg.via) metStranger(msg.via, o.senderId);
    notePeerKeys(o.senderId, o.senderPubB64, o.keyTag, o.ts, calm, phone === 'old');
    // Have they been shown the same key log as we? (Not in the middle of a call.)
    if (o.logHead && !msg.call_signal && !msg.call_kind && !msg.call_terminal) headFromOthers(o.senderId, o.logHead).catch(() => {});
    return { ...msg, from_id: o.senderId, senderPub: o.senderPubB64, sealedTs: o.ts, envId: o.envId, ciphertext: o.payload, sealed: true };
  } catch (e) {
    if (e && e.code === 'OLD_KEY') board.sayNewPhone(myKeys.pubB64, true); // to the phone we had before
    return null;
  }
}

export function saveContacts(contacts) {
  if (contacts) ls('contacts', contacts);
}

export function saveGroups(groups) {
  ls('groups', groups);
}

// Double Ratchet encryption advances shared per-contact state; two encrypts
// interleaving across awaits (a send and a resend) would corrupt it. Run every
// DR encrypt one at a time.
let drChain = Promise.resolve();
function serialDR(fn) {
  const p = drChain.then(fn, fn);
  drChain = p.catch(() => {});
  return p;
}

// PQXDH needs the peer's SIGNED prekey bundle (and, when the server has one,
// a one-time prekey) before a session opens. The bundle signature is checked
// against the identity key we already trust for that contact, so the server
// cannot hand out keys of its own.
const bundleLookupAt = {};
const opkAhead = {}; // id -> { p, at }: asked for while we still look up the key
const lookAhead = {}; // id -> their prekeys are on the way
const AHEAD_MS = 10 * 60 * 1000;
function prekeyAhead(id) {
  if (!older(id)) return; // see takePrekey
  if (!opkAhead[id] || Date.now() - opkAhead[id].at > AHEAD_MS) opkAhead[id] = { p: fetchPrekey(id).catch(() => null), at: Date.now() };
}
/*
 * One that is used once: they sent us one themselves (cards.js), or they have an
 * older app. Else there is none. The relay would have to hand it out, to somebody
 * who asks for this person: it would know that a first message to them follows.
 * So that one is protected by their signed prekeys, X25519 and ML-KEM, which are
 * new every week and gone after five, until they answer.
 */
function takePrekey(id, pub) {
  const slot = bundleSlot(id, pub), given = slot.once;
  if (given) { slot.once = null; keepSlot(id, slot); return Promise.resolve({ prekey_id: given.id, prekey: given.key }); }
  if (!older(id)) return Promise.resolve(null);
  const a = opkAhead[id];
  delete opkAhead[id];
  return a && Date.now() - a.at < AHEAD_MS ? a.p.then((k) => k || fetchPrekey(id)) : fetchPrekey(id);
}

/**
 * A chat is opened with someone we have no session with yet. What the first
 * message needs is fetched now, so it goes at once when it is written.
 */
export function readyFor(id, contact) {
  if (!contact || !contact.publicKey || contact.blocked || contact.opk || introduced(id) || sessionOpen(id, contact.publicKey) || bundleSlot(id, contact.publicKey).once) return;
  prekeyAhead(id);
  const slot = bundleSlot(id, contact.publicKey);
  if (slot.bundle && !slot.stale && Date.now() - slot.at < AHEAD_MS) return;
  lookAhead[id] = fetchIdentity(id).then((info) => {
    if (info && info.identity_key === contact.publicKey) rememberBundle(id, contact.publicKey, info);
  }).catch(() => {}).then(() => { delete lookAhead[id]; });
}
/** Resolves true when we have none and got no answer: the relay cannot be reached right now. */
export async function ensureBundle(contactId, contacts) {
  const c = contacts[contactId];
  if (!c || !c.publicKey) return;
  if (lookAhead[contactId]) await lookAhead[contactId];
  // They told us they have new keys (see notePeerKeys): the saved ones won't do.
  const slot = bundleSlot(contactId, c.publicKey);
  if (sessionOpen(contactId, c.publicKey)) {
    // A new phone can't open what we began with the old one and got no answer to.
    const to = sessionWaitsOn(contactId);
    if (!to || !(slot.stale || (slot.bundle && kemTag(slot.bundle.kem) !== to))) return;
  }
  const known = slot.bundle && !slot.stale && sessionAge(slot.bundle) ? slot.bundle : null;
  const changed = !!c.bundle && (slot.stale || (!!known && known.kem !== c.bundle.kem));
  const fresh = !changed && c.bundle && Date.now() / 1000 - (c.bundle.ts || 0) < 6 * 86400;
  if (fresh && c.opk) return;
  if (!changed && bundleLookupAt[contactId] && Date.now() - bundleLookupAt[contactId] < 15000 && c.bundle) return;
  bundleLookupAt[contactId] = Date.now();
  let bundle = known || c.bundle || null;
  let opk = changed ? null : c.opk || null;
  // Not if we just did, or were introduced (cards.js).
  const intro = !!known && introduced(contactId);
  const justNow = known && (intro || Date.now() - slot.at < AHEAD_MS);
  if (justNow) bundle = known;
  const info = justNow ? null : await fetchIdentity(contactId);
  if (info && info.identity_key === c.publicKey) {
    const b = rememberBundle(contactId, c.publicKey, info);
    if (b) bundle = b;
  }
  const p = opk || intro ? null : await takePrekey(contactId, c.publicKey); // it has to be known by now what app they have
  if (!opk && p && p.prekey_id && p.prekey && unb64(p.prekey).length === 32) opk = { id: p.prekey_id, key: p.prekey };
  const { opk: _old, ...rest } = c;
  contacts[contactId] = { ...rest, ...(bundle ? { bundle } : {}), ...(opk ? { opk } : {}) };
  return !bundle && info === undefined;
}

/*
 * Signed prekeys for the envelope around every packet, for control packets
 * where there is no session, and for calls.
 * A call asks the server again (they may have a new phone since last time);
 * the lookup starts as soon as you press call, so it costs no time.
 */
const CTL_BUNDLE_MS = 6 * 86400 * 1000;
const CALL_BUNDLE_MS = 10 * 60 * 1000;
const BUNDLE_WAIT_MS = 1500;
const NEW_KEYS_WAIT_MS = 10000;
const bundles = {}; // id -> { pub, bundle, at, failedAt, p, since, stale, asked, heard: whose keys the phone has that we last heard from }
/** Who we have a line to tells us about new keys, and we are told of a new phone: no need to ask the relay about them. */
const ageFor = (id, urgent) => (canLine(id, true) ? Infinity : urgent ? CALL_BUNDLE_MS : CTL_BUNDLE_MS);
const sessionAge = (b) => Date.now() / 1000 - (b.ts || 0) < 30 * 86400;

function bundleSlot(id, pub) {
  if (!bundles[id] || bundles[id].pub !== pub) {
    const s = lsStore('cb:' + id);
    bundles[id] = s && s.pub === pub && s.bundle ? { ...s } : { pub, bundle: null, at: 0 };
  }
  return bundles[id];
}

const keepSlot = (id, { pub, bundle, sig, at, once, heard }) => lsStore('cb:' + id, { pub, bundle, sig, at, ...(once ? { once } : {}), ...(heard ? { heard } : {}) });
/** A one-time prekey that they sent us themselves. */
function rememberOnce(id, pub, once) { const slot = bundleSlot(id, pub); slot.once = once; keepSlot(id, slot); }

/** Remember what the server said about someone (after checking the signature). */
export function rememberBundle(id, pub, info) {
  if (!info || info.identity_key !== pub) return null;
  const b = verifyBundle(pub, id, info, true);
  if (!b) return null;
  const slot = bundleSlot(id, pub);
  // Never back to an older one, unless they say themselves that they have it.
  const older = slot.bundle && (slot.bundle.ts || 0) > b.ts && ![slot.asked, slot.other].some((x) => x && x.tag === kemTag(b.kem));
  if (older) { slot.at = Date.now(); slot.stale = false; return sessionAge(slot.bundle) ? slot.bundle : null; }
  if (slot.bundle && slot.bundle.kem !== b.kem) slot.once = null;
  slot.bundle = b;
  slot.sig = info.keys_sig;
  slot.at = Date.now();
  slot.stale = false;
  keepSlot(id, slot);
  const ids = lsStore('cbIds') || [];
  if (!ids.includes(id)) lsStore('cbIds', [...ids, id]);
  return sessionAge(b) ? b : null;
}

/** After a wipe: nothing in memory may come back. */
export function clearBundles() {
  for (const id of Object.keys(bundles)) delete bundles[id];
  callCapsules.clear();
}

/**
 * Is this person on another phone now? Anyone could say so for them on the
 * board, but the keys of the new one are signed by them, and others than those
 * they told us about. null: the relay did not answer.
 */
export async function otherPhone(id, pub) {
  if (!id || !pub) return false;
  const slot = bundleSlot(id, pub), before = slot.bundle;
  const info = await fetchIdentity(id);
  if (!info) return null;
  const b = rememberBundle(id, pub, info);
  if (!b) return false;
  // We may have looked them up since: then we have the new ones already. Or they
  // have written to us from the new phone: then we know all of it.
  if (slot.heard) return kemTag(b.kem) !== slot.heard;
  return !!before && b.kem !== before.kem && b.ts > before.ts;
}

/**
 * We know that they have a new phone, and have begun again with it. To begin
 * once more, because somebody says so again, would lose what it answers.
 */
export function knowPhone(id, pub) {
  const slot = bundleSlot(id, pub);
  if (slot.bundle) { slot.heard = kemTag(slot.bundle.kem); keepSlot(id, slot); }
}

/** They reset, or are gone: ask the server again next time. */
export function forgetBundle(id) {
  delete bundles[id];
  if (lsStore('cb:' + id)) lsStore('cb:' + id, null);
}

/** Drop stored prekeys of people who are neither contacts nor in our groups. */
export function sweepBundles(keep) {
  const ids = lsStore('cbIds') || [];
  const left = ids.filter((id) => keep(id));
  if (left.length === ids.length) return;
  ids.filter((id) => !left.includes(id)).forEach(forgetBundle);
  lsStore('cbIds', left);
}

/** `sealing`: for an envelope any age will do; a session needs a recent one. */
async function peerBundle(id, pub, maxAgeMs, sealing = false) {
  const slot = bundleSlot(id, pub);
  const fits = (b) => (b && (sealing || sessionAge(b)) ? b : null);
  if (fits(slot.bundle) && !slot.stale && Date.now() - slot.at < maxAgeMs) return slot.bundle;
  const pause = maxAgeMs === CTL_BUNDLE_MS ? (sealing ? 5000 : 60000) : 0;
  if (!slot.p && !(slot.failedAt && Date.now() - slot.failedAt < pause)) {
    const asked = Date.now();
    slot.since = asked;
    slot.p = fetchIdentity(id)
      .then((info) => {
        rememberBundle(id, pub, info);
        const now = bundleSlot(id, pub);
        return now.at >= asked ? now.bundle : null;
      })
      .catch(() => null)
      .then((b) => { slot.p = null; slot.failedAt = b ? 0 : Date.now(); return b; });
  }
  // What we have from before still works for weeks, unless they changed phone.
  const c = (appState().contacts || {})[id];
  const usable = fits(slot.bundle) || fits(c && c.publicKey === pub ? c.bundle : null);
  if (!slot.p) return usable;
  if (!usable) return fits(await slot.p);
  // They said themselves that they have new keys: the old ones are no use.
  const most = slot.stale && slot.asked && maxAgeMs !== CALL_BUNDLE_MS ? NEW_KEYS_WAIT_MS : BUNDLE_WAIT_MS;
  const left = Math.max(0, most - (Date.now() - slot.since));
  return fits(await Promise.race([slot.p, new Promise((r) => setTimeout(() => r(null), left))])) || usable;
}
const controlBundle = (id, pub, maxAgeMs) => peerBundle(id, pub, maxAgeMs);

/** About to call someone: look up their current prekeys while the call is set up. */
export function prepareCall(id, pub) {
  if (id && pub) controlBundle(id, pub, ageFor(id, true)).catch(() => {});
}

/** Too long for a message of the usual size: it goes in pieces (long.js), if their app knows how. */
const inPieces = (to, payload) => isLong(payload) && !oldWay(to);

export function generateMessageId() {
  return Date.now().toString(36) + randomHex(6);
}

export async function sendMessage(ws, myKeys, myId, contactId, contacts, text, options = {}, saveContactsCb) {
  // Without a connection it is tried for a while, and after that by the outbox.
  const offline = !wsReady(ws);

  let contact = contacts[contactId];
  if (!contact || !contact.publicKey) {
    // Look the key up rather than fail (a contact created from an incoming
    // message by an earlier build may have been saved without it).
    const pub = await keyFor(contactId);
    if (pub) {
      contact = { ...(contact || { messages: [] }), publicKey: pub };
      contacts[contactId] = contact;
    }
  }
  if (!contact || !contact.publicKey) {
    throw new Error('Contact has no public key');
  }
  // The first thing we write to someone: is that key really theirs? Contacts
  // from before the key log are looked up in the background (useAppBoot).
  if (contact.toProve && !isProven(contactId, contact.publicKey)) {
    const r = await checkKey(contactId, contact.publicKey);
    if (r === 'later') throw new Error('their key could not be verified right now. Try again.');
    if (r !== 'ok') throw new Error('the server gives a false key for this person.');
  }
  const later = await ensureBundle(contactId, contacts);

  const msgId = generateMessageId();
  const ts = Date.now() / 1000;

  const payload = options.rawPayload || JSON.stringify({
    type: 'msg',
    text,
    id: msgId,
    ts,
    ...(options.replyTo ? { replyTo: options.replyTo } : {}),
    ...(options.disappear ? { disappear: options.disappear } : {}),
    ...(options.unlockAt ? { unlockAt: options.unlockAt } : {}),
  });

  // SECURITY: DR must succeed or fail loudly. Never downgrade to FS on the
  // send path — a silent fallback would create an encryption hole.
  let pid = msgId;
  if (options.rawPayload) { try { pid = JSON.parse(payload).id; } catch (e) { pid = null; } }
  if (pid && isLong(payload)) await findApp(contactId);
  const pieces = !!pid && inPieces(contactId, payload);
  const saved = saveContactsCb || (() => saveContacts(contacts));
  const result = {
    queued: offline || later,
    msg: { id: msgId, text, ts, sent: true, delivered: false, read: false, own: true, replyTo: options.replyTo || null, disappear: options.disappear || 0, unlockAt: options.unlockAt || 0 },
  };
  // The first one to somebody, and no connection: we don't have their keys to
  // encrypt it with. The outbox gets them and sends it as soon as there is one.
  if (later && pid) { outbox.addPending(contactId, pid, payload); outbox.freed(pid, new Set([contactId])); return result; }
  const encrypted = await serialDR(() => encryptMessageDR(contactId, pieces ? headFor(pid, payload) : payload, contacts, saved));

  // Keep it until the recipient's receipt proves it arrived (see outbox.js).
  if (pid) outbox.addPending(contactId, pid, payload);
  // Sealed (SEALED2) in wsSend.
  const packet = (enc) => ({ to_id: contactId, ciphertext: 'msg|' + myKeys.pubB64 + '|' + enc });
  const mark = pid ? { mark: { to: contactId, id: pid } } : {};
  firstCopy(contactId, pid, wsSend(ws, packet(encrypted), null, pieces ? { ...mark, near: false } : mark));
  if (pieces) {
    carry(pid, payload);
    // Phones nearby may be without internet: they get all of it at once.
    if (nearby.active()) {
      const whole = await serialDR(() => encryptMessageDR(contactId, payload, contacts, saved));
      wsSend(ws, packet(whole), null, { ...mark, nearOnly: true });
    }
  }

  return result;
}

// Types allowed in a control packet. Real content (text, voice, photos,
// videos, reactions, deletes) must come through the Double Ratchet.
const CTL_TYPES = new Set([
  'typing', 'stop-typing', 'delivered', 'read', 'key_reset', 'call', 'pres', 'vneed', 'way',
]);

// From someone we blocked: what they write in a group we share, nothing else.
const welcome = (type, group) => (type === 'long' ? !!group : type === 'gk' || type !== 'ginv' && (GROUP_TYPES.has(type) || ['delivered', 'read', 'key_reset'].includes(type)));
// What may come in pieces (long.js).
const LONG_TYPES = new Set(['msg', 'voice', 'video', 'reaction', 'del', 'delchat', 'notice']);
/** A long message has come: the same as what handleIncomingMessage gives, or null. */
export function openedLong(senderId, senderPub, message, contacts) {
  const c = contacts[senderId];
  if (!LONG_TYPES.has(message.type) && !GROUP_TYPES.has(message.type)) return null;
  if (c && c.publicKey && c.publicKey !== senderPub) return null;
  if (c && c.blocked && !welcome(message.type)) return null;
  if (!c || !c.publicKey) contacts[senderId] = { messages: [], ...c, publicKey: senderPub };
  return { ...message, senderId, senderPubB64: senderPub, viaDR: true };
}

/** What came to the whole group at once (groupLine.js): the same, or null. */
export function openedLine(gid, senderId, text) {
  const c = (appState().contacts || {})[senderId];
  const pub = (c && c.publicKey) || sessionPeerKey(senderId);
  let m = null;
  try { m = JSON.parse(text); } catch (e) {}
  if (!pub || !m || typeof m !== 'object') return null;
  if (m.type === 'long' ? !m.g : !GROUP_TYPES.has(m.type) || m.groupId !== gid) return null;
  return { ...m, gk: undefined, gc: undefined, senderId, senderPubB64: pub, viaDR: true };
}

/**
 * Something about pieces to one person, who need not be a contact: which are
 * missing, or that they are there now. No use to them when they are not here.
 */
export async function tell(ws, id, what) {
  const keys = sealCtx.getMyKeys ? sealCtx.getMyKeys() : null;
  const pub = keys && await keyFor(id);
  if (pub) await sendControl(ws, keys, id, pub, { type: 'vneed', ...what }, canLine(id, true) ? { silent: true } : { ephemeral: true });
}

/**
 * Decrypt one packet that unsealPacket has already authenticated
 * (msg.from_id / msg.senderPub come from inside the SEALED2 envelope).
 */
export async function handleIncomingMessage(msg, myKeys, contacts, myId, saveContactsCb) {
  if (!msg || !msg.sealed || !msg.ciphertext || !msg.from_id || !msg.senderPub) return null;
  const senderId = msg.from_id;
  const senderPub = msg.senderPub;
  const ciphertext = msg.ciphertext;

  // Inner header "<type>|<senderPub>|<payload>": the key must be the one the
  // envelope was sealed with.
  const parts = ciphertext.split('|');
  if (parts.length < 3 || !['msg', 'call', 'voice'].includes(parts[0])) return null;
  const outerType = parts[0];
  if (parts[1] !== senderPub) return null;
  // A Double Ratchet message has no '|' in it; group data may follow one.
  const isDR = parts[2].startsWith(DR_TAG + '\n');
  const encPayload = isDR ? parts[2] : parts.slice(2).join('|');
  const boxData = isDR ? parts[3] : null;

  // Blocked contacts: silently drop their messages (no delivery, no receipt).
  // In a group we share, their group messages still arrive.
  const blocked = !!(contacts[senderId] && contacts[senderId].blocked);
  if (blocked && !sharesGroup(senderId)) return null;

  // Someone who is not a contact must not be saved as one by the session.
  const stranger = !contacts[senderId];
  if (!contacts[senderId]) {
    contacts[senderId] = { publicKey: senderPub, messages: [] };
  } else if (!contacts[senderId].publicKey) {
    contacts[senderId] = { ...contacts[senderId], publicKey: senderPub };
  } else if (contacts[senderId].publicKey !== senderPub) {
    return null; // never accept a different key for a saved contact
  }

  const isCtl = encPayload.startsWith(CTL_TAG + '\n');
  if (!isDR && !isCtl) return null;
  // After a session reset, old Double Ratchet messages (a replay) are refused.
  const resetAt = contacts[senderId].resetAt || lsStore('rtReset:' + senderId) || 0;
  if (isDR && resetAt && msg.sealedTs < resetAt - 120) return null;
  // Every envelope is accepted once: a replay by the relay is dropped before
  // it can touch the session (and can't trigger a reset either).
  if (!firstSighting(msg.envId, msg.sealedTs, senderId, !stranger || sharesGroup(senderId))) return null;

  let plaintext;
  try {
    // Control packets don't touch the session, so they don't wait for it.
    plaintext = isCtl
      ? await decryptControl(senderId, senderPub, encPayload)
      : await serialDR(() => decryptMessageDR(
        senderId, encPayload, contacts,
        stranger ? null : saveContactsCb || (() => saveContacts(contacts)), msg.sealedTs,
      ));
  } catch (e) {
    console.warn('[msg] Decrypt failed:', e.message);
    if (e.code === 'STALE') return null;
    if (isDR) return { senderId, senderPubB64: senderPub, type: '__key_reset_needed__', sealedTs: msg.sealedTs };
    return null;
  }

  if (isDummyMessage(plaintext)) return null;

  let parsed;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    parsed = { type: 'msg', text: plaintext, ts: Date.now() / 1000 };
  }
  if (!parsed || typeof parsed !== 'object') return null;

  if (outerType === 'call' && !parsed.type) {
    parsed.type = 'call';
    if (parsed.sig && !parsed.signal) parsed.signal = parsed.sig;
  }
  if (isCtl && !CTL_TYPES.has(parsed.type)) return null;
  if (parsed.type === 'gbox') {
    try { parsed = openBox(parsed, boxData); } catch (e) { return null; }
  }
  if (blocked && !welcome(parsed.type, parsed.g)) return null;

  if ((parsed.type === 'call' || parsed.type === 'way') && parsed.keys && typeof parsed.keys === 'object') {
    rememberBundle(senderId, senderPub, { ...parsed.keys, identity_key: senderPub });
    delete parsed.keys;
  }
  if (parsed.type === 'way') return null; // the rest stood on the envelope

  // Nothing inside may claim to come from someone else.
  const { senderId: _ignored, senderPubB64: _ignored2, ...rest } = parsed;
  return {
    ...rest,
    senderId,
    senderPubB64: senderPub,
    sealedTs: msg.sealedTs,
    viaDR: isDR,
  };
}

export async function sendTypingIndicator(ws, myKeys, contactId, contacts, isTyping) {
  if (!wsReady(ws)) return; // stale "typing" is worse than none
  const contact = contacts[contactId];
  if (!contact?.publicKey) return;

  board.typing(contactId, isTyping);
}

export async function sendKeyReset(ws, myKeys, contactId, contacts) {
  if (!wsReady(ws)) return;
  const contact = contacts[contactId];
  if (!contact?.publicKey) return;
  try {
    // The session is gone, so this one always brings its own handshake.
    await sendControl(ws, myKeys, contactId, contact.publicKey, { type: 'key_reset' }, {}, { fresh: true });
  } catch {}
}

/**
 * Send outbox entries once more, each freshly encrypted. What the relay has it
 * keeps for the recipient, so a copy of that wakes nobody. The recipient
 * de-duplicates by id and re-sends its receipt.
 */
const UNSEEN_MS = 45 * 60 * 1000;
export async function resendPending(ws, myKeys, contacts, entries, saveContactsCb) {
  if (!ws || !myKeys || !entries || !entries.length) return 0;
  let sent = 0;
  const groups = new Map(); // message -> { gid, tos }: of these nobody has got anything
  for (const e of entries) {
    if (inFlight.has(flight(e.to, e.id)) || inLine(e.to, e.id)) continue;
    const again = !!e.lined || e.sent !== false;
    if (again && !e.lined) {
      // The relay has it under their id. Someone who has not answered yet costs
      // a ticket each time.
      if (!deliveryKeyOf(e.to) && !canLine(e.to, true)) { outbox.markTried(e, false); continue; }
      const here = !board.knows(e.to) || board.alive(e.to) || nearby.linked();
      if (!here && Date.now() - e.last < UNSEEN_MS) continue;
    }
    if (e.gid) {
      const payload = outbox.groupPayload(e.id, oldWay(e.to));
      if (!payload) { outbox.ack(e.to, e.id); continue; }
      if (!again) {
        if (!groups.has(e.id)) groups.set(e.id, { gid: e.gid, tos: [] });
        groups.get(e.id).tos.push(e.to);
        outbox.markTried(e, false);
        continue;
      }
      try {
        await sendGroupCopy(ws, myKeys, e.to, e.id, payload, { again, prio: 1, extra: extraFor(e.gid, e.id, e.to) });
        sent += 1;
      } catch (err) {}
      outbox.markTried(e, false);
      continue;
    }
    const contact = contacts[e.to];
    if (!contact || !contact.publicKey || contact.blocked) { outbox.forget(e.to); continue; }
    try {
      // No answer from the relay. That is not a try: we would wait longer and longer.
      if (await ensureBundle(e.to, contacts)) { outbox.freed(e.id, new Set([e.to])); continue; }
      const pieces = inPieces(e.to, e.payload);
      const encrypted = await serialDR(() => encryptMessageDR(
        e.to, pieces ? headFor(e.id, e.payload) : e.payload, contacts, saveContactsCb || (() => saveContacts(contacts)),
      ));
      if (pieces) carry(e.id, e.payload);
      outbox.markTried(e, false);
      firstCopy(e.to, e.id, wsSend(ws, { to_id: e.to, ciphertext: 'msg|' + myKeys.pubB64 + '|' + encrypted, ...(again ? { ephemeral: true } : {}) },
        contact.publicKey, { retry: again, near: !pieces, prio: again ? 1 : 0, mark: { to: e.to, id: e.id } }));
      sent += 1;
    } catch (err) {
      outbox.markTried(e, false);
    }
  }
  for (const [id, { gid, tos }] of groups) { toGroup(ws, myKeys, gid, id, outbox.groupPayload(id), tos); sent += 1; }
  return sent;
}

/*
 * Receipts go on the board, which tells nobody who they are for. Someone with
 * an older app gets a packet with their id on it, and phones nearby get one too.
 *
 * Such a packet waits a random while: two seconds on average, eight at the
 * most, "delivered" 0.3 s on average, 1.2 at the most. Or the relay would see
 * that an answer always leaves the moment a message came. Not when we leave the
 * app, or were woken in the background: there is no time to spare there.
 */
const lateReceipts = new Set();
const JUST_LEFT_MS = 5000;
let inFront = false, leftAt = 0;
export function receiptsInFront(on) {
  if (inFront && !on) leftAt = Date.now();
  inFront = !!on;
  // At once, or whoever wrote it sends it again as a packet: we would get a
  // notification for what we have just read.
  if (!on) { for (const go of [...lateReceipts]) go(); setTimeout(() => board.flush(), 0); }
}
const receiptPause = (mean) => (!inFront ? null : new Promise((resolve) => {
  const go = () => { clearTimeout(t); lateReceipts.delete(go); resolve(); };
  const t = setTimeout(go, Math.min(mean * 4, -Math.log(1 - Math.random()) * mean));
  lateReceipts.add(go);
}));

const cameLately = []; // ids of messages
export async function sendReceipt(ws, myKeys, contactId, contacts, msgId, type = 'delivered') {
  const contact = contacts[contactId];
  if (!contact?.publicKey) return;

  // Only the first time: not when it waited below, and not for one that came twice.
  if (type === 'delivered' && !cameLately.includes(msgId)) {
    cameLately.push(msgId);
    if (cameLately.length > 100) cameLately.shift();
    if (ws && ws.came) ws.came();
  }
  // It came right after we left, so nobody has seen it. If we said that it is
  // here before they know that we are gone, there would be no notification.
  if (type === 'delivered' && !inFront && Date.now() - leftAt < JUST_LEFT_MS) {
    setTimeout(() => sendReceipt(ws, myKeys, contactId, contacts, msgId, type), JUST_LEFT_MS - (Date.now() - leftAt));
    return;
  }
  const pinned = board.receipt(contactId, type, msgId);
  giveWay(ws, contactId);
  if (pinned && !nearby.linked()) return;
  try {
    if (!pinned) await receiptPause(type === 'delivered' ? 300 : 2000);
    await sendControl(ws, myKeys, contactId, contact.publicKey, { type, id: msgId }, { ephemeral: true }, { near: true, nearOnly: pinned, prio: 1 });
  } catch (e) {
    // Receipts are best-effort
  }
}

// Tell a 1:1 peer that we just screenshotted / screen-recorded the chat, so
// both sides see the same "<id> took a screenshot of chat" system line. Goes
// like a message: if they are offline they see it when they come back.
export async function sendScreenshotNotice(ws, myKeys, myId, contactId, contacts, notice = 'screenshot', saveContactsCb) {
  if (!contacts[contactId]?.publicKey) return;
  const payload = JSON.stringify({ type: 'notice', id: 'n-' + generateMessageId(), notice, ts: Date.now() / 1000 });
  try {
    await sendMessage(ws, myKeys, myId, contactId, contacts, '', { rawPayload: payload }, saveContactsCb);
  } catch (e) { /* best-effort */ }
}

/**
 * "Delete for everyone". 1:1: an encrypted, outbox-backed request (so it
 * still lands if they are offline). Group: through the group channel.
 * Receivers only delete a message that the requester sent.
 */
export async function sendDeleteForEveryone(ws, myKeys, myId, contactId, contacts, msgId, saveContactsCb) {
  outbox.ack(contactId, msgId); // never resend the message being deleted
  const payload = JSON.stringify({ type: 'del', id: 'del-' + generateMessageId(), target: msgId, ts: Date.now() / 1000 });
  return sendMessage(ws, myKeys, myId, contactId, contacts, '', { rawPayload: payload }, saveContactsCb);
}

/** "Delete chat for both": the other side clears this conversation too. */
export async function sendDeleteChatForBoth(ws, myKeys, myId, contactId, contacts, saveContactsCb) {
  const payload = JSON.stringify({ type: 'delchat', id: 'delchat-' + generateMessageId(), ts: Date.now() / 1000 });
  return sendMessage(ws, myKeys, myId, contactId, contacts, '', { rawPayload: payload }, saveContactsCb);
}

// A reaction goes like a message, so someone who is offline still sees it when
// they come back. emoji '' removes ours; only the latest one counts.
export async function sendReaction(ws, myKeys, myId, contactId, contacts, msgId, emoji, saveContactsCb) {
  if (!contacts[contactId]?.publicKey) return;
  const prefix = 'r-' + msgId + '-';
  outbox.forgetPrefix(prefix);
  const payload = JSON.stringify({ type: 'reaction', id: prefix + generateMessageId(), target: msgId, emoji: emoji || '', ts: Date.now() / 1000 });
  try {
    await sendMessage(ws, myKeys, myId, contactId, contacts, '', { rawPayload: payload }, saveContactsCb);
  } catch (e) {
    // best-effort
  }
}

/*
 * GROUPS. There is no group key. Every group message goes to each member
 * through the Double Ratchet session we have with that member, exactly like a
 * 1:1 message (the way Signal first did groups): a new key for every message
 * and every member, forward secrecy, healing and post-quantum protection.
 * Someone who is removed simply gets nothing more, and an old message can't be
 * opened with anything the phones still hold.
 *
 * Members need not be contacts. Their session is kept by crypto.js under
 * their id; their identity key is looked up once and then pinned to it.
 *
 * Something big (a photo) is encrypted once with its own random key, and only
 * that key goes through the sessions; the sealed data follows in the same
 * packet, after the last '|'.
 */
export const GROUP_TYPES = new Set(['gmsg', 'gdel', 'greact', 'gnotice', 'ginv', 'gupd', 'gcards']);
const BOX_OVER = 4000; // characters; smaller payloads go straight in the ratchet

function appState() { return (sealCtx.getState && sealCtx.getState()) || {}; }

/** Is this person in a group with us (that we have not left)? */
export function sharesGroup(id) {
  const groups = appState().groups || {};
  return Object.keys(groups).some((g) => groups[g] && !groups[g].kicked && memberIds(groups[g].members).includes(id));
}

const peerInfo = {}; // people who are not contacts: { publicKey, bundle, opk }

async function sendSession(id) {
  const c = (appState().contacts || {})[id];
  if (c && c.publicKey) return { [id]: { ...c } };
  let pub = sessionPeerKey(id);
  if (!pub) pub = await keyFor(id);
  if (!pub) throw new Error('no key for member');
  if (!peerInfo[id] || peerInfo[id].publicKey !== pub) peerInfo[id] = { publicKey: pub };
  return { [id]: { ...peerInfo[id] } };
}

/**
 * A group is opened. What the first message to a member we have not written to
 * needs is fetched now: for fifty new people that takes a while.
 */
const readying = new Set();
export async function readyForGroup(groupId) {
  const group = (appState().groups || {})[groupId];
  if (!group || group.kicked || readying.has(groupId)) return;
  readying.add(groupId);
  try {
    const left = memberIds(group.members).filter((id) => id !== sealCtx.myId);
    const worker = async () => {
      while (left.length) {
        const id = left.shift();
        const known = sessionPeerKey(id);
        if (known && sessionOpen(id, known)) continue;
        // eslint-disable-next-line no-await-in-loop
        const pub = known || await keyFor(id);
        const c = (appState().contacts || {})[id];
        if (pub && !(c && c.opk) && !introduced(id)) prekeyAhead(id);
        // eslint-disable-next-line no-await-in-loop
        if (opkAhead[id]) await opkAhead[id].p;
      }
    };
    await Promise.all([worker(), worker(), worker()]);
  } catch (e) {} finally { readying.delete(groupId); }
}

// The way to members with an older app. The same box for all of them.
let box = null;
function boxFor(id, payload) {
  if (!box || box.of !== payload) {
    const k = newMediaKey();
    box = { of: payload, head: JSON.stringify({ type: 'gbox', id, k }), data: boxSeal(k, payload, 'gbox|' + id) };
  }
  return box;
}

function openBox(b, data) {
  const inner = JSON.parse(boxOpen(b.k, data, 'gbox|' + b.id));
  if (!inner || inner.id !== b.id || !GROUP_TYPES.has(inner.type)) throw new Error('bad group data');
  return inner;
}

const inFlight = new Set(); // "to|id|which phone of theirs" being sent right now
const flight = (to, id) => to + '|' + id + '|' + outbox.phoneNo(to);

const onRelay = (to, id, ok, tag) => {
  if (tag !== flight(to, id)) return; // to the phone they had before
  if (ok === ON_LINE) outbox.lined(id, new Set([to])); else if (ok) outbox.markSent(to, id);
};
/** Remember when the relay has it: until then a resend must be one it keeps. */
function firstCopy(to, id, sending) {
  if (!id) return;
  const tag = flight(to, id);
  inFlight.add(tag);
  sending.then((ok) => onRelay(to, id, ok, tag)).finally(() => inFlight.delete(tag));
}

// again: the relay has the first one, wake nobody. extra: what goes along
// (groupLine.js). nearOnly: for phones nearby.
async function sendGroupCopy(ws, myKeys, to, id, payload, { again = false, prio = 0, extra = null, nearOnly = false } = {}) {
  const tag = flight(to, id);
  if (inFlight.has(tag)) return;
  if (!nearOnly) inFlight.add(tag);
  let sending = null;
  try {
    const map = await sendSession(to);
    await ensureBundle(to, map);
    if (peerInfo[to]) { peerInfo[to] = { publicKey: map[to].publicKey, bundle: map[to].bundle }; }
    if (!nearOnly && isLong(payload)) await findApp(to);
    const pieces = !nearOnly && inPieces(to, payload);
    const inBox = !pieces && payload.length > BOX_OVER ? boxFor(id, payload) : null;
    let text = pieces ? headFor(id, payload, true) : inBox ? inBox.head : payload;
    if (extra) text = JSON.stringify({ ...JSON.parse(text), ...extra });
    const enc = await serialDR(() => encryptMessageDR(to, text, map, null));
    if (pieces) carry(id, payload);
    sending = sealAndSend(ws, {
      to_id: to,
      ciphertext: 'msg|' + myKeys.pubB64 + '|' + enc + (inBox ? '|' + inBox.data : ''),
      ...(again ? { ephemeral: true } : {}),
    }, map[to].publicKey, { retry: again, near: true, nearOnly, prio, mark: { to, id } });
    if (nearOnly) { await sending; return; }
    sending.then((ok) => onRelay(to, id, ok, tag), () => {}).then(() => inFlight.delete(tag));
    // A request that hangs must not hold up the other members.
    await Promise.race([sending, new Promise((r) => setTimeout(r, 15000))]);
  } finally {
    if (!sending) inFlight.delete(tag);
  }
}

/*
 * Copies of group messages, for members who cannot read the one that goes to
 * all of them (groupLine.js). They leave a few at a time, so whoever is there to
 * read it comes first.
 */
const copies = []; // { to, id, first, no, send, done }
const inLine = (to, id) => copies.some((c) => c.to === to && c.id === id);
let copyNo = 0;
let copying = 0;
const COPIES_AT_ONCE = 6, AT_ONCE = 4;
async function copyWorker() {
  copying += 1;
  while (copies.length) {
    const next = copies.reduce((a, b) => (b.first > a.first || (b.first === a.first && b.no < a.no) ? b : a));
    // One person gets them in the order they were written.
    const job = copies.find((c) => c.to === next.to);
    copies.splice(copies.indexOf(job), 1);
    try {
      // Not if they were removed meanwhile, or the message was deleted.
      // eslint-disable-next-line no-await-in-loop
      if (outbox.isGroupEntry(job.to, job.id)) await job.send();
    } catch (e) { console.warn('[group] copy not sent yet:', e && e.message); }
    job.done();
    // Let the screen breathe between members.
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, 0));
  }
  copying -= 1;
}

/** Who gets a group message first: online now, or wrote here lately. The rest in any order. */
function readersFirst(groupId, tos) {
  const { contacts = {}, groups = {} } = appState();
  const now = Date.now() / 1000;
  const wrote = {};
  for (const m of ((groups[groupId] && groups[groupId].messages) || []).slice(-100)) if (m.from) wrote[m.from] = m.ts || 0;
  const near = (id) => {
    const c = contacts[id];
    if ((c && c.online && c.presenceAt && now - c.presenceAt < 170) || board.alive(id)) return 2;
    return now - (wrote[id] || 0) < 600 ? 2 : now - (wrote[id] || 0) < 7 * 86400 ? 1 : 0;
  };
  return tos.map((id) => ({ id, first: near(id), any: Math.random() })).sort((a, b) => b.first - a.first || a.any - b.any);
}

/**
 * Send one group payload to `targets`. Returns once it is safely in the
 * outbox; the copies leave in the background, a few at a time. A member whose
 * copy fails or gets no receipt is tried again by the outbox.
 */
function groupFanOut(ws, myKeys, groupId, payloadObj, targets, old = false) {
  const { id, type } = payloadObj;
  const payload = JSON.stringify(payloadObj);
  const tos = [...new Set(targets)].filter((m) => m && m !== sealCtx.myId);
  outbox.addGroup(groupId, id, payload, tos, old);
  return toGroup(ws, myKeys, groupId, id, payload, tos, { old, last: type === 'gupd' });
}
function toGroup(ws, myKeys, groupId, id, payload, tos, { old = false, last = false } = {}) {
  const online = wsReady(ws), near = nearby.active();
  const pieces = isLong(payload);
  // One for everyone who can read it.
  const line = old || !online ? null : sendToGroup(groupId, id, pieces ? headFor(id, payload, true) : payload, tos, { last });
  const covers = line ? line.covers : new Set();
  if (covers.size) {
    outbox.hold(id, covers, 25000);
    if (pieces) carry(id, payload);
  }
  // Without a connection: all of them once we have it.
  if (!online) outbox.freed(id, new Set(tos));
  const copy = (to, first, how) => new Promise((done) => {
    // A message to one person, written meanwhile, goes before the long tail.
    copies.push({ to, id, first, no: copyNo += 1, done, send: () => sendGroupCopy(ws, myKeys, to, id, payload, how) });
  });
  const all = readersFirst(groupId, tos).flatMap((m, i) => {
    if (online && !covers.has(m.id)) return [copy(m.id, m.first, { prio: i < AT_ONCE ? 0 : 0.5, extra: line && line.extra(m.id) })];
    return near ? [copy(m.id, m.first, { nearOnly: true })] : []; // perhaps they have no internet
  });
  while (copying < Math.min(COPIES_AT_ONCE, copies.length)) copyWorker();
  return Promise.all(all);
}

/** Our chain to one member (groupLine.js), on the line to them. */
export async function sendChain(ws, myKeys, to, payload) {
  const map = await sendSession(to);
  await ensureBundle(to, map);
  if (peerInfo[to]) { peerInfo[to] = { publicKey: map[to].publicKey, bundle: map[to].bundle }; }
  const enc = await serialDR(() => encryptMessageDR(to, payload, map, null));
  await sealAndSend(ws, { to_id: to, ciphertext: 'msg|' + myKeys.pubB64 + '|' + enc, silent: true }, map[to].publicKey, { near: false });
}

/** Screenshot / recording notice to the whole group. */
export async function sendGroupScreenshotNotice(ws, myKeys, myId, groupId, group, notice = 'screenshot') {
  if (!group || !group.members) return;
  groupFanOut(ws, myKeys, groupId, {
    type: 'gnotice', id: 'gn-' + generateMessageId(), notice, groupId, ts: Date.now() / 1000,
  }, memberIds(group.members));
}

export async function sendGroupDelete(ws, myKeys, myId, groupId, group, msgId) {
  if (!group || !group.members) return;
  outbox.ack(null, msgId); // never resend the message being deleted
  groupFanOut(ws, myKeys, groupId, {
    type: 'gdel', id: 'gd-' + generateMessageId(), target: msgId, groupId, ts: Date.now() / 1000,
  }, memberIds(group.members));
}

export async function sendGroupReaction(ws, myKeys, myId, groupId, group, msgId, emoji) {
  if (!group || !group.members) return;
  const prefix = 'gr-' + msgId + '-';
  outbox.forgetPrefix(prefix); // only our latest reaction counts
  groupFanOut(ws, myKeys, groupId, {
    type: 'greact', id: prefix + generateMessageId(), target: msgId, emoji: emoji || '', groupId, ts: Date.now() / 1000,
  }, memberIds(group.members));
}

export async function sendGroupMessage(ws, myKeys, myId, groupId, group, text, options = {}) {
  if (!group || !group.members) throw new Error('Group has no members');
  const msgId = options.id || generateMessageId();
  const ts = Date.now() / 1000;
  groupFanOut(ws, myKeys, groupId, {
    ...(options.extra || {}),
    type: 'gmsg',
    text,
    id: msgId,
    ts,
    groupId,
    ...(options.replyTo ? { replyTo: options.replyTo } : {}),
    ...(options.image ? { image: options.image } : {}),
    ...(options.disappear ? { disappear: options.disappear } : {}),
    ...(options.unlockAt ? { unlockAt: options.unlockAt } : {}),
  }, options.to || memberIds(group.members), options.old);
  return {
    queued: false,
    msg: { id: msgId, text, ts, sent: true, own: true, disappear: options.disappear || 0, unlockAt: options.unlockAt || 0 },
  };
}

/**
 * Invite members to a group (name, members, owner). The id is stable per
 * group, so re-sending is harmless: the outbox keeps it until each member's
 * receipt arrives. `onlyTo` limits it to some members.
 */
export async function sendGroupInvite(ws, myKeys, contacts, group, onlyTo) {
  if (!group || !group.id) return;
  groupFanOut(ws, myKeys, group.id, {
    id: 'ginv-' + group.id,
    type: 'ginv',
    groupId: group.id,
    name: group.name,
    members: memberIds(group.members),
    creator: group.creator,
    ts: Date.now(),
  }, onlyTo ? memberIds(onlyTo) : memberIds(group.members));
  sendCards(ws, myKeys, group, onlyTo ? memberIds(onlyTo) : memberIds(group.members), memberIds(group.members));
}

/*
 * The members of a group need not know each other, and would all ask the relay
 * about each other when the first of them writes something. So whoever made the
 * group sends them the cards of the others (cards.js), and a secret of the
 * group: it says where they find the first word of each (pairLine.js).
 */
async function sendCards(ws, myKeys, group, to, about) {
  const tos = to.filter((id) => id !== sealCtx.myId && gateOf(id) && !board.old(id)), cards = {};
  if (!tos.length) return;
  for (const id of about) {
    if (id === sealCtx.myId || !tos.some((x) => x !== id)) continue;
    const c = (appState().contacts || {})[id], pub = (c && c.publicKey) || sessionPeerKey(id) || knownKeys.get(id);
    if (!pub) continue;
    // We know them from before there were cards. (Someone new had one, or was looked up.)
    /* eslint-disable no-await-in-loop */
    if (!proofOf(id)) await proofFor(id, pub);
    if (!bundleSlot(id, pub).sig) rememberBundle(id, pub, await fetchIdentity(id).catch(() => null));
    /* eslint-enable no-await-in-loop */
    const slot = bundleSlot(id, pub), one = cardOf(id, pub, slot.bundle && { ...slot.bundle, sig: slot.sig }, wayTo(id));
    if (one) cards[id] = one;
  }
  if (!Object.keys(cards).length) return;
  const all = lsStore('groupSeeds') || {};
  if (!all[group.id]) { all[group.id] = newMediaKey(); lsStore('groupSeeds', all); }
  const what = JSON.stringify(cards), of = b64(sha256(new TextEncoder().encode(what)).slice(0, 6)).replace(/[+/]/g, 'x');
  groupFanOut(ws, myKeys, group.id, { type: 'gcards', id: 'gcards-' + group.id + '-' + of, groupId: group.id, s: all[group.id], cards }, tos);
}
/** The cards of the others in our group have come. */
export function takeCards(group, { s, cards }) {
  const members = memberIds(group.members), contacts = appState().contacts || {};
  if (typeof s !== 'string' || unb64(s).length !== 32 || !cards || typeof cards !== 'object') return 0;
  lsStore('groupSeeds', { ...(lsStore('groupSeeds') || {}), [group.id]: s });
  let n = 0;
  for (const id of members) {
    if (id === sealCtx.myId) continue;
    introduce(id, s, false); // they may have got a card of ours, whatever we know of them
    const card = Object.prototype.hasOwnProperty.call(cards, id) ? cards[id] : null;
    const pub = card && typeof card === 'object' && typeof card.k === 'string' ? card.k : null;
    const have = (contacts[id] || {}).publicKey || sessionPeerKey(id);
    if (!pub || (have && have !== pub)) continue;
    const { said, info, way } = readCard(id, pub, card);
    if (said !== 'ok') continue;
    learnKey(id, pub);
    if (info) rememberBundle(id, pub, info);
    if (way) { noteWay(id, way, 1); introduce(id, s, true); } // whoever has a way was sent this too
    n += 1;
  }
  return n;
}

/**
 * Owner's change to a group: members added/removed, a new name or ownership
 * handed over. `change` = { kind: 'add'|'remove'|'owner'|'rename', target }.
 * A removed member gets the new member list too, so their app marks the group
 * as left.
 */
export async function sendGroupUpdate(ws, myKeys, contacts, group, recipients, change) {
  if (!group || !group.id) return;
  // Nothing that still waits for a removed member may reach them later.
  if (change && change.kind === 'remove') {
    outbox.forgetGroup(group.id, change.target);
    const { [group.id]: old, ...rest } = lsStore('groupSeeds') || {}; // they know that one
    if (old) lsStore('groupSeeds', rest);
  }
  groupFanOut(ws, myKeys, group.id, {
    id: 'gupd-' + group.id + '-' + generateMessageId(),
    type: 'gupd',
    groupId: group.id,
    name: group.name,
    members: memberIds(group.members),
    creator: group.creator,
    change,
    ts: Date.now(),
  }, memberIds(recipients));
  if (change && change.kind === 'add') sendCards(ws, myKeys, group, memberIds(recipients).filter((id) => id !== change.target), [change.target]);
}

// Groups we left ourselves. The others are not told, so their messages are
// confirmed (or they would be sent again and again) and thrown away.
export function noteLeftGroup(gid) {
  const l = (lsStore('leftGroups') || []).filter((x) => x !== gid);
  lsStore('leftGroups', [...l, gid].slice(-200));
  outbox.forgetGroup(gid);
  leaveLine(gid);
}
export function hasLeftGroup(gid) { return (lsStore('leftGroups') || []).includes(gid); }
export function rejoinedGroup(gid) {
  if (hasLeftGroup(gid)) lsStore('leftGroups', lsStore('leftGroups').filter((x) => x !== gid));
}

// ── Call signalling ─────────────────────────────────────────────────────────
// Wire format:
//   msg|<myPub>|CT1(JSON{ type:'call', sig, signal, data, senderId, ts })
// `data` is a JSON STRING:
//   offer  → {"sdp":{type,sdp},"withVideo":bool,"callId":..., group fields?}
//   answer → {type,sdp}      ice → RTCIceCandidate JSON
//   end / decline → callId string
// How it goes (see deliver). On the line to that person only their gate gets to
// know something: that it has to ring. To an older app the relay is told:
//   call_kind     on the ringing offer only → triggers the VoIP push / CallKit
//   call_signal   offer/answer/ice → relay replays them to a socket that
//                 connects a few seconds later (a phone woken by VoIP push)
//   call_terminal end/decline/... → never replayed onto a new call
//   ephemeral     everything except offer/answer/ice (never queued / pushed)
const TERMINAL_SIGNALS = ['end', 'hangup', 'decline', 'reject', 'busy', 'missed'];

function callPacket(myKeys, peerId, encrypted, signalType, opts = {}) {
  const sig = signalType === 'ice-candidate' ? 'ice' : signalType;
  const negotiation = sig === 'offer' || sig === 'answer' || sig === 'ice';
  const packet = {
    to_id: peerId,
    ciphertext: 'msg|' + myKeys.pubB64 + '|' + encrypted,
    ephemeral: !negotiation,
    call_signal: negotiation,
    call_terminal: TERMINAL_SIGNALS.includes(sig),
  };
  if (opts.callKind) packet.call_kind = opts.callKind;
  if (opts.callerLabel) packet.caller_label = opts.callerLabel;
  return packet;
}

// The ringing offer brings our signed prekeys: whoever answers from the lock
// screen needs no lookup first.
function ringKeys(opts) {
  const keys = opts.callKind ? lsStore('myBundle') : null;
  return keys ? { keys } : {};
}
function encryptCall(peerId, pub, payload, opts) {
  return encryptControl(peerId, pub, payload, () => controlBundle(peerId, pub, ageFor(peerId, true)),
    { call: true, ring: !!opts.callKind, live: !!opts.live });
}

function encodeCallData(data) {
  if (data == null) return '';
  return typeof data === 'string' ? data : JSON.stringify(data);
}

// Group call signals leave in the order they were made. A large offer takes
// longer to seal than the small signal after it, which used to overtake it.
// A camera offer (re) also waits until the ones before it have arrived: ahead
// of our answer it would be turned down, and our picture never seen.
const groupSignals = {}; // peerId -> the last one: { left, arrived }
const inTurn = (p) => (p ? Promise.race([p, new Promise((r) => setTimeout(r, 1500))]) : Promise.resolve());

export function sendGroupCallSignal(ws, myKeys, myId, peerId, contacts, signalType, data, groupId, members, opts = {}) {
  const contact = contacts[peerId];
  if (!contact?.publicKey || !myKeys) return;
  const sig = signalType === 'ice-candidate' ? 'ice' : signalType;
  const payload = JSON.stringify({
    type: 'call',
    sig,
    signal: sig,
    data: encodeCallData(data),
    senderId: myId,
    ts: Date.now(),
    isGroupCall: true,
    groupId,
    groupMembers: members,
    ...ringKeys(opts),
  });
  const sealed = encryptCall(peerId, contact.publicKey, payload, opts);
  const before = groupSignals[peerId] || {};
  let sending;
  const left = inTurn(data && data.re ? before.arrived : before.left)
    .then(() => sealed)
    .then((encrypted) => {
      sending = wsSend(ws, callPacket(myKeys, peerId, encrypted, sig, opts), contact.publicKey, { callKey: opts.callKey });
    }).catch((e) => console.warn('[gcall] Failed to send signal:', e));
  const mine = { left, arrived: left.then(() => Promise.all([before.arrived, sending])) };
  groupSignals[peerId] = mine;
  mine.arrived.then(() => { if (groupSignals[peerId] === mine) delete groupSignals[peerId]; });
}

export function sendCallSignal(ws, myKeys, myId, peerId, contacts, signalType, data, opts = {}) {
  const contact = contacts[peerId];
  if (!contact?.publicKey || !myKeys) return;
  const sig = signalType === 'ice-candidate' ? 'ice' : signalType === 'hangup' ? 'end' : signalType;
  const payload = JSON.stringify({
    type: 'call',
    sig,
    signal: sig,
    data: encodeCallData(data),
    senderId: myId,
    ts: Date.now(),
    ...ringKeys(opts),
  });
  encryptCall(peerId, contact.publicKey, payload, opts).then((encrypted) => {
    wsSend(ws, callPacket(myKeys, peerId, encrypted, sig, opts), contact.publicKey, { callKey: opts.callKey });
  }).catch((e) => console.warn('[call] Failed to send signal:', e));
}
