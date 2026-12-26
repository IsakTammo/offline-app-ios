//  CallManager.swift
//  Offline — native call core (CallKit + PushKit + call tones).
//
//  ONE long-lived singleton, created at app launch from AppDelegate (before the
//  React Native bridge exists). This matters because:
//   • iOS delivers a VoIP push to whichever PKPushRegistry exists. If the
//     registry is only created once JS has loaded, a push on a cold start can
//     arrive with no CallKit provider ready → iOS kills the app and, after a
//     few such failures, stops delivering VoIP pushes to it at all.
//   • Every VoIP push MUST be reported to CallKit synchronously.
//
//  The RN bridge modules (CallKitModule / PushModule) are thin wrappers that
//  forward to this object. Events raised before JS is listening are buffered,
//  and JS can always ask for the current call list (getPendingCalls).
//
//  VoIP push payload (server/push.go sendVoIPPush):
//    { caller_id, call_kind: audio|video|group_audio|group_video, caller_name, offer? }

import Foundation
import UIKit
import CallKit
import PushKit
import AVFoundation
import UserNotifications
#if canImport(WebRTC)
import WebRTC
#endif

@objc(CallManager)
public class CallManager: NSObject, CXProviderDelegate, PKPushRegistryDelegate {

  @objc public static let shared = CallManager()

  private let provider: CXProvider
  private let callController = CXCallController()
  private var voipRegistry: PKPushRegistry?
  private var didSetup = false

  // Push tokens
  private var voipToken: String?
  private var alertToken: String?
  private var voipWaiters: [(String) -> Void] = []
  private var alertWaiters: [(String) -> Void] = []

  // Calls reported to CallKit: uuid -> info dictionary (sent to JS as-is)
  private var calls: [String: [String: Any]] = [:]
  /// Is a call ringing or going on? (main thread)
  @objc static var inCall: Bool { !shared.calls.isEmpty }
  // Calls the APP asked to end — their CXEndCallAction must not echo back to JS
  private var appEndedCalls = Set<String>()
  // Calls the app itself answered (in-app Accept): no answerCall echo to JS.
  private var appAnsweredCalls = Set<String>()

  // Time to tell the other side that a call ended (stayAwake)
  private var awakeTask: UIBackgroundTaskIdentifier = .invalid
  private var awakeTimer: DispatchWorkItem?

  // JS event sink (attached by CallKitModule while JS listens)
  private var eventSink: ((String, [String: Any]) -> Void)?
  private var pendingEvents: [(String, [String: Any])] = []

  // Tones (ringback / ringtone) and the short message sound
  private var tonePlayer: AVAudioPlayer?
  private var notifyPlayer: AVAudioPlayer?

  private override init() {
    let config = CXProviderConfiguration()
    config.supportsVideo = true
    config.maximumCallGroups = 1
    config.maximumCallsPerCallGroup = 1
    config.supportedHandleTypes = [.generic]
    config.includesCallsInRecents = false
    if Bundle.main.url(forResource: "offline_ring", withExtension: "aiff") != nil {
      config.ringtoneSound = "offline_ring.aiff"
    }
    provider = CXProvider(configuration: config)
    super.init()
    #if canImport(WebRTC)
    // Call audio starts only when iOS hands it over (CallKit didActivate).
    // Without this WebRTC tried to start the microphone/speaker itself the
    // moment a call was answered on the lock screen, before iOS allowed it,
    // and the call stayed silent for several seconds until it recovered.
    RTCAudioSession.sharedInstance().useManualAudio = true
    RTCAudioSession.sharedInstance().isAudioEnabled = false
    #endif
    provider.setDelegate(self, queue: nil)
    NotificationCenter.default.addObserver(
      self, selector: #selector(appBecameActive),
      name: UIApplication.didBecomeActiveNotification, object: nil)
    NotificationCenter.default.addObserver(
      self, selector: #selector(audioInterrupted(_:)),
      name: AVAudioSession.interruptionNotification, object: nil)
    NotificationCenter.default.addObserver(
      self, selector: #selector(captureSessionStarted(_:)),
      name: .AVCaptureSessionDidStartRunning, object: nil)
  }

  // Keep the call camera running when the app goes to the Home Screen (iOS
  // 16+, for VoIP apps), so the other side keeps seeing you instead of a
  // frozen frame. WebRTC owns the capture session; we just flip the switch
  // on it as soon as it starts.
  @objc private func captureSessionStarted(_ note: Notification) {
    guard let session = note.object as? AVCaptureSession else { return }
    if #available(iOS 16.0, *) {
      if session.isMultitaskingCameraAccessSupported && !session.isMultitaskingCameraAccessEnabled {
        session.beginConfiguration()
        session.isMultitaskingCameraAccessEnabled = true
        session.commitConfiguration()
      }
    }
  }

  // Something else (another app's video, Siri, an alarm) took the audio
  // session. When it gives it back, turn the call's audio on again — before,
  // both sides stayed silent for the rest of the call.
  @objc private func audioInterrupted(_ note: Notification) {
    guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
          let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
    if type == .ended {
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [weak self] in self?.resumeCallAudio() }
    }
  }

  private func resumeCallAudio() {
    // Only for a call in progress (not one that is still ringing).
    if !calls.values.contains(where: { ($0["answered"] as? Bool) == true }) { return }
    let session = AVAudioSession.sharedInstance()
    configureCallAudioSession()
    try? session.setActive(true)
    #if canImport(WebRTC)
    RTCAudioSession.sharedInstance().isAudioEnabled = true
    #endif
  }

  // MARK: - Launch

  @objc public func setupAtLaunch() {
    if didSetup { return }
    didSetup = true
    let registry = PKPushRegistry(queue: DispatchQueue.main)
    registry.delegate = self
    registry.desiredPushTypes = [.voIP]
    voipRegistry = registry

    UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in
      DispatchQueue.main.async {
        UIApplication.shared.registerForRemoteNotifications()
      }
    }
  }

  @objc private func appBecameActive() {
    resumeCallAudio()
    if #available(iOS 16.0, *) {
      UNUserNotificationCenter.current().setBadgeCount(0) { _ in }
    } else {
      UIApplication.shared.applicationIconBadgeNumber = 0
    }
  }

  // MARK: - Tokens

  @objc(setAlertTokenData:)
  public func setAlertTokenData(_ data: Data) {
    let token = data.map { String(format: "%02x", $0) }.joined()
    alertToken = token
    let waiters = alertWaiters
    alertWaiters.removeAll()
    waiters.forEach { $0(token) }
    emit("pushToken", ["kind": "alert", "token": token])
  }

  func getAlertToken(_ cb: @escaping (String) -> Void) {
    if let t = alertToken { cb(t); return }
    alertWaiters.append(cb)
    DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in
      guard let self = self, !self.alertWaiters.isEmpty else { return }
      let waiters = self.alertWaiters
      self.alertWaiters.removeAll()
      waiters.forEach { $0(self.alertToken ?? "") }
    }
  }

  func getVoipToken(_ cb: @escaping (String) -> Void) {
    if let t = voipToken { cb(t); return }
    voipWaiters.append(cb)
    DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in
      guard let self = self, !self.voipWaiters.isEmpty else { return }
      let waiters = self.voipWaiters
      self.voipWaiters.removeAll()
      waiters.forEach { $0(self.voipToken ?? "") }
    }
  }

  // MARK: - JS events

  func attachSink(_ sink: @escaping (String, [String: Any]) -> Void) {
    eventSink = sink
    // Give JS a moment to register all its listeners before flushing.
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { [weak self] in
      guard let self = self, let s = self.eventSink else { return }
      let pending = self.pendingEvents
      self.pendingEvents.removeAll()
      pending.forEach { s($0.0, $0.1) }
    }
  }

  func detachSink() { eventSink = nil }

  private func emit(_ name: String, _ body: [String: Any]) {
    DispatchQueue.main.async {
      if let s = self.eventSink {
        s(name, body)
      } else {
        self.pendingEvents.append((name, body))
        if self.pendingEvents.count > 40 { self.pendingEvents.removeFirst() }
      }
    }
  }

  func pendingCalls() -> [[String: Any]] {
    return Array(calls.values)
  }

  // MARK: - Helpers

  static func shortId(_ id: String) -> String {
    if id.count <= 12 { return id.isEmpty ? "Offline" : id }
    return String(id.prefix(6)) + "…" + String(id.suffix(4))
  }

  // A call that arrived by push shows "Offline" at first: the push no longer
  // says who is calling (the server does not know). Once the app has opened
  // the call offer it fills in the real name here.
  @objc public func updateCall(uuid: String, handle: String, callerId: String, hasVideo: Bool) {
    guard let u = UUID(uuidString: uuid), var info = calls[uuid] else { return }
    if !handle.isEmpty { info["handle"] = handle }
    if !callerId.isEmpty { info["callerId"] = callerId }
    info["hasVideo"] = hasVideo
    calls[uuid] = info
    provider.reportCall(with: u, updated: makeUpdate(handle: (info["handle"] as? String) ?? handle, hasVideo: hasVideo))
  }

  private func makeUpdate(handle: String, hasVideo: Bool) -> CXCallUpdate {
    let update = CXCallUpdate()
    update.remoteHandle = CXHandle(type: .generic, value: handle)
    update.localizedCallerName = handle
    update.hasVideo = hasVideo
    update.supportsGrouping = false
    update.supportsUngrouping = false
    update.supportsHolding = false
    update.supportsDTMF = false
    return update
  }

  private func configureCallAudioSession() {
    let session = AVAudioSession.sharedInstance()
    try? session.setCategory(.playAndRecord, mode: .voiceChat, options: [.allowBluetooth])
  }

  // MARK: - Incoming calls

  func reportIncoming(uuid: String, handle: String, hasVideo: Bool, callerId: String) {
    guard let u = UUID(uuidString: uuid) else { return }
    if calls[uuid] != nil { return }
    let name = handle.isEmpty ? CallManager.shortId(callerId) : handle
    let info: [String: Any] = [
      "uuid": uuid, "callerId": callerId, "hasVideo": hasVideo, "handle": name,
      "answered": false, "at": Date().timeIntervalSince1970 * 1000, "fromPush": false,
    ]
    calls[uuid] = info
    provider.reportNewIncomingCall(with: u, update: makeUpdate(handle: name, hasVideo: hasVideo)) { [weak self] error in
      if error != nil { self?.calls.removeValue(forKey: uuid) }
    }
  }

  func endCall(uuid: String) {
    guard let u = UUID(uuidString: uuid), calls[uuid] != nil else { return }
    appEndedCalls.insert(uuid)
    callController.request(CXTransaction(action: CXEndCallAction(call: u))) { [weak self] error in
      if error != nil {
        DispatchQueue.main.async {
          self?.provider.reportCall(with: u, endedAt: Date(), reason: .remoteEnded)
          self?.calls.removeValue(forKey: uuid)
          self?.appEndedCalls.remove(uuid)
        }
      }
    }
  }

  // The user accepted in the app while CallKit was ringing: answer the system
  // call too (keeps it a CallKit call, so other apps can't take its audio).
  func answerCall(uuid: String) {
    guard let u = UUID(uuidString: uuid), calls[uuid] != nil else { return }
    appAnsweredCalls.insert(uuid)
    callController.request(CXTransaction(action: CXAnswerCallAction(call: u))) { [weak self] error in
      if error != nil { DispatchQueue.main.async { self?.appAnsweredCalls.remove(uuid) } }
    }
  }

  func reportEnded(uuid: String, reason: String) {
    guard let u = UUID(uuidString: uuid), calls[uuid] != nil else { return }
    let r: CXCallEndedReason
    switch reason {
    case "unanswered": r = .unanswered
    case "answeredElsewhere": r = .answeredElsewhere
    case "declinedElsewhere": r = .declinedElsewhere
    case "failed": r = .failed
    default: r = .remoteEnded
    }
    provider.reportCall(with: u, endedAt: Date(), reason: r)
    calls.removeValue(forKey: uuid)
  }

  // Safety net: a call that never went through a system call screen (both
  // people called each other at the same moment) gets no didActivate, so its
  // audio would stay off. JS calls this shortly after the call connects.
  func ensureCallAudio() {
    #if canImport(WebRTC)
    let rtc = RTCAudioSession.sharedInstance()
    if rtc.isAudioEnabled { return }
    let session = AVAudioSession.sharedInstance()
    configureCallAudioSession()
    try? session.setActive(true)
    rtc.audioSessionDidActivate(session)
    rtc.isAudioEnabled = true
    #endif
  }

  func reportConnected(uuid: String) {
    guard let u = UUID(uuidString: uuid), let info = calls[uuid] else { return }
    if (info["outgoing"] as? Bool) == true {
      provider.reportOutgoingCall(with: u, connectedAt: Date())
    }
  }

  func startOutgoing(uuid: String, handle: String, hasVideo: Bool) {
    guard let u = UUID(uuidString: uuid) else { return }
    calls[uuid] = ["uuid": uuid, "handle": handle, "hasVideo": hasVideo, "outgoing": true, "answered": true]
    let action = CXStartCallAction(call: u, handle: CXHandle(type: .generic, value: handle))
    action.isVideo = hasVideo
    callController.request(CXTransaction(action: action)) { _ in }
  }

  // MARK: - Tones

  func playTone(name: String, loop: Bool, speaker: Bool, kind: String) {
    let ns = name as NSString
    let base = ns.deletingPathExtension
    let ext = ns.pathExtension.isEmpty ? "mp3" : ns.pathExtension
    guard let url = Bundle.main.url(forResource: base, withExtension: ext) else { return }
    let session = AVAudioSession.sharedInstance()

    if kind == "notify" {
      // Short message blip. Never disturb an active call's audio session.
      if session.category != .playAndRecord {
        try? session.setCategory(.ambient, options: [.mixWithOthers])
        try? session.setActive(true)
      }
      notifyPlayer = try? AVAudioPlayer(contentsOf: url)
      notifyPlayer?.volume = 0.8
      notifyPlayer?.prepareToPlay()
      notifyPlayer?.play()
      return
    }

    stopTone()
    do {
      var opts: AVAudioSession.CategoryOptions = [.allowBluetooth]
      if speaker { opts.insert(.defaultToSpeaker) }
      try session.setCategory(.playAndRecord, mode: .default, options: opts)
      try session.setActive(true)
      try session.overrideOutputAudioPort(speaker ? .speaker : .none)
    } catch {}
    tonePlayer = try? AVAudioPlayer(contentsOf: url)
    tonePlayer?.numberOfLoops = loop ? -1 : 0
    tonePlayer?.volume = 1.0
    tonePlayer?.prepareToPlay()
    tonePlayer?.play()
  }

  func stopTone() {
    tonePlayer?.stop()
    tonePlayer = nil
  }

  // MARK: - PKPushRegistryDelegate

  public func pushRegistry(_ registry: PKPushRegistry, didUpdate pushCredentials: PKPushCredentials, for type: PKPushType) {
    let token = pushCredentials.token.map { String(format: "%02x", $0) }.joined()
    voipToken = token
    let waiters = voipWaiters
    voipWaiters.removeAll()
    waiters.forEach { $0(token) }
    emit("pushToken", ["kind": "voip", "token": token])
  }

  public func pushRegistry(_ registry: PKPushRegistry, didInvalidatePushTokenFor type: PKPushType) {
    voipToken = nil
  }

  public func pushRegistry(_ registry: PKPushRegistry,
                           didReceiveIncomingPushWith payload: PKPushPayload,
                           for type: PKPushType,
                           completion: @escaping () -> Void) {
    let dict = payload.dictionaryPayload
    let callerId = (dict["caller_id"] as? String) ?? ""
    let kind = (dict["call_kind"] as? String) ?? "audio"
    var name = (dict["caller_name"] as? String) ?? ""
    // The caller's name straight away, from the one-time caller hint (only
    // this phone can read it). Without one: a neutral text, never "Offline".
    if let hint = dict["caller_hint"] as? String, !hint.isEmpty, let known = SecureStore.callerName(hint: hint) {
      name = known
    } else if name.isEmpty || name == "Offline" {
      name = callerId.isEmpty ? "Incoming call" : CallManager.shortId(callerId)
    }
    let hasVideo = kind.contains("video")
    let uuid = UUID()
    let id = uuid.uuidString
    let info: [String: Any] = [
      "uuid": id, "callerId": callerId, "callKind": kind, "hasVideo": hasVideo,
      "handle": name, "answered": false, "at": Date().timeIntervalSince1970 * 1000,
      "fromPush": true, "isGroup": kind.hasPrefix("group"), "hint": (dict["caller_hint"] as? String) ?? "",
    ]
    calls[id] = info
    // REQUIRED: report to CallKit before returning from this callback.
    provider.reportNewIncomingCall(with: uuid, update: makeUpdate(handle: name, hasVideo: hasVideo)) { [weak self] error in
      if error != nil {
        self?.calls.removeValue(forKey: id)
      } else {
        self?.emit("voipPush", info)
      }
      completion()
    }
  }

  // iOS puts the app back to sleep as soon as a call is declined or ended on
  // the lock screen, often before the other side has been told: their phone
  // went on ringing. Ask for a little time to send it.
  private func stayAwake(seconds: Double) {
    awakeTimer?.cancel()
    if awakeTask == .invalid {
      awakeTask = UIApplication.shared.beginBackgroundTask(withName: "call ended") { [weak self] in
        self?.sleepAgain()
      }
    }
    let timer = DispatchWorkItem { [weak self] in self?.sleepAgain() }
    awakeTimer = timer
    DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: timer)
  }

  private func sleepAgain() {
    awakeTimer?.cancel()
    awakeTimer = nil
    if awakeTask == .invalid { return }
    UIApplication.shared.endBackgroundTask(awakeTask)
    awakeTask = .invalid
  }

  // MARK: - CXProviderDelegate

  public func providerDidReset(_ provider: CXProvider) {
    calls.removeAll()
    appEndedCalls.removeAll()
    stopTone()
  }

  public func provider(_ provider: CXProvider, perform action: CXAnswerCallAction) {
    let id = action.callUUID.uuidString
    var info = calls[id] ?? ["uuid": id]
    info["answered"] = true
    calls[id] = info
    configureCallAudioSession()
    if appAnsweredCalls.contains(id) {
      appAnsweredCalls.remove(id)
    } else {
      emit("answerCall", info)
    }
    action.fulfill()
  }

  public func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
    stayAwake(seconds: 20)
    let id = action.callUUID.uuidString
    let info = calls[id] ?? ["uuid": id]
    calls.removeValue(forKey: id)
    if appEndedCalls.contains(id) {
      appEndedCalls.remove(id)
    } else {
      emit("endCall", info)
    }
    action.fulfill()
  }

  public func provider(_ provider: CXProvider, perform action: CXSetMutedCallAction) {
    emit("muteCall", ["uuid": action.callUUID.uuidString, "muted": action.isMuted])
    action.fulfill()
  }

  public func provider(_ provider: CXProvider, perform action: CXStartCallAction) {
    configureCallAudioSession()
    action.fulfill()
    provider.reportOutgoingCall(with: action.callUUID, startedConnectingAt: nil)
  }

  public func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) {
    #if canImport(WebRTC)
    RTCAudioSession.sharedInstance().audioSessionDidActivate(audioSession)
    RTCAudioSession.sharedInstance().isAudioEnabled = true
    #endif
  }

  public func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
    #if canImport(WebRTC)
    RTCAudioSession.sharedInstance().audioSessionDidDeactivate(audioSession)
    RTCAudioSession.sharedInstance().isAudioEnabled = false
    #endif
  }
}
