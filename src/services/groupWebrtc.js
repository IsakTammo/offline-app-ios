import {
  RTCPeerConnection,
  RTCSessionDescription,
  RTCIceCandidate,
  mediaDevices,
} from 'react-native-webrtc';
import { AudioSession } from '../native/AudioSessionModule';
import { CallKit } from '../native/CallKitModule';
import { findWay, getIceConfig } from './turn';
import { steady } from './steady';

export const MAX_GROUP_PEERS = 15; // others in a call, besides us
const PENDING_PEER_TTL_MS = 60000;

// Which description this is: a connection counts up for each one it makes.
function originOf(desc) {
  const m = /^o=\S+ (\S+) (\d+)/m.exec((desc && desc.sdp) || '');
  return m ? { session: m[1], version: Number(m[2]), type: desc.type } : null;
}

/**
 * Full-mesh group calls: one RTCPeerConnection per other participant.
 *
 * Who offers to whom:
 *   • the caller offers to every member (that offer RINGS them);
 *   • a member who joins answers every offer it has received, then offers
 *     (mesh:true, never rings) to every member it has no connection with yet.
 * Glare (two members offering each other at once) is resolved by id: the
 * larger id keeps its own offer, the smaller drops its own and answers.
 */
class GroupWebRTCService {
  constructor() {
    this.peers = {};
    this.localStream = null;
    this.callUUID = null;
    this.groupId = null;
    this.myId = null;
    this._orphanIce = {};
    this.onRemoteStream = null;
    this.onPeerState = null; // (peerId, state) => void
    this.onIceCandidate = null;
    this.onLocalStream = null;
    this.onControl = null; // (peerId, message) from another member's phone
    this.onNeedOffer = null; // (peerId) our camera is on and they don't know yet
    this._epoch = 0; // +1 per ended call: unfinished setup of an old call stops
    this._held = false; // our microphone stays off until we accept
  }

  // ---- connecting while it rings (see callSession preConnectGroup) ----
  /** Ringing phone, before getLocalStream: the microphone starts switched off. */
  hold() { this._held = true; }

  release(muted) {
    this._held = false;
    this.setMuted(!!muted);
  }

  /** Send this member nothing until they accept (others in the call hear us). */
  async holdPeer(peerId) {
    const peer = this.peers[peerId];
    if (!peer || peer.accepted) return;
    for (const sender of peer.pc.getSenders()) {
      if (!sender.track || peer.heldTracks.some((h) => h.sender === sender)) continue;
      peer.heldTracks.push({ sender, track: sender.track });
      await sender.replaceTrack(null);
    }
  }

  /** The call with this member is accepted: sound and picture on, show them. */
  acceptPeer(peerId) {
    const peer = this.peers[peerId];
    if (!peer || peer.accepted) return;
    peer.accepted = true;
    const held = peer.heldTracks;
    peer.heldTracks = [];
    for (const h of held) h.sender.replaceTrack(h.track).catch(() => {});
    if (peer.remoteStream && this.onRemoteStream) this.onRemoteStream(peerId, peer.remoteStream);
    this._fitVideo();
    if (this.onPeerState) this.onPeerState(peerId, peer.pc.connectionState);
  }

  sendControl(peerId, msg) {
    const peer = this.peers[peerId];
    const ch = peer && peer.ctl;
    if (!ch) return;
    if (ch.readyState === 'open') { try { ch.send(msg); } catch (e) {} } else peer.ctlOut.push(msg);
  }

  // We send our picture once to every member. The more there are, the smaller
  // each copy: their tiles are small too, and the phone and network keep up.
  _fitVideo() {
    const ids = Object.keys(this.peers).filter((id) => this.peers[id].accepted && this.peers[id].everConnected);
    const n = ids.length;
    if (!n) return;
    const maxBitrate = Math.round(Math.min(900000, Math.max(120000, 2400000 / n)));
    const scale = n <= 2 ? 1 : n <= 5 ? 1.5 : n <= 9 ? 2 : 3;
    for (const id of ids) {
      const peer = this.peers[id];
      if (peer.videoFit === maxBitrate) continue;
      try {
        const sender = peer.pc.getSenders().find((s) => s.track && s.track.kind === 'video');
        const params = sender && sender.getParameters();
        if (!params || !params.encodings || !params.encodings.length) continue;
        params.encodings[0].maxBitrate = maxBitrate;
        params.encodings[0].scaleResolutionDownBy = scale;
        peer.videoFit = maxBitrate;
        Promise.resolve(sender.setParameters(params)).catch(() => { peer.videoFit = 0; });
      } catch (e) {}
    }
  }

  _openControl(peerId, peer) {
    const ch = peer.pc.createDataChannel('ctl', { negotiated: true, id: 0, ordered: true });
    peer.ctl = ch;
    ch.onopen = () => {
      const out = peer.ctlOut;
      peer.ctlOut = [];
      out.forEach((m) => { try { ch.send(m); } catch (e) {} });
    };
    ch.onmessage = (ev) => { if (this.peers[peerId] === peer && this.onControl) this.onControl(peerId, String(ev.data)); };
  }

  // Our camera came on: tell this member as soon as the connection can take it.
  // Called again after every step that may have been in the way.
  offerIfNeeded(peerId) {
    if (this._canOfferCamera(peerId) && this.onNeedOffer) this.onNeedOffer(peerId);
  }

  _canOfferCamera(peerId) {
    const peer = this.peers[peerId];
    return !!peer && peer.needsOffer && peer.everConnected && peer.pc.signalingState === 'stable';
  }

  /** The offer that carries our camera, or null if it has to wait (or is sent). */
  async cameraOffer(peerId) {
    if (!this._canOfferCamera(peerId)) return null;
    const peer = this.peers[peerId];
    peer.needsOffer = false;
    try {
      const offer = await this.createOffer(peerId);
      await this.holdPeer(peerId);
      return offer;
    } catch (e) {
      peer.needsOffer = true;
      return null;
    }
  }

  reset(groupId, myId) {
    this.groupId = groupId;
    this.myId = myId;
  }

  async getLocalStream(video = false) {
    const constraints = {
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: video
        ? { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 960 }, frameRate: { ideal: 24 } }
        : false,
    };
    const epoch = this._epoch;
    let stream;
    try {
      stream = await mediaDevices.getUserMedia(constraints);
    } catch (e) {
      // The camera is unavailable while the phone is locked (a video call
      // answered from the lock screen): start with audio, video comes later.
      if (!video) throw e;
      stream = await mediaDevices.getUserMedia({ audio: constraints.audio, video: false });
    }
    if (epoch !== this._epoch) {
      stream.getTracks().forEach((t) => { try { t.stop(); } catch (e) {} });
      throw new Error('call over');
    }
    this.localStream = stream;
    if (this._held) stream.getAudioTracks().forEach((t) => { t.enabled = false; });
    if (this.onLocalStream) this.onLocalStream(this.localStream);
    return this.localStream;
  }

  // accepted:false = one side is still ringing: the connection is made, but
  // nothing is shown or sent yet.
  // theirs: the gate they go by, if they have said so (callGate in gates.js).
  async createPeerConnection(peerId, { accepted = true, theirs = 0 } = {}) {
    if (this.peers[peerId]) {
      const old = this.peers[peerId];
      // Candidates we haven't used yet may belong to the offer we answer now.
      if (!old.remoteDescSet && old.pendingIce.length) this._orphanIce[peerId] = old.pendingIce;
      try { old.pc.close(); } catch (e) {}
      delete this.peers[peerId];
    }
    if (Object.keys(this.peers).length >= MAX_GROUP_PEERS) return null;

    const epoch = this._epoch;
    const { via, ...iceConfig } = await getIceConfig(theirs);
    if (epoch !== this._epoch) throw new Error('call over');
    const pc = new RTCPeerConnection(iceConfig);
    const peerState = {
      pc,
      via,
      theirs,
      remoteStream: null,
      pendingIce: this._orphanIce[peerId] || [],
      remoteDescSet: false,
      createdAt: Date.now(),
      everConnected: false,
      accepted,
      heldTracks: [],
      ctl: null,
      ctlOut: [],
      acked: false,
      needsOffer: false,
      taken: null, // the last description we took from them (see originOf)
    };
    delete this._orphanIce[peerId];

    pc.onicecandidate = (event) => {
      if (event.candidate && this.onIceCandidate) this.onIceCandidate(peerId, event.candidate);
    };
    pc.ontrack = (event) => {
      const stream = (event.streams && event.streams[0]) || null;
      if (stream) {
        peerState.remoteStream = stream;
        if (peerState.accepted && this.onRemoteStream) this.onRemoteStream(peerId, stream);
      }
    };
    pc.onconnectionstatechange = () => {
      if (this.peers[peerId]?.pc !== pc) return;
      const st = pc.connectionState;
      if (st === 'connected') peerState.everConnected = true;
      if (peerState.accepted && this.onPeerState) this.onPeerState(peerId, st);
      if (st === 'connected') { this.offerIfNeeded(peerId); this._fitVideo(); }
      if (st === 'failed' || st === 'closed') this.removePeer(peerId);
    };
    if (this.localStream) {
      this.localStream.getTracks().forEach((track) => pc.addTrack(track, this.localStream));
    }
    if (!accepted) this._openControl(peerId, peerState);
    this.peers[peerId] = peerState;
    return pc;
  }

  // The connection to them broke: a call server that answers, and an offer
  // over it. null: there is none now.
  async anotherWay(peerId) {
    if (!(await this._findWay(peerId))) return null;
    return this.createOffer(peerId, { iceRestart: true });
  }
  async _findWay(peerId) {
    const peer = this.peers[peerId];
    if (!peer) return false;
    const via = await findWay(peer.pc, peer.theirs);
    if (via) peer.via = via;
    return !!via && this.peers[peerId] === peer;
  }
  viaOf(peerId) { return (this.peers[peerId] || {}).via; }

  async createOffer(peerId, more = {}) {
    const peer = this.peers[peerId];
    if (!peer) return null;
    const offer = await peer.pc.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: true, ...more });
    await peer.pc.setLocalDescription(offer);
    return peer.pc.localDescription || offer;
  }

  async createAnswer(peerId) {
    const peer = this.peers[peerId];
    if (!peer) return null;
    const answer = await peer.pc.createAnswer();
    await peer.pc.setLocalDescription(answer);
    return peer.pc.localDescription || answer;
  }

  async _applyRemote(peerId, sdp) {
    const peer = this.peers[peerId];
    if (!peer) return;
    await peer.pc.setRemoteDescription(new RTCSessionDescription({ type: sdp.type, sdp: steady(sdp.sdp) }));
    peer.remoteDescSet = true;
    if (sdp.via) peer.theirs = sdp.via;
    peer.taken = originOf(sdp);
    const pending = peer.pendingIce;
    peer.pendingIce = [];
    for (const c of pending) {
      await peer.pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {});
    }
  }

  // An offer from another participant. Returns the answer to send back, or
  // null if we keep our own offer (glare, we win).
  // re = they changed this same connection (camera on); fresh = they started over.
  async handleRemoteOffer(peerId, sdp, { accepted = true, re = false, fresh = false } = {}) {
    if (!sdp || !sdp.sdp) return null;
    const existing = this.peers[peerId];
    if (existing && !fresh) {
      const st = existing.pc.signalingState;
      if (st === 'have-local-offer' && String(this.myId) > String(peerId)) return null;
      if (this.isOld(peerId, sdp)) return null;
      if (existing.remoteDescSet && (existing.everConnected || re) && (st === 'stable' || st === 'have-local-offer')) {
        // Renegotiation on a live connection (e.g. they turned video on). If
        // both cameras came on at once, our own offer is rolled back here (see
        // enableImplicitRollback) and our answer carries our picture instead.
        // Or the connection broke, and the call server that is gone may be ours.
        if (['disconnected', 'failed'].includes(existing.pc.connectionState)) await this._findWay(peerId);
        await this._applyRemote(peerId, sdp);
        return this.createAnswer(peerId);
      }
      // The offer they gave up when they answered ours, arriving late.
      if (st === 'stable' && existing.taken && existing.taken.type === 'answer') return null;
      // We lose the tie-break: drop our offer, answer theirs on a fresh pc.
    }
    await this.createPeerConnection(peerId, { accepted, theirs: sdp.via });
    await this._applyRemote(peerId, sdp);
    return this.createAnswer(peerId);
  }

  async setRemoteDescription(peerId, sdp) {
    const peer = this.peers[peerId];
    if (!peer || !sdp || !sdp.sdp) return;
    if (sdp.type === 'answer' && peer.pc.signalingState !== 'have-local-offer') return;
    await this._applyRemote(peerId, sdp);
    this.offerIfNeeded(peerId);
  }

  // Older than what we last took from them, or the same? Signals can overtake
  // each other on the way, and answers are sent more than once. A late one must
  // not undo a newer one, or pass for the answer to an offer we made since: one
  // of us would never see the other's picture.
  isOld(peerId, sdp) {
    const last = this.peers[peerId] && this.peers[peerId].taken;
    const id = originOf(sdp);
    return !!(last && id && last.session === id.session && id.version <= last.version);
  }

  async addIceCandidate(peerId, candidate) {
    if (!candidate || !candidate.candidate) return;
    const peer = this.peers[peerId];
    if (!peer) {
      // Not connected to this member yet (their offer may still be waiting
      // for us to accept) — keep the candidate until the pc exists.
      (this._orphanIce[peerId] = this._orphanIce[peerId] || []).push(candidate);
      if (this._orphanIce[peerId].length > 60) this._orphanIce[peerId].shift();
      return;
    }
    if (!peer.remoteDescSet) { peer.pendingIce.push(candidate); return; }
    await peer.pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(() => {});
  }

  setMuted(muted) {
    if (this._held) return; // still off; release() applies it
    if (this.localStream) this.localStream.getAudioTracks().forEach((t) => { t.enabled = !muted; });
  }

  hasLocalVideo() {
    return !!(this.localStream && this.localStream.getVideoTracks().length);
  }

  setVideoEnabled(enabled) {
    if (this.localStream) this.localStream.getVideoTracks().forEach((t) => { t.enabled = enabled; });
  }

  // Turn the camera on in a call that started audio-only.
  async addVideo() {
    if (!this.localStream) return;
    const cam = await mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 960 } }, audio: false });
    const track = cam.getVideoTracks()[0];
    if (!track) return;
    this.localStream.addTrack(track);
    if (this.onLocalStream) this.onLocalStream(this.localStream);
    for (const peerId of Object.keys(this.peers)) {
      const peer = this.peers[peerId];
      try {
        peer.pc.addTrack(track, this.localStream);
        peer.needsOffer = true;
        await this.holdPeer(peerId);
        this.offerIfNeeded(peerId);
      } catch (e) {}
    }
  }

  async switchCamera() {
    const t = this.localStream && this.localStream.getVideoTracks()[0];
    if (t && t._switchCamera) t._switchCamera();
  }

  answerCall(uuid) {
    this.callUUID = uuid || null;
  }

  reportCallConnected() {
    if (this.callUUID) CallKit.reportCallConnected(this.callUUID);
  }

  startAudio(hasVideo) {
    AudioSession.startCall(hasVideo);
    AudioSession.setKeepScreenOn(true);
  }

  getRemoteStream(peerId) {
    return this.peers[peerId]?.remoteStream || null;
  }

  // Sound received from this member so far: { energy, seconds }. The growth
  // between two readings says how loud they were in between.
  async heardFrom(peerId) {
    const peer = this.peers[peerId];
    if (!peer) return null;
    const read = (report) => {
      let out = null;
      report.forEach((st) => {
        if (out || !st || st.type !== 'inbound-rtp' || (st.kind || st.mediaType) !== 'audio') return;
        const energy = Number(st.totalAudioEnergy);
        const seconds = Number(st.totalSamplesDuration);
        if (isFinite(energy) && isFinite(seconds)) out = { energy, seconds };
      });
      return out;
    };
    // The report for their sound alone is much smaller than the whole one.
    try {
      const receiver = peer.pc.getReceivers().find((r) => r.track && r.track.kind === 'audio');
      const out = receiver && read(await receiver.getStats());
      if (out) return out;
    } catch (e) {}
    try { return read(await peer.pc.getStats()); } catch (e) { return null; }
  }

  getConnectedPeerIds() {
    return Object.keys(this.peers).filter((id) => this.peers[id].pc.connectionState === 'connected');
  }

  // Peers that are connected, or still being set up within the grace period.
  pruneStalePeers() {
    const now = Date.now();
    for (const id of Object.keys(this.peers)) {
      const p = this.peers[id];
      const st = p.pc.connectionState;
      if (!p.accepted && now - p.createdAt > PENDING_PEER_TTL_MS) { this.removePeer(id); continue; }
      if (st === 'connected') continue;
      if (!p.everConnected && now - p.createdAt > PENDING_PEER_TTL_MS) this.removePeer(id);
      else if (p.everConnected && (st === 'disconnected') && now - (p.lostAt || (p.lostAt = now)) > 15000) this.removePeer(id);
    }
    this._fitVideo(); // every few seconds: people and cameras come and go
    return Object.keys(this.peers).length;
  }

  peerCount() {
    return Object.keys(this.peers).length;
  }

  isActive() {
    return !!this.localStream;
  }

  removePeer(peerId) {
    const peer = this.peers[peerId];
    delete this._orphanIce[peerId];
    if (peer) {
      delete this.peers[peerId];
      try { peer.pc.close(); } catch (e) {}
      if (this.onPeerState) this.onPeerState(peerId, 'closed');
    }
  }

  async endCall() {
    this._epoch += 1;
    this._held = false;
    this.onControl = null;
    this.onNeedOffer = null;
    const uuid = this.callUUID;
    this.callUUID = null;
    if (uuid) CallKit.endCall(uuid);
    if (this.localStream) {
      this.localStream.getTracks().forEach((t) => { try { t.stop(); } catch (e) {} });
      this.localStream = null;
    }
    const peers = this.peers;
    this.peers = {};
    this._orphanIce = {};
    for (const id of Object.keys(peers)) { try { peers[id].pc.close(); } catch (e) {} }
    this.groupId = null;
    this.onRemoteStream = null;
    this.onPeerState = null;
    this.onIceCandidate = null;
    this.onLocalStream = null;
    AudioSession.stopCall();
    AudioSession.setKeepScreenOn(false);
  }

  setSpeaker(enabled) {
    AudioSession.setSpeaker(enabled);
  }

  setCamera(on) {
    AudioSession.setCamera(on);
  }
}

export default new GroupWebRTCService();
