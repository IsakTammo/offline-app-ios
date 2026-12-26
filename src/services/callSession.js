/**
 * callSession — the single owner of the active call.
 *
 * Screens (CallScreen / GroupCallScreen / IncomingCallBanner / ActiveCallBanner)
 * are views: they read `state.call` and the media streams published here, and
 * call the actions below. All signalling, WebRTC lifecycle, CallKit and tones
 * live here, so a call keeps working when its screen is minimised.
 *
 * state.call = {
 *   peerId, type:'audio'|'video', status:'calling'|'incoming'|'answering'|'connected'|'ended',
 *   dir:'in'|'out', callId, callUUID, callerId, signalData, isGroup, groupId,
 *   groupMembers, groupName, startedAt, connectedAt, endReason, minimized, kitMuted
 * }
 *
 * Wire format is the web app's (see messages.js sendCallSignal): offer data
 * {sdp, withVideo, callId, ...}, answer = description, ice = candidate,
 * end/decline = callId.
 */

import { AppState, Vibration } from 'react-native';
import { hapticsOn, tap } from './haptic';
import ws from './websocket';
import webrtc from './webrtc';
import groupWebrtc, { MAX_GROUP_PEERS } from './groupWebrtc';
import { SpeakerPicker } from './speaker';
import { sendCallSignal, sendGroupCallSignal, prepareCall, rememberBundle, callerOf, older } from './messages';
import { fetchIdentity } from './api';
import { checkKey } from './keylog';
import { NOW } from './mix';
import { findCall } from './pairLine';
import { randomHex } from './crypto';
import { CallKit, Tones, CameraZoom, generateUUID } from '../native/CallKitModule';
import { shortId } from '../utils/helpers';
import { groupPeople, knowsGroup, memberIds } from '../utils/known';
import { blog } from '../bootlog';
import { prefetchTurnCredentials } from './turn';
import { inSwift } from './vault';

const OFFER_MAX_AGE_MS = 60000;
const RING_TIMEOUT_MS = 45000;
const GROUP_RING_TIMEOUT_MS = 60000;
const KIT_MATCH_MS = 90000;
const LOST_TIMEOUT_MS = 12000;
const MEND_MS = 4000; // an offer to connect again got no answer: another
// Signalling packets can be lost (a socket that died while the app was
// suspended still reads as open). Until the call connects, the caller
// re-sends its offer — the full local description, with every gathered ICE
// candidate — and the callee answers each copy with its own full answer.
const RESEND_EVERY_MS = 3000;
const RESEND_FOR_MS = 60000;

let getState = () => ({});
let actions = null;
let cur = null; // authoritative copy of state.call (store updates are async)

const pendingKit = {}; // callerId -> { uuid, answered, at, declined, isGroup }
const keyCache = {}; // peerId -> identity key, for group members that aren't contacts
let meshStash = {}; // groupId -> { peerId: { sdp, at } }
let ringTimer = null;
let lostTimer = null;
let pruneTimer = null;
let speakerTimer = null;
let loudTimer = null;
let endTimer = null;
let vibrating = false;
let resendTimer = null;
let answerResendTimer = null;
// ICE candidates that arrive before the offer they belong to (a phone that
// is waking up gets a burst of packets in any order): kept briefly per sender.
const earlyIce = {}; // senderId -> [{ c, at }]
const EARLY_ICE_MS = 60000;
// The current 1:1 connection. up = media can flow; accepted = the call has
// been answered. Only both together make a connected call.
let link = null; // { callId, up, accepted, preAnswered, acked }
let pre = null; // callee, while it rings: { callId, ready, promise, group }
let groupOffers = {}; // peerId -> { data, at } — our pending group offers
const endedCalls = {}; // callId -> ts, so late copies of an offer never ring again
const declinedCalls = {}; // callId -> ts, the ones we said no to

// ---------- UI subscription (streams) ----------
export const media = { local: null, remote: null, remotes: {}, peerStates: {}, peerVideoOff: {}, frontCamera: true, zoom: 1 };
const listeners = new Set();
function emitUI() { listeners.forEach((fn) => { try { fn(); } catch (e) {} }); }
export function subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }

export function bindCallSession(stateGetter, appActions) {
  getState = stateGetter;
  actions = appActions;
}

export function currentCall() { return cur; }

// A call is being connected right now (answered, or the phone was just woken
// for one). Old messages wait a few seconds meanwhile: the call goes first.
let wokenAt = 0;
export function isConnecting() {
  if (cur && cur.status !== 'ended') return cur.status === 'answering' || !!(pre && !pre.ready);
  return Date.now() - wokenAt < 5000;
}
export async function afterConnecting(maxMs = 8000) {
  const until = Date.now() + maxMs;
  while (isConnecting() && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
}

function setCall(next) {
  cur = next;
  followCall(next);
  if (actions) actions.setCall(next);
}

function patchCall(patch) {
  if (!cur) return;
  setCall({ ...cur, ...patch });
}

function newCallId() {
  return Date.now().toString(36) + randomHex(8);
}

function clearTimers() {
  if (ringTimer) { clearTimeout(ringTimer); ringTimer = null; }
  if (lostTimer) { clearTimeout(lostTimer); lostTimer = null; }
  if (pruneTimer) { clearInterval(pruneTimer); pruneTimer = null; }
  if (speakerTimer) { clearTimeout(speakerTimer); speakerTimer = null; }
  if (loudTimer) { clearTimeout(loudTimer); loudTimer = null; }
  if (resendTimer) { clearInterval(resendTimer); resendTimer = null; }
  if (answerResendTimer) { clearInterval(answerResendTimer); answerResendTimer = null; }
  groupOffers = {};
}

// ICE candidates embedded in a session description (a=candidate lines), so a
// re-sent offer/answer can deliver candidates whose trickle packets were lost.
function sdpCandidates(desc) {
  const out = [];
  if (!desc || typeof desc.sdp !== 'string') return out;
  let idx = -1;
  let mid = null;
  const pending = [];
  const flush = () => {
    for (const c of pending) out.push({ candidate: c, sdpMid: mid != null ? mid : String(idx), sdpMLineIndex: idx });
    pending.length = 0;
  };
  for (const raw of desc.sdp.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('m=')) { flush(); idx += 1; mid = null; }
    else if (line.startsWith('a=mid:')) mid = line.slice(6);
    else if (line.startsWith('a=candidate:') && idx >= 0) pending.push(line.slice(2));
  }
  flush();
  return out;
}

function rememberEnded(callId) {
  if (!callId) return;
  const now = Date.now();
  endedCalls[callId] = now;
  for (const map of [endedCalls, declinedCalls]) {
    for (const id of Object.keys(map)) if (now - map[id] > 5 * 60000) delete map[id];
  }
}

// Tell the caller no, and say it again a little later: the relay does not
// keep it for a phone whose connection is down just then, and the caller went
// on ringing. (Copies are ignored; copies of the offer are answered with
// another no, see receiveOffer.)
const DECLINE_AGAIN_MS = [2000, 6000];
function sayNo(callerId, { callId, isGroup, groupId, groupMembers }, again = true) {
  const send = () => {
    if (isGroup) gsignalTo(callerId, 'decline', callId, groupId, groupMembers);
    else signal(callerId, 'decline', callId);
  };
  send();
  if (!callId) return;
  rememberEnded(callId);
  declinedCalls[callId] = Date.now();
  if (again) DECLINE_AGAIN_MS.forEach((ms) => setTimeout(send, ms));
}

// Caller side, 1:1: re-send our offer until the call connects.
function startOfferResend(call) {
  if (resendTimer) clearInterval(resendTimer);
  const started = Date.now();
  resendTimer = setInterval(() => {
    const live = cur && cur.callId === call.callId && cur.status !== 'ended' && cur.status !== 'connected';
    if (!live || Date.now() - started > RESEND_FOR_MS) {
      clearInterval(resendTimer); resendTimer = null; return;
    }
    if (link && link.preAnswered && link.up) return; // they have it, it's ringing
    const ld = webrtc.pc && webrtc.pc.localDescription;
    if (!ld || ld.type !== 'offer') return;
    signal(call.peerId, 'offer', {
      sdp: plainDesc(ld), withVideo: call.type === 'video', callId: call.callId, resend: true, pre: true,
    });
  }, RESEND_EVERY_MS);
}

// Group: re-send every offer of ours that has had no answer yet.
function startGroupResend() {
  if (resendTimer) return;
  resendTimer = setInterval(() => {
    if (!cur || !cur.isGroup || cur.status === 'ended') {
      clearInterval(resendTimer); resendTimer = null; return;
    }
    const now = Date.now();
    let waiting = 0;
    for (const peerId of Object.keys(groupOffers)) {
      const o = groupOffers[peerId];
      const peer = groupWebrtc.peers[peerId];
      const ld = peer && peer.pc && peer.pc.localDescription;
      if (now - o.at > RESEND_FOR_MS || !peer || !ld || ld.type !== 'offer'
        || peer.pc.signalingState !== 'have-local-offer') {
        delete groupOffers[peerId];
        continue;
      }
      waiting += 1;
      gsignal(peerId, 'offer', { ...o.data, sdp: plainDesc(ld), resend: true });
    }
    if (!waiting) { clearInterval(resendTimer); resendTimer = null; }
  }, RESEND_EVERY_MS);
}

function trackGroupOffer(peerId, data) {
  groupOffers[peerId] = { data, at: Date.now() };
  startGroupResend();
}

function startVibration() {
  if (vibrating || !hapticsOn()) return;
  vibrating = true;
  try { Vibration.vibrate([0, 500, 700], true); } catch (e) {}
}

function stopAlerting() {
  Tones.stop();
  if (vibrating) { vibrating = false; try { Vibration.cancel(); } catch (e) {} }
}

// ---------- timeline (Settings → Diagnostics) ----------
// One line per call with how long each step took, so a slow call shows where
// the time went. No names or ids.
let steps = [];
function step(name) {
  const now = Date.now();
  if (steps.length && now - steps[steps.length - 1].at > 60000) steps = [];
  if (steps.length < 30 && !steps.some((s) => s.name === name)) steps.push({ name, at: now });
}
function logSteps() {
  if (!steps.length) return;
  const t0 = steps[0].at;
  blog('[call] steps (ms): ' + steps.map((s) => s.name + ' ' + (s.at - t0)).join(', ')
    + ', crypto ' + (inSwift ? 'native' : 'js'));
  steps = [];
}

// ---------- signalling helpers ----------
// ICE candidates come in bursts: send each burst as one packet instead of one
// sealed packet per candidate.
const ICE_BATCH_MS = 60;
function iceBatcher(send) {
  let list = [];
  let since = 0;
  let timer = null;
  const flush = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    const batch = list;
    list = [];
    if (batch.length) send(batch.length === 1 ? batch[0] : { candidates: batch });
  };
  return (c) => {
    if (!list.length) since = Date.now();
    list.push(plainCandidate(c));
    // Timers can run late on a locked phone: don't depend on them alone.
    if (Date.now() - since >= ICE_BATCH_MS) flush();
    else if (!timer) timer = setTimeout(flush, ICE_BATCH_MS);
  };
}
function contactsWith(peerId) {
  const contacts = getState().contacts || {};
  if (contacts[peerId]?.publicKey || !keyCache[peerId]) return contacts;
  return { ...contacts, [peerId]: { publicKey: keyCache[peerId] } };
}

export function cachedKey(peerId) { return keyCache[peerId] || null; }

export function cacheKey(peerId, pubB64) {
  if (peerId && pubB64) keyCache[peerId] = pubB64;
}

async function ensureKey(peerId) {
  const pub = contactsWith(peerId)[peerId]?.publicKey;
  if (pub) { prepareCall(peerId, pub); return true; }
  try {
    const info = await fetchIdentity(peerId);
    if (info && info.identity_key && await checkKey(peerId, info.identity_key, { cls: NOW }) === 'ok') {
      keyCache[peerId] = info.identity_key;
      rememberBundle(peerId, info.identity_key, info);
      return true;
    }
  } catch (e) {}
  return false;
}

function plainDesc(d) {
  return d ? { type: d.type, sdp: d.sdp } : d;
}

function plainCandidate(c) {
  if (!c) return c;
  return { candidate: c.candidate, sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex };
}

// Connected to them: they still hold the key this call was set up with.
function liveWith(peerId) {
  if (!cur || cur.status !== 'connected') return false;
  if (!cur.isGroup) return cur.peerId === peerId;
  const p = groupWebrtc.peers[peerId];
  return !!(p && p.everConnected);
}

// People with an older app write to our id. So while we are in a call with one of
// them we stay signed in at the relay. With all others we need not be.
function followCall(c) {
  const on = !!c && c.status !== 'ended';
  const who = !on ? [] : c.isGroup ? c.groupMembers || [] : [c.peerId];
  ws.stay(who.some((id) => id && id !== getState().myId && older(id)));
}

// With what connects us goes which gate we go by: they keep away from it, so
// that no gate sees both of us (callGate in gates.js).
const withVia = (sig, data, via) => ((sig === 'offer' || sig === 'answer') && via ? { ...data, via } : data);

function signal(peerId, sig, plain, opts) {
  const st = getState(), data = withVia(sig, plain, webrtc.via);
  sendCallSignal(ws, st.myKeys, st.myId, peerId, contactsWith(peerId), sig, data, { ...opts, live: liveWith(peerId), callKey: cur && cur.callId });
}

function gsignal(peerId, sig, plain, opts) {
  const st = getState(), data = withVia(sig, plain, groupWebrtc.viaOf(peerId));
  const c = cur || {};
  sendGroupCallSignal(ws, st.myKeys, st.myId, peerId, contactsWith(peerId), sig, data,
    c.groupId, c.groupMembers || [], { ...opts, live: liveWith(peerId), callKey: c.callId });
}

function peerLabel(peerId) {
  const c = (getState().contacts || {})[peerId];
  return (c && (c.name || c.alias)) || shortId(peerId);
}

// ---------- call log ----------
function logCall(call, { missed = false } = {}) {
  if (!call || !actions) return;
  const ts = Math.floor(Date.now() / 1000);
  const video = call.type === 'video';
  const rid = ts + '-' + randomHex(4);
  if (call.isGroup) {
    const group = (getState().groups || {})[call.groupId];
    if (!group) return;
    actions.addGroupMessage(call.groupId, {
      id: 'gcall-' + rid,
      type: missed ? 'missed-call' : 'call',
      video,
      ts,
      from: call.dir === 'in' ? call.callerId : getState().myId,
      text: missed ? (video ? 'Missed group video call' : 'Missed group call')
        : (video ? 'Group video call' : 'Group voice call'),
    }, false);
    return;
  }
  if (missed) {
    actions.addMessage(call.peerId, {
      id: 'missed-' + rid, type: 'missed-call', video, ts, from: call.peerId,
      text: video ? 'Missed video call' : 'Missed call',
    });
    return;
  }
  const answered = !!call.connectedAt;
  actions.addMessage(call.peerId, {
    id: 'call-' + rid,
    type: 'call',
    dir: call.dir,
    video,
    answered,
    duration: answered ? Math.round((Date.now() - call.connectedAt) / 1000) : 0,
    ts,
    from: call.dir === 'in' ? call.peerId : getState().myId,
    text: video ? 'Video call' : 'Voice call',
  });
}

// ---------- teardown ----------
async function teardownMedia(call) {
  pre = null;
  clearTimers();
  stopAlerting();
  try {
    if (call && call.isGroup) await groupWebrtc.endCall();
    else await webrtc.endCall();
  } catch (e) {}
  media.local = null; media.remote = null; media.remotes = {}; media.peerStates = {}; media.frontCamera = true; media.zoom = 1;
  emitUI();
}

// Show "ended"/"declined"/"busy" for a moment, then clear the call.
function finish(call, reason, { missed = false, log = true } = {}) {
  if (!call) return;
  rememberEnded(call.callId);
  webrtc.dropPrepared();
  dropPre();
  if (resendTimer) { clearInterval(resendTimer); resendTimer = null; }
  if (log) logCall(call, { missed });
  if (endTimer) clearTimeout(endTimer);
  setCall({ ...call, status: 'ended', endReason: reason });
  endTimer = setTimeout(() => {
    endTimer = null;
    if (cur && cur.status === 'ended') setCall(null);
  }, 1600);
}

// ---------- media setup ----------
function wire1to1(call, accepted) {
  const mine = { callId: call.callId, up: false, accepted, preAnswered: false, acked: false };
  link = mine;
  media.local = null; media.remote = null; media.frontCamera = true; media.zoom = 1;
  webrtc.onLocalStream = (s) => { media.local = s; emitUI(); };
  webrtc.onRemoteStream = (s) => { media.remote = s; emitUI(); };
  webrtc.onIceCandidate = iceBatcher((data) => {
    if (cur && cur.callId === call.callId && cur.status !== 'ended') signal(call.peerId, 'ice', data);
  });
  webrtc.onConnectionStateChange = (st) => {
    blog('[call] connection ' + st);
    if (link !== mine || !cur || cur.isGroup) return;
    if (st === 'connected') { mine.up = true; step('link up'); }
    else if (st === 'disconnected' || st === 'failed') mine.up = false;
    if (!mine.accepted) return; // still ringing
    if (st === 'connected') {
      if (lostTimer) { clearTimeout(lostTimer); lostTimer = null; }
      markConnected();
    } else if (st === 'disconnected' || st === 'failed') {
      if (lostTimer) return;
      if (call.dir === 'out') {
        mend(() => link === mine && !mine.up && cur && cur.callId === call.callId && cur.status === 'connected', () => webrtc.anotherWay(),
          (offer) => signal(call.peerId, 'offer', { sdp: plainDesc(offer), callId: call.callId, re: true }));
      }
      lostTimer = setTimeout(() => {
        lostTimer = null;
        const pc = webrtc.pc;
        if (cur && !cur.isGroup && pc && pc.connectionState !== 'connected') { blog('[call] lost: no media connection'); hangup('lost'); }
      }, LOST_TIMEOUT_MS);
    }
  };
  media.peerVideoOff = {};
}

/*
 * A connection broke in the middle of a call: a call server went down, or one
 * of us has another network. One of the two, always the same, looks for a way
 * that works and offers it to the other, who does the same before it answers.
 * Again until it is up, or the call is given up.
 */
async function mend(broken, way, send) {
  while (broken()) {
    // eslint-disable-next-line no-await-in-loop
    const offer = await way().catch(() => null);
    if (offer && broken()) { blog('[call] connecting again'); send(offer); }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, offer ? MEND_MS : 500));
  }
}

/** Which gate they go by, if we have their offer. */
const viaIn = (call) => { const d = (cur && cur.callId === call.callId && cur.signalData) || call.signalData; return (d && d.via) || 0; };

async function setup1to1(call) {
  const out = call.dir === 'out';
  wire1to1(call, !out);
  if (out) webrtc.hold();
  startCallAudio(call, webrtc);
  await webrtc.createPeerConnection(call.callId, viaIn(call));
  step('routes');
  await webrtc.getLocalStream(call.type === 'video' && appActive());
  step('mic');
  syncVideoAfterSetup(call, webrtc);
}

/*
 * CONNECTING WHILE IT RINGS (1:1). The caller marks its offer with pre:true.
 * The callee's phone then sets up the connection at once and sends its answer
 * marked pre:true, so that accepting only has to switch the sound on.
 *  - Only for saved contacts. Every call goes through our relay (turn.js), so
 *    nobody learns anyone's IP address, neither while ringing nor after.
 *  - Until accepted neither side sends sound or picture, the callee's camera
 *    is off and iOS keeps its microphone closed (no active call audio).
 *  - Accepting is told twice: over the open connection (fastest) and as an
 *    ordinary answer.
 * If any of it fails, the call is set up the ordinary way when accepted.
 */
function preConnect(call) {
  const my = { callId: call.callId, ready: false, promise: null };
  pre = my;
  my.promise = (async () => {
    try {
      if (!(await webrtc.micAllowed())) throw new Error('no microphone permission yet');
      if (pre !== my) return;
      wire1to1(call, false);
      webrtc.hold();
      await webrtc.createPeerConnection(call.callId, viaIn(call));
      webrtc.openControl((m) => { if (m === 'ok' && link && link.callId === call.callId) link.acked = true; });
      await webrtc.getLocalStream(false);
      await webrtc.setRemoteDescription(cur && cur.callId === call.callId && cur.signalData ? cur.signalData : call.signalData);
      const ans = await webrtc.createAnswer();
      if (pre !== my) return;
      my.ready = true;
      signal(call.peerId, 'answer', { ...plainDesc(ans), pre: true, callId: call.callId });
      step('pre-answer');
    } catch (e) {
      if (pre !== my) return;
      blog('[call] not connected ahead: ' + (e && e.message));
      dropPre();
      if (cur && cur.callId === call.callId && cur.status === 'incoming') webrtc.prepare(call.callId, viaIn(call)).catch(() => {});
    }
  })();
}

/*
 * The same for group calls: while our phone rings we connect to the caller and
 * to everyone who has already joined. Same rules: nothing sent or
 * shown until accepted, and only for a group we have ourselves.
 */
function mayPreConnectGroup(call) {
  const st = getState();
  const group = (st.groups || {})[call.groupId];
  if (!group || ((st.contacts || {})[call.callerId] || {}).blocked) return false;
  return isMember(call.groupId, call.callerId);
}

function preConnectGroup(call) {
  const my = { callId: call.callId, group: true, ready: false, promise: null };
  pre = my;
  my.promise = (async () => {
    try {
      if (!(await webrtc.micAllowed())) throw new Error('no microphone permission yet');
      if (pre !== my) return;
      wireGroup(call);
      groupWebrtc.hold();
      await groupWebrtc.getLocalStream(false);
      if (pre !== my) return;
      my.media = true;
      const now = cur && cur.callId === call.callId ? cur : call;
      await preAnswerMember(my, now.callerId, now.signalData);
      if (pre !== my) return;
      if (!groupWebrtc.peers[now.callerId]) throw new Error('caller not reached');
      my.ready = true;
      step('pre-answer');
      const waiting = meshStash[call.groupId] || {};
      for (const id of Object.keys(waiting)) {
        if (waiting[id].pre && Date.now() - waiting[id].at < OFFER_MAX_AGE_MS) preAnswerMember(my, id, waiting[id].sdp);
      }
    } catch (e) {
      if (pre !== my) return;
      blog('[gcall] not connected ahead: ' + (e && e.message));
      dropPre();
    }
  })();
}

// One thing at a time per member. When two people connect to each other at the
// same moment, the second setup used to close the first one's connection
// halfway, and that error ended the whole call for one of them.
const memberJobs = {};
function forMember(peerId, job) {
  const run = (memberJobs[peerId] || Promise.resolve()).then(job);
  const done = run.catch(() => {});
  memberJobs[peerId] = done;
  done.then(() => { if (memberJobs[peerId] === done) delete memberJobs[peerId]; });
  return run;
}

async function preAnswerMember(my, peerId, sdp, info = {}) {
  if (!my.media || groupAnswering[peerId]) return;
  if (((getState().contacts || {})[peerId] || {}).blocked) return;
  groupAnswering[peerId] = true;
  try {
    const have = groupWebrtc.peers[peerId];
    let ans;
    if (have && info.resend) {
      for (const c of sdpCandidates(sdp)) groupWebrtc.addIceCandidate(peerId, c).catch(() => {});
      ans = have.pc.localDescription;
    } else {
      ans = await forMember(peerId, () => groupWebrtc.handleRemoteOffer(peerId, sdp, { accepted: false, re: info.re, fresh: info.fresh }));
    }
    if (!ans || !cur || cur.callId !== my.callId || cur.status === 'ended') return;
    if (my.accepted) { acceptMember(peerId); groupWebrtc.offerIfNeeded(peerId); } // we accepted meanwhile
    else if (pre === my) gsignal(peerId, 'answer', { ...plainDesc(ans), pre: true, callId: my.callId });
  } catch (e) {
    blog('[gcall] not connected ahead to a member: ' + (e && e.message));
  } finally {
    delete groupAnswering[peerId];
  }
}

// We accepted: tell this member, over the open connection and as an answer.
function acceptMember(peerId) {
  const peer = groupWebrtc.peers[peerId];
  const ld = peer && peer.pc.localDescription;
  if (!ld) return;
  groupWebrtc.acceptPeer(peerId);
  groupWebrtc.sendControl(peerId, 'accept');
  if (ld.type === 'answer') gsignal(peerId, 'answer', { ...plainDesc(ld), callId: cur.callId });
}

// Callee accepted a group call that was connected while it rang.
function acceptPreGroup(call, my) {
  my.accepted = true;
  startCallAudio(call, groupWebrtc);
  groupWebrtc.answerCall(call.callUUID);
  groupWebrtc.release(cur && cur.muted);
  const ids = Object.keys(groupWebrtc.peers);
  ids.forEach(acceptMember);
  step('answer sent');
  const live = () => cur && cur.callId === call.callId && cur.status !== 'ended';
  const started = Date.now();
  if (answerResendTimer) clearInterval(answerResendTimer);
  const timer = setInterval(() => {
    const unheard = live() ? ids.filter((id) => groupWebrtc.peers[id] && groupWebrtc.peers[id].ctl && !groupWebrtc.peers[id].acked) : [];
    if (!unheard.length || Date.now() - started > 10000) { clearInterval(timer); return; }
    for (const id of unheard) {
      const ld = groupWebrtc.peers[id].pc.localDescription;
      if (ld && ld.type === 'answer') gsignal(id, 'answer', { ...plainDesc(ld), callId: call.callId });
    }
  }, RESEND_EVERY_MS);
  // It did not come up: start over.
  setTimeout(async () => {
    for (const id of ids) {
      if (!live()) return;
      const peer = groupWebrtc.peers[id];
      if (peer && peer.everConnected) continue;
      blog('[gcall] setting up the relay again');
      await offerMember(call, id, { fresh: true }).catch(() => {});
    }
  }, 3000);
}

// Offer to a member who is in the call or still ringing.
function offerMember(call, peerId, extra = {}) {
  return forMember(peerId, () => offerMemberNow(call, peerId, extra));
}

async function offerMemberNow(call, peerId, extra) {
  if (!cur || cur.callId !== call.callId || cur.status === 'ended') return;
  const have = groupWebrtc.peers[peerId];
  if (have && (!extra.fresh || have.everConnected)) return; // they were first
  await groupWebrtc.createPeerConnection(peerId, { accepted: false });
  const offer = await groupWebrtc.createOffer(peerId);
  await groupWebrtc.holdPeer(peerId);
  if (!offer || !cur || cur.callId !== call.callId || cur.status === 'ended') return;
  const data = {
    sdp: plainDesc(offer), withVideo: call.type === 'video', callId: call.callId,
    isGroupCall: true, groupId: call.groupId, groupMembers: call.groupMembers,
    groupName: call.groupName, mesh: true, pre: true, ...extra,
  };
  gsignal(peerId, 'offer', data);
  trackGroupOffer(peerId, data);
}

// A change to a connection we have: our camera came on, or it broke (mend).
function sendGroupOffer(peerId, offer, withVideo) {
  gsignal(peerId, 'offer', {
    sdp: plainDesc(offer), withVideo, callId: cur.callId, isGroupCall: true,
    groupId: cur.groupId, groupMembers: cur.groupMembers, groupName: cur.groupName, mesh: true, re: true,
  });
}

function dropPre() {
  if (!pre) return;
  const group = pre.group;
  pre = null;
  if (group) {
    // Nothing set up yet: keep the candidates that arrived early.
    if (groupWebrtc.localStream || groupWebrtc.peerCount()) groupWebrtc.endCall().catch(() => {});
    return;
  }
  webrtc.endCall().catch(() => {});
}

// Callee accepted and the connection was set up while it rang.
async function acceptPre(call) {
  link.accepted = true;
  startCallAudio(call, webrtc);
  webrtc.answerCall(call.callUUID);
  webrtc.release(cur && cur.muted);
  webrtc.sendControl('accept');
  const base = plainDesc(webrtc.pc.localDescription);
  signal(call.peerId, 'answer', { ...base, callId: call.callId });
  step('answer sent');
  blog('[call] accepted, connection ' + (link.up ? 'ready' : 'not ready yet'));
  if (link.up) markConnected();
  startAnswerResend(call, base);
  if (!link.up) {
    setTimeout(() => {
      if (!cur || cur.callId !== call.callId || cur.status === 'ended' || !link || link.callId !== call.callId || link.up) return;
      blog('[call] setting up the relay again');
      webrtc.anotherWay().then((offer) => { if (offer) sendReoffer(call, offer, base); }).catch(() => {});
    }, 2500);
  }
  if (call.type === 'video') {
    if (appActive()) {
      const offer = await webrtc.addVideo().catch(() => null);
      if (offer && cur && cur.callId === call.callId && cur.status !== 'ended') { sendReoffer(call, offer, base); emitUI(); }
    }
    syncVideoAfterSetup(call, webrtc);
  }
}

// A new offer from the callee during setup. `base` is its original answer, in
// case that one never arrived.
function sendReoffer(call, offer, base) {
  signal(call.peerId, 'offer', { sdp: plainDesc(offer), withVideo: webrtc.hasLocalVideo(), callId: call.callId, re: true, base });
}

// Caller: the other side has answered.
function peerAccepted() {
  if (!link || link.accepted || !cur || cur.isGroup || cur.callId !== link.callId || cur.status === 'ended') return;
  link.accepted = true;
  step('accepted');
  stopAlerting();
  webrtc.release(cur.muted);
  if (link.up) markConnected();
}

// Answered on the lock screen: iOS turns the call audio on by itself. Turning
// it on from here at the same moment gets in its way, so wait until connected.
let lateAudio = null;
function startCallAudio(call, svc) {
  lateAudio = null;
  const video = call.type === 'video', mine = () => cur && cur.callId === call.callId;
  if (mine() && cur.speaker == null) patchCall({ speaker: video }); // what the button shows is how it is
  const start = () => {
    svc.startAudio(video);
    if (mine() && !!cur.speaker !== video) svc.setSpeaker(cur.speaker);
  };
  if (call.dir === 'in' && !appActive()) lateAudio = { callId: call.callId, start };
  else start();
}

// A video call answered on the lock screen starts audio-only (iOS gives no
// camera there); the camera is turned on once the app is opened.
function syncVideoAfterSetup(call, svc) {
  if (call.type !== 'video' || svc.hasLocalVideo()) return;
  if (cur && cur.callId === call.callId) patchCall({ videoOn: false, wantVideo: true });
}

function wireGroup(call) {
  media.local = null; media.remotes = {}; media.peerStates = {}; media.frontCamera = true; media.zoom = 1;
  speaker.reset();
  groupWebrtc.reset(call.groupId, getState().myId);
  groupWebrtc.onLocalStream = (s) => { media.local = s; emitUI(); };
  groupWebrtc.onRemoteStream = (peerId, s) => { media.remotes = { ...media.remotes, [peerId]: s }; emitUI(); };
  const batchers = {};
  groupWebrtc.onIceCandidate = (peerId, c) => {
    if (!batchers[peerId]) {
      batchers[peerId] = iceBatcher((data) => {
        if (cur && cur.callId === call.callId && cur.status !== 'ended') gsignal(peerId, 'ice', data);
      });
    }
    batchers[peerId](c);
  };
  groupWebrtc.onPeerState = (peerId, st) => {
    media.peerStates = { ...media.peerStates, [peerId]: st };
    if (st === 'closed') {
      const r = { ...media.remotes }; delete r[peerId]; media.remotes = r;
      const p = { ...media.peerStates }; delete p[peerId]; media.peerStates = p;
    }
    emitUI();
    if (st === 'connected') markConnected();
    if (st === 'closed') checkGroupEmpty();
    const peer = groupWebrtc.peers[peerId];
    if (st === 'disconnected' && peer && !peer.mending && String(getState().myId) > String(peerId)) {
      peer.mending = true;
      mend(() => groupWebrtc.peers[peerId] === peer && peer.pc.connectionState !== 'connected' && cur && cur.callId === call.callId && cur.status !== 'ended',
        () => forMember(peerId, () => groupWebrtc.anotherWay(peerId)), (offer) => sendGroupOffer(peerId, offer, false)).finally(() => { peer.mending = false; });
    }
  };
  groupWebrtc.onControl = (peerId, m) => {
    if (!cur || cur.callId !== call.callId) return;
    if (m === 'accept') {
      groupWebrtc.acceptPeer(peerId);
      groupWebrtc.sendControl(peerId, 'ok');
    } else if (m === 'ok' && groupWebrtc.peers[peerId]) groupWebrtc.peers[peerId].acked = true;
  };
  groupWebrtc.onNeedOffer = (peerId) => {
    forMember(peerId, async () => {
      const offer = await groupWebrtc.cameraOffer(peerId);
      if (offer && cur && cur.callId === call.callId && cur.status !== 'ended') sendGroupOffer(peerId, offer, true);
    }).catch(() => {});
  };
  media.peerVideoOff = {};
}

async function setupGroup(call) {
  wireGroup(call);
  startCallAudio(call, groupWebrtc);
  await groupWebrtc.getLocalStream(call.type === 'video' && appActive());
  syncVideoAfterSetup(call, groupWebrtc);
  startGroupPrune();
}

function startGroupPrune() {
  if (pruneTimer) clearInterval(pruneTimer);
  pruneTimer = setInterval(() => {
    if (!cur || !cur.isGroup) return;
    groupWebrtc.pruneStalePeers();
    checkGroupEmpty();
  }, 5000);
}

// ---------- group video: who is talking ----------
// The floating window on the Home Screen follows the one who talks. Checked
// often while that window can be on screen, seldom inside the app, where it
// only decides who the window opens with.
const speaker = new SpeakerPicker();

/** Members whose camera is on, in the group's order. */
function groupVideoPeers() {
  const m = media.remotes || {};
  const on = Object.keys(m).filter((id) => m[id] && m[id].getVideoTracks && m[id].getVideoTracks().length
    && !(media.peerVideoOff || {})[id]);
  const order = ((cur && cur.groupMembers) || []).map((x) => (typeof x === 'string' ? x : x && x.id));
  const at = (id) => { const i = order.indexOf(id); return i < 0 ? order.length : i; };
  return on.sort((a, b) => at(a) - at(b));
}

/** The member the floating window shows, or null if no camera is on. */
export function floatingPeer() {
  return cur && cur.isGroup ? speaker.pick(groupVideoPeers(), Date.now()) : null;
}

function followSpeaker(callId) {
  if (speakerTimer) clearTimeout(speakerTimer);
  let before = {}; // peerId -> { energy, seconds }
  let at = Date.now();
  const live = () => cur && cur.isGroup && cur.callId === callId && cur.status === 'connected';
  const check = async () => {
    speakerTimer = null;
    if (!live()) return;
    const ids = groupVideoPeers();
    if (ids.length > 1) { // with one camera on there is nothing to choose
      const shown = floatingPeer();
      const heard = await Promise.race([
        Promise.all(ids.map((id) => groupWebrtc.heardFrom(id))),
        new Promise((r) => setTimeout(() => r([]), 2000)), // never wait for a dead connection
      ]);
      if (!live()) return;
      const now = Date.now();
      const levels = {};
      const after = {};
      ids.forEach((id, i) => {
        const h = heard[i];
        const b = before[id];
        if (!h) return;
        after[id] = h;
        if (b && h.seconds > b.seconds) levels[id] = Math.sqrt(Math.max(0, h.energy - b.energy) / (h.seconds - b.seconds));
      });
      speaker.hear(levels, now, Math.min(1500, now - at));
      before = after;
      at = now;
      if (floatingPeer() !== shown) emitUI();
    } else before = {};
    if (speakerTimer) clearTimeout(speakerTimer);
    speakerTimer = setTimeout(check, appActive() ? 1000 : 400);
  };
  speakerTimer = setTimeout(check, 400);
}

function checkGroupEmpty() {
  if (!cur || !cur.isGroup) return;
  if (cur.status === 'connected' && groupWebrtc.peerCount() === 0) {
    hangup('empty');
  }
}

function markConnected() {
  if (!cur || cur.status === 'ended') return;
  if (ringTimer) { clearTimeout(ringTimer); ringTimer = null; }
  stopAlerting();
  if (cur.status !== 'connected') {
    blog('[call] connected after ' + Math.round((Date.now() - (cur.startedAt || Date.now())) / 1000) + ' s');
    if (answerResendTimer) { clearInterval(answerResendTimer); answerResendTimer = null; }
    step('connected');
    logSteps();
    setCall({ ...cur, status: 'connected', connectedAt: Date.now() });
    if (lateAudio && lateAudio.callId === cur.callId) { const a = lateAudio; lateAudio = null; a.start(); }
    tap();
    if (cur.isGroup) { groupWebrtc.reportCallConnected(); followSpeaker(cur.callId); } else webrtc.reportCallConnected();
    // Audio normally starts when iOS activates the system call; this only
    // acts if that never happened.
    setTimeout(() => { if (cur && cur.status === 'connected') CallKit.ensureCallAudio(); }, appActive() ? 250 : 1500);
  }
}

// ---------- outgoing ----------
// Report our outgoing call to CallKit so iOS treats it as a phone call
// (audio priority over other apps, green call pill, lock-screen controls).
function registerOutgoingKit(svc, handle, video) {
  if (!cur) return;
  const uuid = generateUUID();
  CallKit.startCall(uuid, handle, video);
  svc.answerCall(uuid); // the service ends/reports this CallKit call
  patchCall({ callUUID: uuid });
}

export async function startOutgoing(peerId, video) {
  if (cur && cur.status !== 'ended') return false;
  const call = {
    peerId, type: video ? 'video' : 'audio', status: 'calling', dir: 'out',
    callId: newCallId(), startedAt: Date.now(), isGroup: false,
  };
  setCall(call);
  steps = [];
  step('dial');
  try {
    if (!(await ensureKey(peerId))) throw new Error('no key for peer');
    await setup1to1(call);
    if (!cur || cur.callId !== call.callId) return false;
    registerOutgoingKit(webrtc, peerLabel(peerId), !!video);
    webrtc.openControl((m) => {
      if (m !== 'accept' || !cur || cur.callId !== call.callId) return;
      peerAccepted();
      webrtc.sendControl('ok');
    });
    const offer = await webrtc.createOffer();
    await webrtc.holdVideo();
    if (!cur || cur.callId !== call.callId || cur.status === 'ended') return false;
    signal(peerId, 'offer', { sdp: plainDesc(offer), withVideo: !!video, callId: call.callId, pre: true },
      { callKind: video ? 'video' : 'audio' });
    step('offer sent');
    startOfferResend(call);
    if (cur && cur.status === 'calling') Tones.ringback(!!video);
    ringTimer = setTimeout(() => {
      ringTimer = null;
      if (cur && cur.callId === call.callId && cur.status === 'calling') {
        signal(peerId, 'end', call.callId);
        const c = cur;
        teardownMedia(c);
        finish(c, 'noanswer');
      }
    }, RING_TIMEOUT_MS);
    return true;
  } catch (e) {
    if (!cur || cur.callId !== call.callId || cur.status === 'ended') return false; // hung up meanwhile
    blog('[call] outgoing setup failed ' + (e && e.message));
    const c = cur;
    await teardownMedia(c);
    finish(c, 'failed', { log: false });
    return false;
  }
}

export async function startGroupOutgoing(groupId, video) {
  if (cur && cur.status !== 'ended') return false;
  const st = getState();
  const group = (st.groups || {})[groupId] || {};
  const all = (group.members || []).map((m) => (typeof m === 'string' ? m : m.id)).filter(Boolean);
  // Everyone in a call is connected to everyone else, so a call has room for
  // this many. The list goes along with the call: those who join connect to
  // exactly these people, and nobody ends up in it without hearing the others.
  const others = [...new Set(all)].filter((id) => id !== st.myId);
  const members = [st.myId, ...others.slice(0, MAX_GROUP_PEERS)];
  if (others.length > MAX_GROUP_PEERS) blog('[gcall] group of ' + (others.length + 1) + ', ringing ' + MAX_GROUP_PEERS);
  const call = {
    peerId: groupId, groupId, isGroup: true, groupMembers: members, asked: members, groupName: group.name || 'Group',
    type: video ? 'video' : 'audio', status: 'calling', dir: 'out', callId: newCallId(),
    startedAt: Date.now(), callerId: st.myId,
  };
  setCall(call);
  // Look everybody up at once, while the microphone starts.
  members.forEach((id) => { if (id !== st.myId) ensureKey(id); });
  try {
    await setupGroup(call);
    registerOutgoingKit(groupWebrtc, call.groupName || 'Group call', !!video);
    Tones.ringback(!!video);
    for (const peerId of members) {
      if (peerId === st.myId) continue;
      if (!cur || cur.callId !== call.callId) return false;
      if (!(await ensureKey(peerId)) || !isMember(groupId, peerId)) continue;
      await groupWebrtc.createPeerConnection(peerId, { accepted: false });
      const offer = await groupWebrtc.createOffer(peerId);
      if (!offer) continue;
      await groupWebrtc.holdPeer(peerId);
      if (!cur || cur.callId !== call.callId || cur.status === 'ended') return false;
      const data = {
        sdp: plainDesc(offer), withVideo: !!video, callId: call.callId,
        isGroupCall: true, groupId, groupMembers: members, groupName: call.groupName, pre: true,
      };
      gsignal(peerId, 'offer', data, { callKind: video ? 'group_video' : 'group_audio' });
      trackGroupOffer(peerId, data);
    }
    ringTimer = setTimeout(() => {
      ringTimer = null;
      if (cur && cur.callId === call.callId && cur.status === 'calling') hangup('noanswer');
    }, GROUP_RING_TIMEOUT_MS);
    return true;
  } catch (e) {
    blog('[gcall] outgoing setup failed ' + (e && e.message));
    const c = cur;
    await teardownMedia(c);
    finish(c, 'failed', { log: false });
    return false;
  }
}

// Callee side, 1:1: re-send our full answer (with every gathered candidate)
// until the call connects. The first answer, or the candidates behind it, can
// be lost while a phone that was asleep reconnects.
function startAnswerResend(call, base) {
  if (answerResendTimer) clearInterval(answerResendTimer);
  const started = Date.now();
  answerResendTimer = setInterval(() => {
    const same = cur && cur.callId === call.callId && cur.status !== 'ended';
    // Connected ahead: go on until the caller has confirmed that we accepted.
    const unheard = !!base && same && link && !link.acked && Date.now() - started < 10000;
    const live = same && (cur.status !== 'connected' || unheard);
    if (!live || Date.now() - started > 30000) {
      clearInterval(answerResendTimer); answerResendTimer = null; return;
    }
    const ld = webrtc.pc && webrtc.pc.localDescription;
    if (ld && ld.type === 'answer') signal(call.peerId, 'answer', { ...plainDesc(ld), callId: call.callId });
    else if (base && ld && webrtc.pc.signalingState === 'have-local-offer') sendReoffer(call, ld, base);
  }, RESEND_EVERY_MS);
}

function takeEarlyIce(senderId) {
  const list = earlyIce[senderId] || [];
  delete earlyIce[senderId];
  const now = Date.now();
  let n = 0;
  for (const e of list) {
    if (now - e.at > EARLY_ICE_MS) continue;
    webrtc.addIceCandidate(e.c).catch(() => {});
    n += 1;
  }
  if (n) blog('[call] used ' + n + ' early candidates');
}

// ---------- incoming ----------
function appActive() {
  return AppState.currentState === 'active';
}

// Calls are sealed: the server, and so the push, no longer knows who is
// calling. A system call from a push waits under ANON until the first call
// offer opens, and then belongs to whoever sent it.
const ANON = '';
function kitFor(callerId) {
  let k = pendingKit[callerId];
  if (!k && callerId && pendingKit[ANON]) {
    k = pendingKit[ANON];
    delete pendingKit[ANON];
    k.anon = true;
    pendingKit[callerId] = k;
  }
  if (k && Date.now() - k.at < KIT_MATCH_MS) return k;
  if (k) delete pendingKit[callerId];
  return null;
}

// How long a ringing call in the background waits for the wake-up push's
// system call before showing its own.
const PUSH_WAIT_MS = 2500;

// Make the system call `uuid` (from a wake-up push) the one for the current
// call, with the caller's name.
function adoptKitCall(uuid) {
  if (!cur || !uuid) return;
  patchCall({ callUUID: uuid });
  try {
    CallKit.updateCall(uuid, cur.isGroup ? (cur.groupName || 'Group call') : peerLabel(cur.peerId), cur.callerId || cur.peerId, cur.type === 'video');
  } catch (e) {}
}

function ring(call) {
  if (call.isGroup && call.pre && mayPreConnectGroup(call)) preConnectGroup(call);
  if (!call.isGroup) {
    const known = (getState().contacts || {})[call.peerId];
    if (call.pre && known && !known.blocked) preConnect(call);
    else webrtc.prepare(call.callId, viaIn(call)).catch(() => {});
  }
  // CallKit already shows the system call UI for this call (VoIP push) —
  // its ringtone plays; otherwise ring in-app or hand over to CallKit.
  if (!call.callUUID) {
    if (appActive()) {
      Tones.ringtone();
      startVibration();
    } else {
      // In the background the relay's wake-up push is on its way (or already
      // shown as "Offline"): use THAT system call instead of a second one,
      // or answering one of the two would never connect. Only if no push
      // call turns up do we report one ourselves.
      const callId = call.callId;
      setTimeout(() => {
        if (!cur || cur.callId !== callId || cur.callUUID || cur.status === 'ended') return;
        const k = pendingKit[ANON];
        if (k && Date.now() - k.at < KIT_MATCH_MS && !k.declined) {
          delete pendingKit[ANON];
          adoptKitCall(k.uuid);
          if (k.answered && cur.status === 'incoming') {
            stopAlerting();
            setCall({ ...cur, status: 'answering' });
            beginAnswer();
          }
          return;
        }
        const uuid = generateUUID();
        const handle = cur.isGroup ? cur.groupName || 'Group call' : peerLabel(cur.peerId);
        CallKit.reportIncomingCall(uuid, handle, cur.type === 'video', cur.callerId || cur.peerId);
        patchCall({ callUUID: uuid });
      }, PUSH_WAIT_MS);
    }
  }
  if (ringTimer) clearTimeout(ringTimer);
  ringTimer = setTimeout(() => {
    ringTimer = null;
    if (cur && cur.callId === call.callId && cur.status === 'incoming') {
      const c = cur;
      stopAlerting();
      if (c.callUUID) CallKit.reportCallEnded(c.callUUID, 'unanswered');
      if (c.isGroup) meshStash[c.groupId] = {};
      finish(c, 'missed', { missed: true });
    }
  }, call.isGroup ? GROUP_RING_TIMEOUT_MS : RING_TIMEOUT_MS);
}

// A copy of an offer we have already answered: send our full answer again
// (the first may have been lost) and take any candidates the copy carries.
function reanswer1to1(senderId, sdp) {
  const pc = webrtc.pc;
  const ld = pc && pc.localDescription;
  if (ld && ld.type === 'answer') signal(senderId, 'answer', plainDesc(ld));
  for (const c of sdpCandidates(sdp)) webrtc.addIceCandidate(c).catch(() => {});
}

function reanswerGroup(senderId, sdp) {
  const peer = groupWebrtc.peers[senderId];
  const ld = peer && peer.pc && peer.pc.localDescription;
  if (ld && ld.type === 'answer') gsignal(senderId, 'answer', plainDesc(ld));
  for (const c of sdpCandidates(sdp)) groupWebrtc.addIceCandidate(senderId, c).catch(() => {});
}

function renegotiate(senderId, sdp, video) {
  webrtc.handleRenegotiation(sdp).then((ans) => {
    if (ans) signal(senderId, 'answer', plainDesc(ans));
  }).catch(() => {});
  if (video) {
    media.peerVideoOff = { ...media.peerVideoOff, [senderId]: false };
    emitUI();
    // They turned their camera on. Don't flip us into video mode (our
    // own preview was a black box) — ask whether to turn ours on too.
    if (!webrtc.hasLocalVideo() && !cur.askedVideo) {
      const wasVoice = cur.type !== 'video';
      patchCall({ type: 'video', videoOn: false, askVideo: true, askedVideo: true });
      if (wasVoice) loudForVideo(true);
    }
  }
}

// Caller: the callee accepted and sent a new offer (camera, or new routes).
async function reoffered(senderId, info) {
  const pc = webrtc.pc;
  if (!pc) return;
  if (pc.signalingState === 'have-local-offer' && info.base && cur.status !== 'connected') {
    await webrtc.setRemoteDescription(info.base).catch(() => {});
  }
  if (!cur || cur.callId !== info.callId || webrtc.pc !== pc || pc.signalingState === 'have-local-offer') return;
  peerAccepted();
  renegotiate(senderId, info.sdp, info.video);
}

function receiveOffer(senderId, info) {
  const { sdp, callId, video, isGroup, groupId, groupMembers, groupName, ts } = info;
  if (ts && Date.now() - ts > OFFER_MAX_AGE_MS) return;
  // A late copy of a call that is already over must not ring again.
  if (callId && endedCalls[callId] && !(cur && cur.callId === callId && cur.status !== 'ended')) {
    // Still ringing us: our no has not reached them.
    if (declinedCalls[callId] && !info.mesh) sayNo(senderId, info, false);
    return;
  }
  if (cur && cur.status !== 'ended' && callId && cur.callId === callId) {
    if (!isGroup && !cur.isGroup && cur.peerId === senderId) {
      if (cur.status === 'incoming') {
        // Still ringing: keep the newest copy (it carries more candidates).
        cur = { ...cur, signalData: sdp };
        if (pre && pre.ready && pre.callId === callId) {
          const again = (ans) => { if (ans && pre && pre.callId === callId) signal(senderId, 'answer', { ...plainDesc(ans), pre: true, callId }); };
          if (info.resend) {
            for (const c of sdpCandidates(sdp)) webrtc.addIceCandidate(c).catch(() => {});
            again(webrtc.pc && webrtc.pc.localDescription);
          } else {
            webrtc.handleRenegotiation(sdp).then(again).catch(() => {}); // they changed the call (camera on)
          }
        }
        return;
      }
      if (info.re) { reoffered(senderId, info); return; }
      if (info.resend || cur.status !== 'connected') { reanswer1to1(senderId, sdp); return; }
      // Same call, not a copy, connected → renegotiation (handled below).
    } else if (isGroup && cur.isGroup && cur.groupId === groupId && info.resend) {
      if (cur.status === 'incoming') {
        if (senderId === cur.callerId) cur = { ...cur, signalData: sdp };
        else stash(groupId, senderId, sdp, info.pre);
        if (pre && pre.group && pre.callId === callId && info.pre) preAnswerMember(pre, senderId, sdp, info);
        return;
      }
      // Still setting up our answer to them (or to the whole call): the copy
      // is redundant; their next copy gets our finished answer.
      if (groupAnswering[senderId] || answerBusy) return;
      const peer = groupWebrtc.peers[senderId];
      if (peer) { reanswerGroup(senderId, sdp); return; }
      // No connection to this member yet: treat it as a fresh offer below.
    }
  }
  const kit = kitFor(senderId);
  if (kit && kit.declined) {
    delete pendingKit[senderId];
    sayNo(senderId, info);
    return;
  }

  // Already in (or setting up) a call.
  if (cur && cur.status !== 'ended') {
    if (!isGroup && !cur.isGroup && cur.peerId === senderId) {
      if (cur.callId && callId && cur.callId === callId && cur.status !== 'connected') return; // replay
      if (cur.dir === 'out' && cur.status === 'calling') {
        // Both called each other at once: the larger id keeps its own call.
        if (String(getState().myId) > String(senderId)) return;
        const mine = cur;
        (async () => {
          await teardownMedia(mine);
          setCall({
            peerId: senderId, type: video || mine.type === 'video' ? 'video' : 'audio',
            status: 'answering', dir: 'in', callId: callId || newCallId(), callUUID: null,
            callerId: senderId, signalData: sdp, isGroup: false, startedAt: Date.now(),
          });
          beginAnswer();
        })();
        return;
      }
      if (cur.status === 'connected' || cur.status === 'answering') {
        // Renegotiation from the peer (e.g. they turned their camera on).
        renegotiate(senderId, sdp, video);
        return;
      }
      return;
    }
    if (isGroup && cur.isGroup && cur.groupId === groupId) {
      if (cur.status === 'incoming') {
        // (a camera switched on later (re) only fits the connection we have)
        if (senderId !== cur.callerId && !info.re) stash(groupId, senderId, sdp, info.pre);
        if (pre && pre.group && pre.callId === callId && (info.re ? groupWebrtc.peers[senderId] : info.pre)) {
          preAnswerMember(pre, senderId, sdp, info);
        }
        return;
      }
      // We're in this group call: answer the member directly.
      answerGroupPeer(senderId, sdp, info);
      return;
    }
    // Busy with a different call.
    if (isGroup) {
      if (!info.mesh) gsignalTo(senderId, 'busy', callId, groupId, groupMembers);
    } else {
      signal(senderId, 'busy', callId);
    }
    return;
  }

  if (isGroup && info.mesh) {
    // A member joining a group call we're not part of — keep it in case we join.
    if (!info.re) stash(groupId, senderId, sdp, info.pre);
    return;
  }

  const call = {
    peerId: isGroup ? groupId : senderId,
    type: video ? 'video' : 'audio',
    status: kit && kit.answered ? 'answering' : 'incoming',
    dir: 'in',
    callId: callId || newCallId(),
    callUUID: kit ? kit.uuid : null,
    callerId: senderId,
    signalData: sdp,
    pre: !!info.pre,
    isGroup: !!isGroup,
    groupId: isGroup ? groupId : undefined,
    groupMembers: isGroup ? (groupMembers || []) : undefined,
    asked: isGroup ? info.asked : undefined,
    groupName: isGroup ? (groupName || 'Group call') : undefined,
    startedAt: Date.now(),
  };
  if (kit) {
    delete pendingKit[senderId];
    if (kit.anon) {
      CallKit.updateCall(kit.uuid, isGroup ? call.groupName : peerLabel(senderId), senderId, !!video);
    }
  }
  if (isGroup) {
    const old = meshStash[groupId] || {};
    meshStash = { ...meshStash, [groupId]: old };
  }

  step('offer');
  if (!isGroup) takeEarlyIce(senderId);
  blog('[call] incoming offer, ' + (kit ? (kit.answered ? 'already answered on lock screen' : 'system call ringing') : (appActive() ? 'app open' : 'background, no push call yet')));
  if (call.status === 'answering') {
    setCall(call);
    beginAnswer();
    return;
  }
  ring(call);
  setCall(call);
}

function stash(groupId, peerId, sdp, canPre) {
  const g = { ...(meshStash[groupId] || {}) };
  g[peerId] = { sdp, at: Date.now(), pre: !!canPre };
  meshStash = { ...meshStash, [groupId]: g };
}

function gsignalTo(peerId, sig, data, groupId, members) {
  const st = getState();
  sendGroupCallSignal(ws, st.myKeys, st.myId, peerId, contactsWith(peerId), sig, data, groupId, members || []);
}

// Members we are answering right now. Setting up a connection takes a moment
// (camera, TURN lookup); a re-sent copy of their offer arriving meanwhile
// must not start a second, competing connection — that broke group calls.
const groupAnswering = {};
let answerBusy = false; // beginAnswer() is still setting up

async function answerGroupPeer(peerId, sdp, { re, fresh } = {}) {
  if (groupAnswering[peerId]) return;
  groupAnswering[peerId] = true;
  try {
    const ans = await forMember(peerId, () => groupWebrtc.handleRemoteOffer(peerId, sdp, { re, fresh }));
    if (ans) groupWebrtc.acceptPeer(peerId); // they offer from inside the call
    if (ans) gsignal(peerId, 'answer', plainDesc(ans));
    groupWebrtc.offerIfNeeded(peerId); // our camera came on meanwhile
  } catch (e) {
    blog('[gcall] answer peer failed ' + (e && e.message));
  } finally {
    delete groupAnswering[peerId];
  }
}

// User accepted in-app (IncomingCallBanner).
export function acceptIncoming() {
  if (!cur || cur.status !== 'incoming') return;
  step('answered');
  stopAlerting();
  if (ringTimer) { clearTimeout(ringTimer); ringTimer = null; }
  // A system CallKit call for this call is still ringing — dismiss it; the
  // call continues in-app.
  // Keep the call a system (CallKit) call: iOS then gives it audio priority,
  // so another app playing a video can't silence it.
  if (cur.callUUID) {
    CallKit.answerCall(cur.callUUID);
    setCall({ ...cur, status: 'answering' });
  } else {
    const uuid = generateUUID();
    CallKit.startCall(uuid, cur.isGroup ? (cur.groupName || 'Group call') : peerLabel(cur.peerId), cur.type === 'video');
    setCall({ ...cur, callUUID: uuid, status: 'answering' });
  }
  beginAnswer();
}

async function beginAnswer() {
  const call = cur;
  if (!call) return;
  answerBusy = true;
  try {
    await beginAnswerInner(call);
  } finally {
    answerBusy = false;
  }
}

async function beginAnswerInner(call) {
  stopAlerting();
  if (ringTimer) { clearTimeout(ringTimer); ringTimer = null; }
  try {
    if (call.isGroup) {
      const p = pre && pre.group && pre.callId === call.callId ? pre : null;
      if (p && !p.ready) await Promise.race([p.promise, new Promise((r) => setTimeout(r, 1500))]);
      if (!cur || cur.callId !== call.callId || cur.status === 'ended') return;
      const ahead = !!p && pre === p && p.ready && groupWebrtc.peerCount() > 0;
      if (ahead) {
        pre = null;
        acceptPreGroup({ ...call, callUUID: cur.callUUID }, p);
        startGroupPrune();
      } else {
        if (p && pre === p) dropPre();
        await setupGroup(call);
        groupWebrtc.answerCall(call.callUUID);
      }
      const has = (id) => !!(groupWebrtc.peers[id] || groupAnswering[id]);
      if (!has(cur.callerId)) await answerGroupPeer(cur.callerId, cur.signalData);
      // Everyone else already in the call offered to us while we were ringing.
      const stashed = meshStash[call.groupId] || {};
      meshStash = { ...meshStash, [call.groupId]: {} };
      const now = Date.now();
      for (const peerId of Object.keys(stashed)) {
        if (peerId === cur.callerId || has(peerId)) continue;
        if (now - stashed[peerId].at > OFFER_MAX_AGE_MS) continue;
        await answerGroupPeer(peerId, stashed[peerId].sdp);
      }
      // Offer to the members we have no connection with yet (they answer
      // if they're in the call; if they're still ringing, they keep it).
      const myId = getState().myId;
      for (const peerId of call.groupMembers || []) {
        if (!cur || cur.callId !== call.callId) return;
        if (peerId === myId || has(peerId)) continue;
        if (!(await ensureKey(peerId))) continue;
        if (has(peerId) || !isMember(call.groupId, peerId)) continue;
        await offerMember(call, peerId).catch((e) => blog('[gcall] member not reached yet: ' + (e && e.message)));
      }
      if (ahead && call.type === 'video') {
        if (appActive()) { await groupWebrtc.addVideo().catch(() => {}); emitUI(); }
        if (cur && cur.callId === call.callId) syncVideoAfterSetup(call, groupWebrtc);
      }
    } else {
      const p = pre && pre.callId === call.callId ? pre : null;
      if (p) {
        if (!p.ready) await Promise.race([p.promise, new Promise((r) => setTimeout(r, 1500))]);
        if (!cur || cur.callId !== call.callId || cur.status === 'ended') return;
        if (pre === p && p.ready && webrtc.pc) { pre = null; await acceptPre({ ...call, callUUID: cur.callUUID }); return; }
        if (pre === p) dropPre();
      }
      await setup1to1(call);
      webrtc.answerCall(call.callUUID);
      await webrtc.setRemoteDescription((cur && cur.callId === call.callId && cur.signalData) || call.signalData);
      const ans = await webrtc.createAnswer();
      signal(call.peerId, 'answer', plainDesc(ans));
      step('answer sent');
      blog('[call] answer sent (' + (appActive() ? 'app open' : 'background') + ')');
      startAnswerResend(call);
    }
  } catch (e) {
    if (!cur || cur.callId !== call.callId || cur.status === 'ended') return; // hung up meanwhile
    blog('[call] answer failed ' + (e && e.message));
    const c = cur;
    if (c && !c.isGroup) signal(c.peerId, 'end', c.callId);
    await teardownMedia(c);
    finish(c, 'failed', { log: false });
  }
}

export function declineIncoming() {
  if (!cur || cur.status !== 'incoming') return;
  const c = cur;
  stopAlerting();
  webrtc.dropPrepared();
  if (c.isGroup) {
    // Everyone we were connected to while it rang.
    for (const id of Object.keys(groupWebrtc.peers)) if (id !== c.callerId) gsignal(id, 'decline', c.callId);
  }
  dropPre();
  if (ringTimer) { clearTimeout(ringTimer); ringTimer = null; }
  if (c.callUUID) CallKit.endCall(c.callUUID);
  sayNo(c.isGroup ? c.callerId : c.peerId, c);
  if (c.isGroup) meshStash = { ...meshStash, [c.groupId]: {} };
  logCall(c, { missed: true });
  setCall(null);
}

// ---------- hang up ----------
export async function hangup(reason = 'hangup') {
  const c = cur;
  if (!c) return;
  if (c.status === 'incoming') { declineIncoming(); return; }
  if (c.status === 'ended') { setCall(null); return; }
  if (c.isGroup) {
    const myId = getState().myId;
    for (const peerId of new Set([...(c.groupMembers || []), ...Object.keys(groupWebrtc.peers)])) {
      if (peerId !== myId) gsignal(peerId, 'end', c.callId);
    }
  } else {
    signal(c.peerId, 'end', c.callId);
  }
  await teardownMedia(c);
  finish(c, reason);
  // You pressed End yourself: close the call screen at once instead of
  // lingering on "call ended" (that made people press End a second time).
  if (reason === 'hangup' && cur && cur.status === 'ended') {
    if (endTimer) { clearTimeout(endTimer); endTimer = null; }
    setCall(null);
  }
}

/**
 * Start a call from a screen and open the call UI. If a call is already
 * running, just return to it.
 */
export function placeCall(navigation, id, { isGroup = false, video = false } = {}) {
  const screen = (c) => (c.isGroup ? 'GroupCall' : 'Call');
  if (cur && cur.status !== 'ended') {
    if (navigation) navigation.navigate(screen(cur), { contactId: cur.peerId, type: cur.type, isGroup: !!cur.isGroup });
    return;
  }
  if (endTimer) { clearTimeout(endTimer); endTimer = null; }
  if (isGroup) startGroupOutgoing(id, video); else startOutgoing(id, video);
  if (navigation) navigation.navigate(isGroup ? 'GroupCall' : 'Call', { contactId: id, type: video ? 'video' : 'audio', isGroup });
}

export function setMinimized(minimized) {
  if (cur) patchCall({ minimized: !!minimized });
}

// ---------- in-call controls ----------
export function setMuted(muted) {
  if (!cur) return;
  if (cur.isGroup) groupWebrtc.setMuted(muted); else webrtc.setMuted(muted);
  patchCall({ muted: !!muted });
}

export function setSpeaker(on) {
  if (loudTimer) { clearTimeout(loudTimer); loudTimer = null; }
  if (!cur) return;
  if (cur.isGroup) groupWebrtc.setSpeaker(on); else webrtc.setSpeaker(on);
  patchCall({ speaker: !!on });
}

// With a picture the phone is held in front: the sound has to come from the
// loudspeaker then, also when the call began as a voice call. Not when it goes
// to headphones. If it is the OTHER one who turned the camera on, our phone may
// still be at the ear: then as soon as it is not.
async function loudForVideo(theirs) {
  if (loudTimer) { clearTimeout(loudTimer); loudTimer = null; }
  const callId = cur && cur.callId, going = () => cur && cur.callId === callId && cur.status !== 'ended';
  if (!going()) return;
  const sound = await CallKit.callSound();
  if (!going() || sound.headphones) return;
  if (theirs && (sound.near || !appActive())) {
    if (!(media.peerVideoOff || {})[cur.peerId]) loudTimer = setTimeout(() => loudForVideo(true), 400);
    return;
  }
  setSpeaker(true);
}

export async function setVideo(on) {
  if (!cur) return;
  const svc = cur.isGroup ? groupWebrtc : webrtc;
  if (on && !svc.hasLocalVideo()) {
    try {
      if (cur.isGroup) {
        await groupWebrtc.addVideo();
      } else {
        const offer = await webrtc.addVideo();
        await webrtc.holdVideo();
        if (offer) signal(cur.peerId, 'offer', { sdp: plainDesc(offer), withVideo: true, callId: cur.callId });
      }
      emitUI();
    } catch (e) {
      blog('[call] add video failed ' + (e && e.message));
      return;
    }
  } else {
    svc.setVideoEnabled(on);
  }
  patchCall({ videoOn: !!on, askVideo: false, wantVideo: false });
  announceVideo(!!on);
  svc.setCamera(on);
  if (on) loudForVideo(false);
}

function announceVideo(on) {
  if (!cur) return;
  if (cur.isGroup) {
    for (const peerId of Object.keys(groupWebrtc.peers || {})) {
      gsignal(peerId, 'media', { video: on, callId: cur.callId });
    }
  } else {
    signal(cur.peerId, 'media', { video: on, callId: cur.callId });
  }
}

// "Not now" on the "turn on your camera?" question: stay audio-only.
export function dismissVideoAsk() {
  patchCall({ askVideo: false });
}

export function switchCamera() {
  if (!cur) return;
  if (cur.isGroup) groupWebrtc.switchCamera(); else webrtc.switchCamera();
  media.frontCamera = !media.frontCamera;
  media.zoom = 1; // the new camera starts unzoomed
  emitUI();
}

// Real camera zoom (the zoomed picture is what gets sent, like the web app's
// track-constraint zoom). Resolves to the factor actually applied.
export async function setCameraZoom(factor) {
  const z = await CameraZoom.set(factor, media.frontCamera);
  media.zoom = z;
  emitUI();
  return z;
}
export function cameraZoomRange() {
  return CameraZoom.range(media.frontCamera);
}

// ---------- who may take part in a group call ----------
//
// Only the people in the group according to OUR list: someone who was removed
// still knows the group's id and everyone's keys, and could otherwise connect
// to a call unseen. The list in the signal only says which of them the call
// is for (a big group does not fit in one call); it can add nobody.
const isMember = (groupId, id) => (groupPeople(getState(), groupId) || []).includes(id);
const peopleInCall = (groupId, asked) => {
  const people = groupPeople(getState(), groupId) || [];
  return asked && asked.length ? people.filter((id) => asked.includes(id)) : people;
};

// The invitation, or the news that someone was added, may still be on its way
// (a phone that was just woken): hold their signals for a moment, in order.
const JOIN_WAIT_MS = 8000;
const early = {}; // 'group|sender' -> signals
function fromMember(senderId, groupId, data) {
  const key = groupId + '|' + senderId;
  if (early[key]) { if (early[key].length < 60) early[key].push(data); return false; }
  if (isMember(groupId, senderId)) return true;
  if (Object.keys(early).length >= 20) return false;
  early[key] = [data];
  const until = Date.now() + JOIN_WAIT_MS;
  const look = () => {
    const list = early[key];
    if (isMember(groupId, senderId)) {
      delete early[key];
      for (const d of list) handleCallSignal(senderId, d);
    } else if (Date.now() < until) setTimeout(look, 250);
    else { delete early[key]; blog('[gcall] signals from someone who is not in the group dropped'); }
  };
  setTimeout(look, 250);
  return false;
}

/** Our groups changed: someone removed is out of the call at once. */
export function groupsChanged() {
  if (!cur || !cur.isGroup || cur.status === 'ended') return;
  const people = groupPeople(getState(), cur.groupId);
  if (!people) { hangup(); return; } // we were removed, or deleted the group
  const now = peopleInCall(cur.groupId, cur.asked);
  if ([...now].sort().join() !== [...(cur.groupMembers || [])].sort().join()) setCall({ ...cur, groupMembers: now });
  const groupId = cur.groupId;
  for (const id of new Set([...Object.keys(groupWebrtc.peers), ...Object.keys(groupOffers), ...Object.keys(meshStash[groupId] || {})])) {
    if (people.includes(id)) continue;
    delete groupOffers[id];
    remoteGroupLeave(id, groupId);
  }
}

// ---------- incoming signal dispatcher (from useAppBoot) ----------
export function handleCallSignal(senderId, data) {
  const sig = data.signal || data.sig;
  let callData = data.data;
  if (typeof callData === 'string') { try { callData = JSON.parse(callData); } catch (e) {} }
  const isGroup = !!(data.isGroupCall || (callData && typeof callData === 'object' && callData.isGroupCall));
  const groupId = data.groupId || callData?.groupId;
  if (isGroup && !fromMember(senderId, groupId, data)) return;
  const asked = isGroup ? memberIds(data.groupMembers || callData?.groupMembers) : [];
  const groupMembers = isGroup ? peopleInCall(groupId, asked) : [];
  // About another group than the one we are in a call with.
  const otherGroup = isGroup && !!cur && cur.isGroup && cur.status !== 'ended' && cur.groupId !== groupId;
  const sigId = typeof callData === 'string' ? callData : (callData && callData.callId) || '';

  if (sig === 'offer') {
    const plain = callData && typeof callData.sdp === 'object' ? callData.sdp : callData;
    if (!plain || !plain.sdp) return;
    const sdp = { type: plain.type, sdp: plain.sdp, via: Number(callData.via) || 0 };
    receiveOffer(senderId, {
      sdp,
      resend: !!callData.resend,
      pre: !!callData.pre,
      re: !!callData.re,
      fresh: !!callData.fresh,
      base: callData.base && typeof callData.base.sdp === 'string' ? callData.base : null,
      callId: callData.callId,
      video: !!(callData.withVideo || callData.hasVideo || sdp.hasVideo),
      isGroup: isGroup && !!groupId,
      groupId,
      groupMembers,
      asked,
      // Our own name for it. A group a stranger put us in has the name they chose.
      groupName: isGroup && knowsGroup(getState().groups[groupId], getState()) ? getState().groups[groupId].name : undefined,
      mesh: !!callData.mesh,
      ts: typeof data.ts === 'number' ? data.ts : 0,
    });
    return;
  }

  if (sig === 'media') {
    // The peer switched their camera on/off (a disabled track would otherwise
    // just freeze on their last frame).
    const on = !!(callData && typeof callData === 'object' && callData.video);
    media.peerVideoOff = { ...media.peerVideoOff, [senderId]: !on };
    emitUI();
    return;
  }

  if (sig === 'answer') {
    const ans = callData && typeof callData.sdp === 'object' ? { ...callData, ...callData.sdp } : callData;
    if (!ans || !ans.sdp || !cur || otherGroup) return;
    if (cur.isGroup && isGroup) {
      if (cur.status === 'incoming' && !ans.pre) return;
      if (ans.callId && cur.callId && ans.callId !== cur.callId) return;
      step(ans.pre ? 'pre-answer in' : 'answer in');
      // In turn, like everything about this connection: an offer of theirs that
      // came before this answer has to be dealt with first.
      forMember(senderId, async () => {
        const peer = groupWebrtc.peers[senderId];
        if (peer && peer.remoteDescSet && (peer.pc.signalingState !== 'have-local-offer' || groupWebrtc.isOld(senderId, ans))) {
          for (const c of sdpCandidates(ans)) groupWebrtc.addIceCandidate(senderId, c).catch(() => {});
        } else {
          delete groupOffers[senderId];
          await groupWebrtc.setRemoteDescription(senderId, ans);
        }
      }).catch(() => {});
      if (!ans.pre) groupWebrtc.acceptPeer(senderId);
    } else if (!cur.isGroup && cur.peerId === senderId && cur.status !== 'incoming' && cur.status !== 'ended') {
      if (ans.callId && cur.callId && ans.callId !== cur.callId) return;
      if (ans.pre) { if (link && !link.accepted) link.preAnswered = true; } else stopAlerting();
      step(ans.pre ? 'pre-answer in' : 'answer in');
      const pc = webrtc.pc;
      if (pc && pc.signalingState !== 'have-local-offer' && pc.remoteDescription) {
        // A repeat of an answer we already applied: take its candidates.
        for (const c of sdpCandidates(ans)) webrtc.addIceCandidate(c).catch(() => {});
      } else {
        webrtc.setRemoteDescription(ans).catch(() => {});
      }
      if (!ans.pre) peerAccepted();
    }
    return;
  }

  if (sig === 'ice' || sig === 'ice-candidate') {
    const cand = callData && typeof callData === 'object' ? callData : null;
    if (!cand || otherGroup) return;
    if (Array.isArray(cand.candidates)) {
      for (const c of cand.candidates.slice(0, 40)) {
        if (c && typeof c === 'object' && !Array.isArray(c.candidates)) handleCallSignal(senderId, { ...data, data: c, isGroupCall: isGroup, groupId, groupMembers });
      }
      return;
    }
    // In turn: they belong to the offer that came just before them. Taken while
    // that offer still waits, they went to our own connection, which it replaces.
    if (isGroup) forMember(senderId, () => groupWebrtc.addIceCandidate(senderId, cand)).catch(() => {});
    else if (cur && !cur.isGroup && cur.peerId === senderId && cur.status !== 'ended') webrtc.addIceCandidate(cand).catch(() => {});
    else {
      // Before the offer: keep it for the call that is about to ring.
      const list = (earlyIce[senderId] = (earlyIce[senderId] || []).filter((e) => Date.now() - e.at < EARLY_ICE_MS));
      if (list.length < 40) list.push({ c: cand, at: Date.now() });
    }
    return;
  }

  if (sig === 'end' || sig === 'hangup') {
    if (isGroup) { remoteGroupLeave(senderId, groupId); return; }
    remoteEnded(senderId, 'ended');
    return;
  }

  if (sig === 'decline' || sig === 'reject' || sig === 'busy') {
    if (isGroup) {
      if (sigId && cur && cur.callId && sigId !== cur.callId) return; // about an earlier call
      if (cur && cur.isGroup && cur.groupId === groupId) groupWebrtc.removePeer(senderId);
      return;
    }
    if (cur && !cur.isGroup && cur.peerId === senderId && cur.dir === 'out' && cur.status === 'calling') {
      if (sigId && cur.callId && sigId !== cur.callId && sigId !== 'bye') return;
      const c = cur;
      teardownMedia(c);
      finish(c, sig === 'busy' ? 'busy' : 'declined');
    }
    return;
  }

  if (sig === 'missed') {
    const ts = callData?.ts || Math.floor(Date.now() / 1000);
    if (actions) {
      actions.addMessage(senderId, {
        id: 'missed-' + ts + '-' + randomHex(4),
        type: 'missed-call', video: !!callData?.video, ts, from: senderId,
        text: callData?.video ? 'Missed video call' : 'Missed call',
      });
    }
  }
}

function remoteEnded(senderId, reason) {
  const key = pendingKit[senderId] ? senderId : (pendingKit[ANON] && !cur ? ANON : null);
  const kit = key !== null ? pendingKit[key] : null;
  if (kit && (!cur || cur.peerId !== senderId)) {
    // The caller gave up before the offer reached us — dismiss the system UI.
    CallKit.reportCallEnded(kit.uuid, 'unanswered');
    delete pendingKit[key];
  }
  if (!cur || cur.isGroup || cur.peerId !== senderId || cur.status === 'ended') return;
  const c = cur;
  if (c.status === 'incoming') {
    stopAlerting();
    if (c.callUUID) CallKit.reportCallEnded(c.callUUID, 'unanswered');
    if (ringTimer) { clearTimeout(ringTimer); ringTimer = null; }
    finish(c, 'missed', { missed: true });
    return;
  }
  if (c.callUUID) CallKit.reportCallEnded(c.callUUID, 'remoteEnded');
  webrtc.callUUID = null;
  teardownMedia(c);
  finish(c, reason);
}

function remoteGroupLeave(senderId, groupId) {
  if (meshStash[groupId]) {
    const g = { ...meshStash[groupId] }; delete g[senderId];
    meshStash = { ...meshStash, [groupId]: g };
  }
  const kit = pendingKit[senderId];
  if (kit && (!cur || cur.groupId !== groupId)) {
    CallKit.reportCallEnded(kit.uuid, 'unanswered');
    delete pendingKit[senderId];
  }
  if (!cur || !cur.isGroup || cur.groupId !== groupId) return;
  if (cur.status === 'incoming') {
    if (pre && pre.group) groupWebrtc.removePeer(senderId);
    if (senderId !== cur.callerId) return;
    const others = Object.keys(meshStash[groupId] || {});
    if (others.length) {
      // The caller left but others are still in the call: keep ringing,
      // and answer one of them instead when accepted.
      const next = others[0];
      const g = { ...meshStash[groupId] };
      const sdp = g[next].sdp; delete g[next];
      meshStash = { ...meshStash, [groupId]: g };
      setCall({ ...cur, callerId: next, signalData: sdp });
      return;
    }
    const c = cur;
    stopAlerting();
    if (c.callUUID) CallKit.reportCallEnded(c.callUUID, 'unanswered');
    if (ringTimer) { clearTimeout(ringTimer); ringTimer = null; }
    finish(c, 'missed', { missed: true });
    return;
  }
  groupWebrtc.removePeer(senderId);
  checkGroupEmpty();
}

// ---------- CallKit / VoIP events ----------
export function onVoipPush(info) {
  blog('[call] wake-up push' + (info && info.answered ? ' (already answered)' : '') + (cur ? ', call ' + cur.status : ''));
  step('push');
  wokenAt = Date.now();
  try { prefetchTurnCredentials(); } catch (_) {}
  if (!info || !info.uuid) return;
  // Woken for a call: the old socket is probably dead, so reconnect now.
  ws.resume(true);
  fetchOffer(info.hint);
  const callerId = info.callerId || '';
  // Already the system call of the current call (adopted when answered).
  if (cur && cur.callUUID === info.uuid) return;
  if (callerId === ANON) {
    // Sealed call: we learn who it is from the offer itself.
    if (cur && cur.status !== 'ended') {
      if (cur.status === 'incoming' && !cur.callUUID) {
        // The offer came over the socket first: this is its system call.
        stopAlerting();
        patchCall({ callUUID: info.uuid });
        CallKit.updateCall(info.uuid, cur.isGroup ? (cur.groupName || 'Group call') : peerLabel(cur.peerId), cur.callerId || cur.peerId, cur.type === 'video');
        if (info.answered) onKitAnswer({ uuid: info.uuid });
        return;
      }
      // Already answered on the lock screen (before the app could close it):
      // that answer is for the call that is ringing.
      if (cur.status === 'incoming' && info.answered) { onKitAnswer({ uuid: info.uuid }); return; }
      // A copy of a call we already show, or a second caller while busy
      // (they get "busy" from the offer handler).
      CallKit.reportCallEnded(info.uuid, cur.status === 'incoming' || cur.status === 'answering' ? 'answeredElsewhere' : 'unanswered');
      return;
    }
    pendingKit[ANON] = { uuid: info.uuid, answered: !!info.answered, at: info.at || Date.now(), isGroup: !!info.isGroup };
    endIfNoOffer(info.uuid);
    return;
  }
  if (cur && cur.status !== 'ended' && cur.callerId === callerId && cur.callUUID && cur.callUUID !== info.uuid) {
    // We already showed this call in CallKit ourselves (the offer came in
    // over the socket just as the phone locked): drop the duplicate.
    CallKit.reportCallEnded(info.uuid, 'answeredElsewhere');
    return;
  }
  if (cur && cur.status !== 'ended' && cur.callerId === callerId && !cur.callUUID) {
    // The offer arrived first (socket was still alive) — attach the system call.
    stopAlerting();
    patchCall({ callUUID: info.uuid });
    return;
  }
  if (cur && cur.status !== 'ended' && cur.callerId !== callerId) {
    // Busy: dismiss the extra system call (the offer handler sends "busy").
    CallKit.reportCallEnded(info.uuid, 'unanswered');
    return;
  }
  pendingKit[callerId] = { uuid: info.uuid, answered: !!info.answered, at: info.at || Date.now(), isGroup: !!info.isGroup };
  endIfNoOffer(info.uuid);
}

/**
 * The push says whose call it is and where their offer lies, in a way that only
 * we understand (callHintFor in messages.js). If it is not there, or from an
 * older app, it is at the relay with our id on it.
 */
const FIND_MS = 1500;
function fetchOffer(hint) {
  const from = hint ? callerOf(hint) : null;
  if (!from) { ws.signIn(); return; }
  const late = setTimeout(() => ws.signIn(), FIND_MS);
  findCall(from.id, from.nonce).then((ok) => { clearTimeout(late); if (!ok) ws.signIn(); });
}

/*
 * A wake-up push carries no caller: the phone only rings for real once the
 * sealed, signed offer arrives and is opened. If no genuine offer from a
 * contact we accept comes within a few seconds (a fake or replayed push, a
 * blocked caller, a caller who gave up), the system call is ended.
 */
const NO_OFFER_MS = 20000;
function endIfNoOffer(uuid) {
  setTimeout(() => {
    if (cur && cur.callUUID === uuid && cur.status !== 'ended') return;
    for (const id of Object.keys(pendingKit)) {
      if (pendingKit[id] && pendingKit[id].uuid === uuid) {
        delete pendingKit[id];
        try { CallKit.reportCallEnded(uuid, 'failed'); } catch (e) {}
      }
    }
  }, NO_OFFER_MS);
}

export function onKitAnswer(info) {
  step('answered');
  const uuid = info && info.uuid;
  blog('[call] answered on system screen' + (cur ? ', call ' + cur.status + (cur.callUUID === uuid ? '' : ' (other uuid)') : ', no offer yet'));
  if (!(cur && cur.status === 'incoming')) ws.resume(true);
  if (cur && cur.status === 'incoming' && uuid) {
    // Whichever system call was answered (the push's "Offline" one or our
    // own), it answers the call that is ringing: only one ever rings, extra
    // ones are copies. Close the other copy.
    if (cur.callUUID && cur.callUUID !== uuid) {
      try { CallKit.reportCallEnded(cur.callUUID, 'answeredElsewhere'); } catch (e) {}
    }
    for (const id of Object.keys(pendingKit)) if (pendingKit[id] && pendingKit[id].uuid === uuid) delete pendingKit[id];
    stopAlerting();
    if (cur.callUUID !== uuid) adoptKitCall(uuid);
    setCall({ ...cur, callUUID: uuid, status: 'answering' });
    beginAnswer();
    return;
  }
  const callerId = (info && info.callerId) || '';
  const k = pendingKit[callerId];
  if (k) k.answered = true;
  else pendingKit[callerId] = { uuid, answered: true, at: Date.now() };
}

export function onKitEnd(info) {
  const uuid = info && info.uuid;
  blog('[call] ended on system screen' + (cur ? ', call ' + cur.status : ''));
  if (cur && cur.callUUID === uuid) {
    if (cur.isGroup) groupWebrtc.callUUID = null; else webrtc.callUUID = null;
    if (cur.status === 'incoming') {
      const c = cur;
      setCall({ ...c, callUUID: null });
      declineIncoming();
    } else {
      cur = { ...cur, callUUID: null };
      hangup('hangup');
    }
    return;
  }
  // Declined on the lock screen before the offer arrived.
  const callerId = (info && info.callerId) || '';
  for (const id of Object.keys(pendingKit)) {
    if (pendingKit[id].uuid === uuid || id === callerId) {
      pendingKit[id].declined = true;
      pendingKit[id].at = Date.now();
      if (!pendingKit[id].isGroup && id !== ANON) signal(id, 'decline', '');
    }
  }
}

export function onKitMute(info) {
  if (!cur || !info) return;
  if (cur.isGroup) groupWebrtc.setMuted(!!info.muted); else webrtc.setMuted(!!info.muted);
  patchCall({ muted: !!info.muted });
}

// Ringing in-app and the user locks the phone / leaves the app: hand the
// ringing call over to CallKit so it shows on the lock screen.
export function onAppStateChange(next) {
  if (next === 'active' && cur && cur.wantVideo && cur.status !== 'ended' && cur.status !== 'incoming') {
    const svc = cur.isGroup ? groupWebrtc : webrtc;
    if (!svc.hasLocalVideo()) setVideo(true).catch(() => {});
    patchCall({ wantVideo: false });
  }
  if (next === 'active' || !cur || cur.status !== 'incoming' || cur.callUUID) return;
  stopAlerting();
  const uuid = generateUUID();
  const handle = cur.isGroup ? cur.groupName || 'Group call' : peerLabel(cur.peerId);
  CallKit.reportIncomingCall(uuid, handle, cur.type === 'video', cur.callerId || cur.peerId);
  patchCall({ callUUID: uuid });
}

export async function syncPendingKitCalls() {
  const calls = await CallKit.getPendingCalls();
  for (const c of calls || []) {
    if (c.outgoing) continue;
    const key = c.callerId || ANON;
    if (!c.callerId && !c.fromPush) continue;
    if (pendingKit[key]) {
      if (c.answered) pendingKit[key].answered = true;
      continue;
    }
    if (cur && cur.callUUID === c.uuid) continue; // already ours
    onVoipPush(c);
  }
}

export default {
  bindCallSession, placeCall, startOutgoing, startGroupOutgoing, acceptIncoming, declineIncoming, hangup,
  isConnecting, afterConnecting, groupsChanged, handleCallSignal, onAppStateChange, onVoipPush, dismissVideoAsk, onKitAnswer, onKitEnd, onKitMute, syncPendingKitCalls,
  setMuted, setSpeaker, setVideo, switchCamera, setCameraZoom, cameraZoomRange, setMinimized, subscribe, media, currentCall, cacheKey, cachedKey, remoteAudioLevel, floatingPeer,
};

// How loud the other person is right now (0..1), from the 1:1 call's
// receive statistics. Used only to animate the sound wave on screen; nothing
// leaves the phone. Returns 0 when there is no call or no audio yet.
let lastEnergy = null;
export async function remoteAudioLevel() {
  const pc = webrtc.pc;
  if (!pc || !pc.getStats) { lastEnergy = null; return 0; }
  try {
    const report = await pc.getStats();
    let level = 0;
    let found = false;
    report.forEach((st) => {
      if (found || !st || st.type !== 'inbound-rtp') return;
      if ((st.kind || st.mediaType) !== 'audio') return;
      found = true;
      const e = Number(st.totalAudioEnergy);
      const d = Number(st.totalSamplesDuration);
      if (isFinite(e) && isFinite(d) && lastEnergy && d > lastEnergy.d) {
        // Mean power over the last interval -> RMS amplitude.
        level = Math.sqrt(Math.max(0, (e - lastEnergy.e) / (d - lastEnergy.d)));
      } else if (isFinite(Number(st.audioLevel))) {
        level = Number(st.audioLevel);
      }
      if (isFinite(e) && isFinite(d)) lastEnergy = { e, d };
    });
    if (!found) lastEnergy = null;
    return Math.max(0, Math.min(1, level));
  } catch (_) {
    return 0;
  }
}
