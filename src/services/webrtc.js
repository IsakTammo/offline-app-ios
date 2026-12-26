import {
  RTCPeerConnection,
  RTCSessionDescription,
  RTCIceCandidate,
  mediaDevices,
  permissions,
} from 'react-native-webrtc';
import { CallKit } from '../native/CallKitModule';
import { AudioSession } from '../native/AudioSessionModule';
import { crypto } from './crypto';
import { findWay, getIceConfig } from './turn';
import { steady } from './steady';

class WebRTCService {
  constructor() {
    this.pc = null;
    this.localStream = null;
    this.remoteStream = null;
    this.callUUID = null;
    this.onRemoteStream = null;
    this.onLocalStream = null;
    this.onIceCandidate = null;
    this.onConnectionStateChange = null;
    this._pendingIce = [];
    this._remoteDescSet = false;
    this._prepared = null; // { callId, pc }
    this._epoch = 0; // +1 per ended call: unfinished setup of an old call stops
    this._held = false; // nothing of ours is sent until the call is accepted
    this._heldVideo = null;
    this._ctl = null; // small data channel between the two apps
    this._ctlOut = [];
  }

  // ---- connecting while it rings (see callSession preConnect) ----
  /** True if the microphone may be used without asking (never ask while ringing). */
  async micAllowed() {
    try { return (await permissions.query({ name: 'microphone' })) === 'granted'; } catch (e) { return false; }
  }

  /** Call before getLocalStream: tracks start switched off. */
  hold() { this._held = true; }

  /** Caller, once the offer is made: send no picture until accepted (the own preview keeps running). */
  async holdVideo() {
    if (!this.pc || !this._held) return;
    const sender = this.pc.getSenders().find((s) => s.track && s.track.kind === 'video');
    if (!sender) return;
    this._heldVideo = { sender, track: sender.track };
    await sender.replaceTrack(null);
  }

  /** The call is accepted: microphone (unless muted) and picture on. */
  release(muted) {
    this._held = false;
    this.setMuted(!!muted);
    const v = this._heldVideo;
    this._heldVideo = null;
    if (v) v.sender.replaceTrack(v.track).catch(() => {});
  }

  openControl(onMessage) {
    const ch = this.pc.createDataChannel('ctl', { negotiated: true, id: 0, ordered: true });
    this._ctl = ch;
    this._ctlOut = [];
    ch.onopen = () => {
      if (this._ctl !== ch) return;
      const out = this._ctlOut;
      this._ctlOut = [];
      out.forEach((m) => { try { ch.send(m); } catch (e) {} });
    };
    ch.onmessage = (ev) => { if (this._ctl === ch) onMessage(String(ev.data)); };
  }

  sendControl(msg) {
    const ch = this._ctl;
    if (!ch) return;
    if (ch.readyState === 'open') { try { ch.send(msg); } catch (e) {} } else this._ctlOut.push(msg);
  }

  /**
   * The connection did not come up, or broke: look for a call server that
   * answers. Resolves an offer for the other end, null if there is none now.
   */
  async anotherWay() {
    const { pc } = this;
    if (!pc) return null;
    const via = await findWay(pc, this.theirs);
    if (!via || this.pc !== pc) return null;
    this.via = via;
    return this.createOffer({ iceRestart: true });
  }

  // While a call rings: find our network routes and log in to the relay ahead
  // of time, so answering doesn't wait for it. Nothing is sent to the caller.
  async prepare(callId, theirs = 0) {
    if (this.pc || (this._prepared && this._prepared.callId === callId)) return;
    this.dropPrepared();
    const slot = { callId, pc: null };
    this._prepared = slot;
    try {
      const { via, ...iceConfig } = await getIceConfig(theirs);
      if (this._prepared === slot && !this.pc) { slot.pc = new RTCPeerConnection(iceConfig); slot.via = via; }
    } catch (e) {
      if (this._prepared === slot) this._prepared = null;
    }
  }

  dropPrepared() {
    const p = this._prepared;
    this._prepared = null;
    if (p && p.pc) { try { p.pc.close(); } catch (e) {} }
  }

  /** theirs: the gate they go by, if they have said so (see callGate in gates.js). */
  async createPeerConnection(callId, theirs = 0) {
    if (this.pc) return this.pc;
    const ready = this._prepared;
    let pc = null;
    if (ready && ready.pc && callId && ready.callId === callId) {
      pc = ready.pc;
      this.via = ready.via;
      this._prepared = null;
    } else {
      this.dropPrepared();
      const epoch = this._epoch;
      const { via, ...iceConfig } = await getIceConfig(theirs);
      if (epoch !== this._epoch) throw new Error('call over');
      if (this.pc) return this.pc;
      pc = new RTCPeerConnection(iceConfig);
      this.via = via;
    }
    this.pc = pc;
    this.theirs = theirs;

    pc.onicecandidate = (event) => {
      if (event.candidate && this.onIceCandidate) {
        this.onIceCandidate(event.candidate);
      }
    };

    pc.ontrack = (event) => {
      const stream = (event.streams && event.streams[0]) || null;
      if (stream) {
        this.remoteStream = stream;
        if (this.onRemoteStream) this.onRemoteStream(stream);
      }
    };

    pc.onconnectionstatechange = () => {
      if (this.pc !== pc) return;
      if (this.onConnectionStateChange) this.onConnectionStateChange(pc.connectionState);
    };

    return pc;
  }

  async getLocalStream(video = false) {
    const constraints = {
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: video
        ? { facingMode: 'user', width: { ideal: 720 }, height: { ideal: 1280 }, frameRate: { ideal: 30 } }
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
    if (this.pc) {
      this.localStream.getTracks().forEach((track) => this.pc.addTrack(track, this.localStream));
    }
    return this.localStream;
  }

  async createOffer(opts = {}) {
    if (!this.pc) await this.createPeerConnection();
    const offer = await this.pc.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: true, ...opts });
    await this.pc.setLocalDescription(offer);
    return this.pc.localDescription || offer;
  }

  async createAnswer() {
    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);
    return this.pc.localDescription || answer;
  }

  async setRemoteDescription(sdp) {
    if (!sdp || !sdp.type || !sdp.sdp) return;
    if (!this.pc) await this.createPeerConnection();
    // Only accept an answer while we are actually waiting for one (glare /
    // duplicate replays would otherwise throw and tear the call down).
    if (sdp.type === 'answer' && this.pc.signalingState !== 'have-local-offer') return;
    await this.pc.setRemoteDescription(new RTCSessionDescription({ type: sdp.type, sdp: steady(sdp.sdp) }));
    this._remoteDescSet = true;
    if (sdp.via) this.theirs = sdp.via;
    const pending = this._pendingIce;
    this._pendingIce = [];
    for (const c of pending) {
      await this.pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {});
    }
  }

  // Mid-call renegotiation offer from the peer: they turned video on, or the
  // connection broke (anotherWay). Then the call server that is gone may be ours.
  async handleRenegotiation(sdp) {
    const { pc } = this;
    if (!pc || !sdp) return null;
    if (sdp.via) this.theirs = sdp.via;
    if (['disconnected', 'failed'].includes(pc.connectionState)) {
      const via = await findWay(pc, this.theirs);
      if (this.pc !== pc) return null;
      if (via) this.via = via;
    }
    await this.pc.setRemoteDescription(new RTCSessionDescription({ type: sdp.type, sdp: steady(sdp.sdp) }));
    return this.createAnswer();
  }

  async addIceCandidate(candidate) {
    if (!candidate || !candidate.candidate) return;
    if (!this.pc || !this._remoteDescSet) {
      this._pendingIce.push(candidate);
      return;
    }
    await this.pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(() => {});
  }

  setMuted(muted) {
    if (this._held) return; // still off; release() applies it
    if (this.localStream) {
      this.localStream.getAudioTracks().forEach((track) => { track.enabled = !muted; });
    }
  }

  hasLocalVideo() {
    return !!(this.localStream && this.localStream.getVideoTracks().length);
  }

  setVideoEnabled(enabled) {
    if (this.localStream) {
      this.localStream.getVideoTracks().forEach((track) => { track.enabled = enabled; });
    }
  }

  // Add a camera track to a call that started as audio-only; returns a
  // renegotiation offer to send to the peer.
  async addVideo() {
    if (!this.pc || !this.localStream) return null;
    const camStream = await mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 720 }, height: { ideal: 1280 }, frameRate: { ideal: 30 } },
      audio: false,
    });
    const track = camStream.getVideoTracks()[0];
    if (!track) return null;
    this.localStream.addTrack(track);
    this.pc.addTrack(track, this.localStream);
    if (this.onLocalStream) this.onLocalStream(this.localStream);
    return this.createOffer();
  }

  async switchCamera() {
    const videoTrack = this.localStream && this.localStream.getVideoTracks()[0];
    if (videoTrack && videoTrack._switchCamera) videoTrack._switchCamera();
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

  isActive() {
    return !!this.pc;
  }

  async endCall() {
    this._epoch += 1;
    this._held = false;
    this._heldVideo = null;
    this._ctl = null;
    this._ctlOut = [];
    this.dropPrepared();
    const uuid = this.callUUID;
    this.callUUID = null;
    if (uuid) CallKit.endCall(uuid);

    if (this.localStream) {
      this.localStream.getTracks().forEach((track) => { try { track.stop(); } catch (e) {} });
      this.localStream = null;
    }
    if (this.pc) {
      const pc = this.pc;
      this.pc = null;
      try { pc.close(); } catch (e) {}
    }
    this.remoteStream = null;
    this._pendingIce = [];
    this._remoteDescSet = false;
    this.onRemoteStream = null;
    this.onLocalStream = null;
    this.onIceCandidate = null;
    this.onConnectionStateChange = null;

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

export default new WebRTCService();
