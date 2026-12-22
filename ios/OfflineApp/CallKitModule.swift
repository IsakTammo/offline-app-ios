//  CallKitModule.swift
//  Offline — React Native bridge over CallManager (CallKit + call tones).
//
//  JS interface (src/native/CallKitModule.js):
//    reportIncomingCall(uuid, handle, hasVideo, callerId)
//    endCall(uuid)                  — end a call we reported (no echo event)
//    reportCallEnded(uuid, reason)  — remote ended / unanswered / answeredElsewhere
//    reportCallConnected(uuid)
//    startCall(uuid, handle, hasVideo)
//    getPendingCalls() -> Promise<[{uuid, callerId, hasVideo, answered, ...}]>
//    playTone(name, loop, speaker, kind) / stopTone()
//    setCameraZoom(factor, front) -> Promise<applied factor>
//    getCameraZoomRange(front) -> Promise<{min, max}>
//    events: answerCall, endCall, muteCall, voipPush, pushToken

import Foundation
import AVFoundation
import AVKit
import Photos
import UIKit
import Security
import CryptoKit
// RCTEventEmitter / RCT* blocks come in via the bridging header.

@objc(CallKitModule)
class CallKitModule: RCTEventEmitter {

  private var hasListeners = false

  override init() {
    super.init()
    DispatchQueue.main.async { CallManager.shared.setupAtLaunch() }
  }

  override static func requiresMainQueueSetup() -> Bool { true }
  override func supportedEvents() -> [String]! {
    ["answerCall", "endCall", "muteCall", "voipPush", "pushToken"]
  }

  override func startObserving() {
    hasListeners = true
    DispatchQueue.main.async {
      CallManager.shared.attachSink { [weak self] name, body in
        guard let self = self, self.hasListeners else { return }
        self.sendEvent(withName: name, body: body)
      }
    }
  }

  override func stopObserving() {
    hasListeners = false
    DispatchQueue.main.async { CallManager.shared.detachSink() }
  }

  @objc(startCall:handle:hasVideo:)
  func startCall(_ uuid: String, handle: String, hasVideo: Bool) {
    DispatchQueue.main.async { CallManager.shared.startOutgoing(uuid: uuid, handle: handle, hasVideo: hasVideo) }
  }

  @objc(reportCallConnected:)
  func reportCallConnected(_ uuid: String) {
    DispatchQueue.main.async { CallManager.shared.reportConnected(uuid: uuid) }
  }

  @objc(reportIncomingCall:handle:hasVideo:callerId:)
  func reportIncomingCall(_ uuid: String, handle: String, hasVideo: Bool, callerId: String) {
    DispatchQueue.main.async {
      CallManager.shared.reportIncoming(uuid: uuid, handle: handle, hasVideo: hasVideo, callerId: callerId)
    }
  }

  @objc(answerCall:)
  func answerCall(_ uuid: String) {
    DispatchQueue.main.async { CallManager.shared.answerCall(uuid: uuid) }
  }

  @objc(endCall:)
  func endCall(_ uuid: String) {
    DispatchQueue.main.async { CallManager.shared.endCall(uuid: uuid) }
  }

  @objc(reportCallEnded:reason:)
  func reportCallEnded(_ uuid: String, reason: String) {
    DispatchQueue.main.async { CallManager.shared.reportEnded(uuid: uuid, reason: reason) }
  }

  @objc(updateCall:handle:callerId:hasVideo:)
  func updateCall(_ uuid: String, handle: String, callerId: String, hasVideo: Bool) {
    DispatchQueue.main.async { CallManager.shared.updateCall(uuid: uuid, handle: handle, callerId: callerId, hasVideo: hasVideo) }
  }

  @objc(getPendingCalls:rejecter:)
  func getPendingCalls(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
    DispatchQueue.main.async { resolve(CallManager.shared.pendingCalls()) }
  }

  @objc(playTone:loop:speaker:kind:)
  func playTone(_ name: String, loop: Bool, speaker: Bool, kind: String) {
    DispatchQueue.main.async { CallManager.shared.playTone(name: name, loop: loop, speaker: speaker, kind: kind) }
  }

  @objc(ensureCallAudio)
  func ensureCallAudio() {
    DispatchQueue.main.async { CallManager.shared.ensureCallAudio() }
  }

  @objc(stopTone)
  func stopTone() {
    DispatchQueue.main.async { CallManager.shared.stopTone() }
  }

  // ── Camera zoom ─────────────────────────────────────────────────────────
  // WebRTC's RTCCameraVideoCapturer captures from the wide-angle camera at the
  // given position; AVCaptureDevice instances are shared, so zooming that
  // device zooms the picture that is encoded and sent to the other side.
  private func callCamera(front: Bool) -> AVCaptureDevice? {
    AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: front ? .front : .back)
  }

  @objc(setCameraZoom:front:resolver:rejecter:)
  func setCameraZoom(_ factor: NSNumber, front: Bool,
                     resolver resolve: @escaping RCTPromiseResolveBlock,
                     rejecter reject: @escaping RCTPromiseRejectBlock) {
    guard let dev = callCamera(front: front) else { resolve(1); return }
    do {
      try dev.lockForConfiguration()
      let maxZ = min(dev.maxAvailableVideoZoomFactor, dev.activeFormat.videoMaxZoomFactor)
      let z = max(dev.minAvailableVideoZoomFactor, min(CGFloat(truncating: factor), maxZ))
      dev.ramp(toVideoZoomFactor: z, withRate: 8)
      dev.unlockForConfiguration()
      resolve(Double(z))
    } catch {
      resolve(Double(dev.videoZoomFactor))
    }
  }

  @objc(getCameraZoomRange:resolver:rejecter:)
  func getCameraZoomRange(_ front: Bool,
                          resolver resolve: @escaping RCTPromiseResolveBlock,
                          rejecter reject: @escaping RCTPromiseRejectBlock) {
    guard let dev = callCamera(front: front) else { resolve(["min": 1, "max": 1]); return }
    let maxZ = min(dev.maxAvailableVideoZoomFactor, dev.activeFormat.videoMaxZoomFactor)
    resolve(["min": Double(dev.minAvailableVideoZoomFactor), "max": Double(maxZ)])
  }

  // Voice notes: re-encode the (effect-processed) 16 kHz WAV as Opus in a CAF
  // container (~24 kbps). Resolves with the new file path.
  @objc(encodeVoice:resolver:rejecter:)
  func encodeVoice(_ wavPath: String,
                   resolver resolve: @escaping RCTPromiseResolveBlock,
                   rejecter reject: @escaping RCTPromiseRejectBlock) {
    DispatchQueue.global(qos: .userInitiated).async {
      do {
        let out = try CallKitModule.writeCompressed(from: URL(fileURLWithPath: wavPath))
        resolve(out.path)
      } catch {
        reject("encode_failed", error.localizedDescription, error)
      }
    }
  }

  // AAC in an .m4a file: small (~32 kbps) and plays everywhere AVPlayer does.
  private static func writeCompressed(from inURL: URL) throws -> URL {
    let input = try AVAudioFile(forReading: inURL)
    let fmt = input.processingFormat
    let outURL = inURL.deletingPathExtension().appendingPathExtension("m4a")
    try? FileManager.default.removeItem(at: outURL)
    let settings: [String: Any] = [
      AVFormatIDKey: kAudioFormatMPEG4AAC,
      AVSampleRateKey: fmt.sampleRate,
      AVNumberOfChannelsKey: fmt.channelCount,
      AVEncoderBitRateKey: 32000,
    ]
    // The output file is finalised when it goes out of scope at the end of this function.
    let output = try AVAudioFile(forWriting: outURL, settings: settings,
                                 commonFormat: fmt.commonFormat, interleaved: fmt.isInterleaved)
    guard let buf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: 4096) else {
      throw NSError(domain: "voice", code: 1)
    }
    while input.framePosition < input.length {
      try input.read(into: buf)
      if buf.frameLength == 0 { break }
      try output.write(from: buf)
    }
    return outURL
  }

  // MARK: - Video messages
  //
  // prepareVideo: re-encode a picked video as H.264 MP4 small enough to send
  // (largest preset that fits maxBytes), plus a JPEG poster frame.
  // Resolves { path, size, duration, width, height, thumb }.
  @objc(prepareVideo:maxBytes:resolver:rejecter:)
  func prepareVideo(_ src: String, maxBytes: NSNumber,
                    resolver resolve: @escaping RCTPromiseResolveBlock,
                    rejecter reject: @escaping RCTPromiseRejectBlock) {
    let inURL: URL
    if src.hasPrefix("file://"), let u = URL(string: src) { inURL = u } else { inURL = URL(fileURLWithPath: src) }
    let asset = AVURLAsset(url: inURL)
    let limit = maxBytes.int64Value
    DispatchQueue.global(qos: .userInitiated).async {
      let duration = CMTimeGetSeconds(asset.duration)
      let presets = [AVAssetExportPreset1280x720, AVAssetExportPreset960x540,
                     AVAssetExportPresetMediumQuality, AVAssetExportPresetLowQuality]
      // Rough bitrates (bits/s) of those presets: start at the first that should fit.
      let rates: [Double] = [5_500_000, 3_000_000, 1_000_000, 300_000]
      var start = presets.count - 1
      for i in 0..<presets.count where duration.isFinite && duration * rates[i] / 8 <= Double(limit) * 0.85 {
        start = i
        break
      }
      CallKitModule.exportVideo(asset: asset, presets: presets, index: start, limit: limit) { outURL, err in
        guard let outURL = outURL else {
          reject("video_failed", err ?? "Could not convert video", nil)
          return
        }
        let attrs = try? FileManager.default.attributesOfItem(atPath: outURL.path)
        let size = (attrs?[.size] as? NSNumber)?.int64Value ?? 0
        let out = AVURLAsset(url: outURL)
        var width = 0.0, height = 0.0
        if let track = out.tracks(withMediaType: .video).first {
          let r = CGRect(origin: .zero, size: track.naturalSize).applying(track.preferredTransform)
          width = Double(abs(r.width)); height = Double(abs(r.height))
        }
        let dur = CMTimeGetSeconds(out.duration)
        let result: [String: Any] = [
          "path": outURL.path,
          "size": NSNumber(value: size),
          "duration": dur.isFinite ? dur : 0,
          "width": width,
          "height": height,
          "thumb": CallKitModule.posterFrame(out, seconds: dur.isFinite ? min(0.5, dur / 2) : 0) ?? "",
        ]
        resolve(result)
      }
    }
  }

  private static func exportVideo(asset: AVAsset, presets: [String], index: Int, limit: Int64,
                                  done: @escaping (URL?, String?) -> Void) {
    if index >= presets.count { done(nil, "Could not convert video"); return }
    let compatible = AVAssetExportSession.exportPresets(compatibleWith: asset)
    guard compatible.contains(presets[index]),
          let session = AVAssetExportSession(asset: asset, presetName: presets[index]) else {
      exportVideo(asset: asset, presets: presets, index: index + 1, limit: limit, done: done)
      return
    }
    let outURL = URL(fileURLWithPath: NSTemporaryDirectory())
      .appendingPathComponent("vid_\(UUID().uuidString).mp4")
    session.outputURL = outURL
    session.outputFileType = .mp4
    session.shouldOptimizeForNetworkUse = true
    session.exportAsynchronously {
      if session.status == .completed {
        let attrs = try? FileManager.default.attributesOfItem(atPath: outURL.path)
        let size = (attrs?[.size] as? NSNumber)?.int64Value ?? 0
        if size <= limit || index == presets.count - 1 {
          done(outURL, nil)
        } else {
          try? FileManager.default.removeItem(at: outURL)
          exportVideo(asset: asset, presets: presets, index: index + 1, limit: limit, done: done)
        }
      } else if index < presets.count - 1 {
        exportVideo(asset: asset, presets: presets, index: index + 1, limit: limit, done: done)
      } else {
        done(nil, session.error?.localizedDescription ?? "Could not convert video")
      }
    }
  }

  private static func posterFrame(_ asset: AVAsset, seconds: Double) -> String? {
    let gen = AVAssetImageGenerator(asset: asset)
    gen.appliesPreferredTrackTransform = true
    gen.maximumSize = CGSize(width: 480, height: 480)
    let t = CMTime(seconds: max(0, seconds), preferredTimescale: 600)
    guard let cg = try? gen.copyCGImage(at: t, actualTime: nil) else { return nil }
    return UIImage(cgImage: cg).jpegData(compressionQuality: 0.6)?.base64EncodedString()
  }

  // One short tap (Settings → Haptic feedback).
  @objc(haptic)
  func haptic() {
    DispatchQueue.main.async { UIImpactFeedbackGenerator(style: .medium).impactOccurred() }
  }

  // iOS removes the text from the clipboard itself after the given time.
  @objc(copyExpiring:seconds:)
  func copyExpiring(_ text: String, seconds: NSNumber) {
    DispatchQueue.main.async {
      UIPasteboard.general.setItems(
        [["public.utf8-plain-text": text]],
        options: [.expirationDate: Date().addingTimeInterval(seconds.doubleValue)]
      )
    }
  }

  // Full-screen system player for a video file on this phone.
  // "Save to this device": puts a copy in Photos, only when the person asks.
  // Add-only access: the app can't see what is already in the library.
  // src: the picture as base64, or the path of a video file.
  @objc(saveToPhotos:isVideo:resolver:rejecter:)
  func saveToPhotos(_ src: String, isVideo: Bool,
                    resolver resolve: @escaping RCTPromiseResolveBlock,
                    rejecter reject: @escaping RCTPromiseRejectBlock) {
    let photo: Data? = isVideo ? nil : Data(base64Encoded: src, options: .ignoreUnknownCharacters)
    let exists = isVideo ? FileManager.default.fileExists(atPath: src) : !(photo ?? Data()).isEmpty
    guard exists else {
      reject("missing", "nothing to save", nil)
      return
    }
    PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
      guard status == .authorized else {
        reject("denied", "no access to Photos", nil)
        return
      }
      PHPhotoLibrary.shared().performChanges({
        let request = PHAssetCreationRequest.forAsset()
        if let photo = photo {
          request.addResource(with: .photo, data: photo, options: nil)
        } else {
          request.addResource(with: .video, fileURL: URL(fileURLWithPath: src), options: nil)
        }
      }, completionHandler: { ok, error in
        if ok {
          resolve(true)
        } else {
          reject("failed", "could not save", error)
        }
      })
    }
  }

  @objc(playVideo:)
  func playVideo(_ path: String) {
    DispatchQueue.main.async {
      let url = path.hasPrefix("file://") ? (URL(string: path) ?? URL(fileURLWithPath: path)) : URL(fileURLWithPath: path)
      let session = AVAudioSession.sharedInstance()
      // Don't touch the audio session during a call.
      if session.category != .playAndRecord {
        try? session.setCategory(.playback, mode: .moviePlayback, options: [])
        try? session.setActive(true)
      }
      let player = AVPlayer(url: url)
      let vc = AVPlayerViewController()
      vc.player = player
      vc.modalPresentationStyle = .fullScreen
      var top: UIViewController? = UIApplication.shared.connectedScenes
        .compactMap { $0 as? UIWindowScene }
        .flatMap { $0.windows }
        .first { $0.isKeyWindow }?.rootViewController
      while let p = top?.presentedViewController { top = p }
      top?.present(vc, animated: true) { player.play() }
    }
  }
}

// MARK: - SecureStore
//
// The app's local database (MMKV) is encrypted with a random key that lives
// only in the iOS Keychain (protected by the device passcode / Secure
// Enclave, never backed up, never leaves this phone). JS reads it once at
// start-up, synchronously, before anything else touches storage.
//
// Also exposes the SHA-256 of the JavaScript bundle actually running, for
// Settings → Security ("Verifiable build").
@objc(SecureStore)
class SecureStore: NSObject {
  @objc static func requiresMainQueueSetup() -> Bool { false }

  private static let service = "org.offlineapp.storage"
  private static let account = "mmkv-key-v1"

  private static func baseQuery() -> [String: Any] {
    [kSecClass as String: kSecClassGenericPassword,
     kSecAttrService as String: service,
     kSecAttrAccount as String: account]
  }

  @objc func getStorageKey() -> NSString? {
    var q = SecureStore.baseQuery()
    q[kSecReturnData as String] = true
    q[kSecMatchLimit as String] = kSecMatchLimitOne
    var item: CFTypeRef?
    let status = SecItemCopyMatching(q as CFDictionary, &item)
    if status == errSecSuccess, let data = item as? Data, let key = String(data: data, encoding: .utf8) {
      return key as NSString
    }
    // Only create a key when there truly is none — not when the Keychain is
    // merely unavailable (phone not unlocked since reboot).
    guard status == errSecItemNotFound else { return nil }
    var bytes = [UInt8](repeating: 0, count: 12)
    guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { return nil }
    let key = Data(bytes).base64EncodedString() // 16 chars = MMKV's max key length
    var add = SecureStore.baseQuery()
    add[kSecValueData as String] = Data(key.utf8)
    add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    return SecItemAdd(add as CFDictionary, nil) == errSecSuccess ? key as NSString : nil
  }

  // MARK: P-256 (src/native/fastCrypto.js)
  //
  // The same operations the app otherwise does in JavaScript, in CryptoKit.
  // Everything is base64. nil = JS falls back to its own version.

  @objc func p256Keypair() -> NSString? {
    let key = P256.KeyAgreement.PrivateKey()
    let priv = key.rawRepresentation.base64EncodedString()
    let pub = key.publicKey.x963Representation.base64EncodedString()
    return (priv + "." + pub) as NSString
  }

  @objc(p256Ecdh:pub:)
  func p256Ecdh(_ priv: NSString, pub: NSString) -> NSString? {
    guard let privData = Data(base64Encoded: priv as String),
          let pubData = Data(base64Encoded: pub as String),
          let key = try? P256.KeyAgreement.PrivateKey(rawRepresentation: privData),
          let peer = try? P256.KeyAgreement.PublicKey(x963Representation: pubData),
          let secret = try? key.sharedSecretFromKeyAgreement(with: peer) else { return nil }
    let bytes = secret.withUnsafeBytes { Data($0) }
    return bytes.base64EncodedString() as NSString
  }

  @objc(p256Sign:message:)
  func p256Sign(_ priv: NSString, message: NSString) -> NSString? {
    guard let privData = Data(base64Encoded: priv as String),
          let msg = Data(base64Encoded: message as String),
          let key = try? P256.Signing.PrivateKey(rawRepresentation: privData),
          let sig = try? key.signature(for: msg) else { return nil }
    return sig.rawRepresentation.base64EncodedString() as NSString
  }

  // MARK: Caller names for the lock screen
  //
  // JS stores {"dk": our delivery key, "ids": {contactId: name}} here (this
  // phone only, Keychain). A wake-up push may carry a caller hint
  // "nonce.tag" with tag = first 16 bytes of HMAC-SHA256(dk, id + "|" + nonce).
  // Only we know dk, so only we can tell which contact is calling.
  private static let dirAccount = "caller-dir-v1"

  private static func dirQuery() -> [String: Any] {
    [kSecClass as String: kSecClassGenericPassword,
     kSecAttrService as String: service,
     kSecAttrAccount as String: dirAccount]
  }

  @objc func setCallerDirectory(_ json: NSString) {
    SecItemDelete(SecureStore.dirQuery() as CFDictionary)
    if json.length == 0 { return }
    var add = SecureStore.dirQuery()
    add[kSecValueData as String] = Data((json as String).utf8)
    add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    SecItemAdd(add as CFDictionary, nil)
  }

  static func callerName(hint: String) -> String? {
    let parts = hint.split(separator: ".")
    guard parts.count == 2,
          let nonce = Data(base64Encoded: String(parts[0])),
          let tag = Data(base64Encoded: String(parts[1])), tag.count == 16 else { return nil }
    var q = dirQuery()
    q[kSecReturnData as String] = true
    q[kSecMatchLimit as String] = kSecMatchLimitOne
    var item: CFTypeRef?
    guard SecItemCopyMatching(q as CFDictionary, &item) == errSecSuccess,
          let data = item as? Data,
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let dkB64 = obj["dk"] as? String, let dk = Data(base64Encoded: dkB64),
          let ids = obj["ids"] as? [String: String] else { return nil }
    let key = SymmetricKey(data: dk)
    for (id, name) in ids {
      var msg = Data((id + "|").utf8)
      msg.append(nonce)
      let mac = Data(HMAC<SHA256>.authenticationCode(for: msg, using: key))
      if mac.prefix(16) == tag { return name }
    }
    return nil
  }

  @objc func bundleHash() -> NSString? {
    guard let url = Bundle.main.url(forResource: "main", withExtension: "jsbundle"),
          let data = try? Data(contentsOf: url) else { return nil }
    return SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() as NSString
  }
}
