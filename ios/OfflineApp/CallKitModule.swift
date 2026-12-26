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
//    callSound() -> Promise<{headphones, near}>
//    setCameraZoom(factor, front) -> Promise<applied factor>
//    getCameraZoomRange(front) -> Promise<{min, max}>
//    events: answerCall, endCall, muteCall, voipPush, pushToken

import Foundation
import AVFoundation
import AVKit
import ImageIO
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

  // Is the sound in headphones, a headset or a car? Is the phone at the ear?
  // (The second is only known while the sensor for it is on: in a voice call.)
  @objc(callSound:rejecter:)
  func callSound(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
    DispatchQueue.main.async {
      let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
      let elsewhere = outputs.contains { $0.portType != .builtInReceiver && $0.portType != .builtInSpeaker }
      resolve(["headphones": elsewhere, "near": UIDevice.current.proximityState])
    }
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
  // prepareVideo: a picked video as a small HEVC MP4, as good as its length
  // allows (`videoQualities`), without where and with what it was filmed, plus
  // a JPEG poster frame and a tiny one. Up to 15 minutes, at most maxBytes.
  // It has to be small: a video travels at the pace of ordinary messages, so
  // that nobody can see that one is sent (src/services/drops.js).
  // Resolves { path, size, duration, width, height, thumb, tiny }.
  private struct VideoQuality {
    let seconds: Double // up to this length
    let rate: Double    // bits per second for the picture
    let side: CGFloat   // the longest side
  }
  private static let videoQualities = [
    VideoQuality(seconds: 60, rate: 700_000, side: 960),
    VideoQuality(seconds: 3 * 60, rate: 500_000, side: 854),
    VideoQuality(seconds: 15 * 60, rate: 300_000, side: 640),
  ]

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
      // Half a second over is still "15 minutes".
      guard duration.isFinite, let quality = CallKitModule.videoQualities.first(where: { duration <= $0.seconds + 0.5 }) else {
        reject(duration.isFinite ? "too_long" : "video_failed", "Could not convert video", nil)
        return
      }
      let finish: (URL?, String?) -> Void = { outURL, err in
        guard let outURL = outURL else {
          reject("video_failed", err ?? "Could not convert video", nil)
          return
        }
        resolve(CallKitModule.describeVideo(outURL))
      }
      VideoConverter.convert(asset, rate: quality.rate, longestSide: quality.side) { outURL in
        if let outURL = outURL {
          if CallKitModule.fileSize(outURL) <= limit { finish(outURL, nil); return }
          try? FileManager.default.removeItem(at: outURL)
        }
        // A file the converter can't handle: iOS's own, with its fixed qualities.
        let presets = [AVAssetExportPresetMediumQuality, AVAssetExportPresetLowQuality]
        // Rough bitrates (bits/s) of those presets.
        let start = quality.rate >= 500_000 && duration * 1_000_000 / 8 <= Double(limit) * 0.85 ? 0 : 1
        CallKitModule.exportVideo(asset: asset, presets: presets, index: start, limit: limit, done: finish)
      }
    }
  }

  private static func fileSize(_ url: URL) -> Int64 {
    let attrs = try? FileManager.default.attributesOfItem(atPath: url.path)
    return (attrs?[.size] as? NSNumber)?.int64Value ?? 0
  }

  private static func describeVideo(_ url: URL) -> [String: Any] {
    let video = AVURLAsset(url: url)
    var width = 0.0, height = 0.0
    if let track = video.tracks(withMediaType: .video).first {
      let r = CGRect(origin: .zero, size: track.naturalSize).applying(track.preferredTransform)
      width = Double(abs(r.width)); height = Double(abs(r.height))
    }
    let dur = CMTimeGetSeconds(video.duration)
    let poster = posterFrame(video, seconds: dur.isFinite ? min(0.5, dur / 2) : 0)
    return [
      "path": url.path,
      "size": NSNumber(value: fileSize(url)),
      "duration": dur.isFinite ? dur : 0,
      "width": width,
      "height": height,
      "thumb": poster?.jpegData(compressionQuality: 0.5)?.base64EncodedString() ?? "",
      "tiny": poster?.cgImage.flatMap { tinyPicture($0) } ?? "",
    ]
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
    session.metadataItemFilter = AVMetadataItemFilter.forSharing() // not where it was filmed
    session.exportAsynchronously {
      if session.status == .completed {
        if fileSize(outURL) <= limit || index == presets.count - 1 {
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

  // videoStill: what a picked video looks like, for the preview before it is
  // sent. Resolves a JPEG picture (base64), or null.
  @objc(videoStill:resolver:rejecter:)
  func videoStill(_ src: String, resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
    let url: URL
    if src.hasPrefix("file://"), let u = URL(string: src) { url = u } else { url = URL(fileURLWithPath: src) }
    DispatchQueue.global(qos: .userInitiated).async {
      let video = AVURLAsset(url: url)
      let length = CMTimeGetSeconds(video.duration)
      let still = CallKitModule.posterFrame(video, seconds: length.isFinite ? min(0.5, length / 2) : 0, side: 1200)
      resolve(still?.jpegData(compressionQuality: 0.7)?.base64EncodedString())
    }
  }

  private static func posterFrame(_ asset: AVAsset, seconds: Double, side: CGFloat = 480) -> UIImage? {
    let gen = AVAssetImageGenerator(asset: asset)
    gen.appliesPreferredTrackTransform = true
    gen.maximumSize = CGSize(width: side, height: side)
    let t = CMTime(seconds: max(0, seconds), preferredTimescale: 600)
    guard let cg = try? gen.copyCGImage(at: t, actualTime: nil) else { return nil }
    return UIImage(cgImage: cg)
  }

  // MARK: - Photo messages
  //
  // fitPhoto: a picked picture that is too big for one message, made to fit
  // in maxBytes. Screenshots are PNG files and can be several MB: they become
  // JPEG, like photos. A moving GIF keeps moving, in a smaller size.
  // With fullBytes above 0 the small one is a still picture, and `full` is the
  // picture itself as a file (made smaller only if it is above fullBytes).
  // Resolves { base64, type, width, height, fileSize, full?: { path, type, fileSize } }.
  private struct FittedPhoto {
    let data: Data
    let type: String
    let width: Int
    let height: Int
  }

  @objc(fitPhoto:maxBytes:fullBytes:resolver:rejecter:)
  func fitPhoto(_ src: String, maxBytes: NSNumber, fullBytes: NSNumber,
                resolver resolve: @escaping RCTPromiseResolveBlock,
                rejecter reject: @escaping RCTPromiseRejectBlock) {
    let url: URL
    if src.hasPrefix("file://"), let u = URL(string: src) { url = u } else { url = URL(fileURLWithPath: src) }
    let limit = maxBytes.intValue
    let fullLimit = fullBytes.intValue
    DispatchQueue.global(qos: .userInitiated).async {
      guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else {
        reject("unreadable", "not a picture", nil)
        return
      }
      let moving = fullLimit <= 0 && CGImageSourceGetCount(source) > 1
      let small = moving ? CallKitModule.smallerGif(source, limit: limit) : nil
      guard let photo = small ?? CallKitModule.smallerPhoto(source, limit: limit, side: 1600) else {
        reject("unreadable", "could not open the picture", nil)
        return
      }
      var result: [String: Any] = [
        "base64": photo.data.base64EncodedString(),
        "type": photo.type,
        "width": photo.width,
        "height": photo.height,
        "fileSize": photo.data.count,
      ]
      if fullLimit > 0, let full = CallKitModule.fullPhoto(url, source, limit: fullLimit) {
        result["full"] = full
      }
      resolve(result)
    }
  }

  // photoSet: a picked picture in the sizes it is sent in (src/services/media.js).
  // sizes: { mid, asItIs, full } in bytes. Resolves { base64, type, width,
  // height, fileSize, tiny, full?: { path, type, fileSize } }: a sharp picture
  // of at most `mid`, a tiny blurred one, and, unless the first is all of it,
  // the picture itself: the file as it is up to `asItIs`, else as good as
  // makes sense, at most `full`.
  @objc(photoSet:sizes:resolver:rejecter:)
  func photoSet(_ src: String, sizes: NSDictionary,
                resolver resolve: @escaping RCTPromiseResolveBlock,
                rejecter reject: @escaping RCTPromiseRejectBlock) {
    let url: URL
    if src.hasPrefix("file://"), let u = URL(string: src) { url = u } else { url = URL(fileURLWithPath: src) }
    let most = { (name: String) in (sizes[name] as? NSNumber)?.intValue ?? 0 }
    DispatchQueue.global(qos: .userInitiated).async {
      let types = ["public.jpeg": "image/jpeg", "public.png": "image/png", "com.compuserve.gif": "image/gif"]
      guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
            let look = CallKitModule.picture(source, 0, side: 1280),
            let tiny = CallKitModule.tinyPicture(look) else {
        reject("unreadable", "could not open the picture", nil)
        return
      }
      let attrs = try? FileManager.default.attributesOfItem(atPath: url.path)
      let size = (attrs?[.size] as? NSNumber)?.intValue ?? 0
      let type = (CGImageSourceGetType(source) as String?).flatMap { types[$0] }
      let mid: FittedPhoto
      var whole = false
      if let type = type, size > 0, size <= most("mid"), let data = try? Data(contentsOf: url) {
        mid = FittedPhoto(data: data, type: type, width: look.width, height: look.height)
        whole = true
      } else if let photo = CallKitModule.compactPhoto(source, limit: most("mid"), sides: [1280, 1024, 800, 640, 480, 320], qualities: [0.55, 0.4, 0.28]) {
        mid = photo
      } else {
        reject("unreadable", "could not make the picture smaller", nil)
        return
      }
      var result: [String: Any] = [
        "base64": mid.data.base64EncodedString(), "type": mid.type, "width": mid.width, "height": mid.height,
        "fileSize": mid.data.count, "tiny": tiny,
      ]
      if !whole {
        let moving = CGImageSourceGetCount(source) > 1
        if let type = type, size > 0, size <= (moving ? most("full") : most("asItIs")) {
          result["full"] = ["path": url.path, "type": type, "fileSize": size]
        } else {
          let gif = moving ? CallKitModule.smallerGif(source, limit: most("full")) : nil
          let file = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("photo_\(UUID().uuidString)")
          if let photo = gif ?? CallKitModule.compactPhoto(source, limit: most("full"), sides: [4096, 2560, 1600], qualities: [0.7, 0.5]),
             (try? photo.data.write(to: file)) != nil {
            result["full"] = ["path": file.path, "type": photo.type, "fileSize": photo.data.count]
          }
        }
      }
      resolve(result)
    }
  }

  // As HEIC (JPEG where that can't be made), the first that is small enough.
  private static func compactPhoto(_ source: CGImageSource, limit: Int, sides: [Int], qualities: [Double]) -> FittedPhoto? {
    for side in sides {
      let found = autoreleasepool { () -> FittedPhoto? in
        guard let image = picture(source, 0, side: side), let flat = onWhite(image) else { return nil }
        for quality in qualities {
          if let data = heic(flat, quality: quality) {
            if data.count <= limit { return FittedPhoto(data: data, type: "image/heic", width: flat.width, height: flat.height) }
          } else if let data = UIImage(cgImage: flat).jpegData(compressionQuality: CGFloat(quality)), data.count <= limit {
            return FittedPhoto(data: data, type: "image/jpeg", width: flat.width, height: flat.height)
          }
        }
        return nil
      }
      if let photo = found { return photo }
    }
    return nil
  }

  // No see-through parts, ordinary colours, and nothing but the picture: not
  // where or with what it was taken.
  private static func onWhite(_ image: CGImage) -> CGImage? {
    let size = CGSize(width: image.width, height: image.height)
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    format.opaque = true
    format.preferredRange = .standard
    return UIGraphicsImageRenderer(size: size, format: format).image { context in
      UIColor.white.setFill()
      context.fill(CGRect(origin: .zero, size: size))
      UIImage(cgImage: image).draw(in: CGRect(origin: .zero, size: size))
    }.cgImage
  }

  private static func heic(_ image: CGImage, quality: Double) -> Data? {
    let out = NSMutableData()
    guard let file = CGImageDestinationCreateWithData(out as CFMutableData, "public.heic" as CFString, 1, nil) else { return nil }
    CGImageDestinationAddImage(file, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
    return CGImageDestinationFinalize(file) ? out as Data : nil
  }

  // The blurred picture inside the message itself: see src/utils/tiny.js.
  private static func tinyPicture(_ image: CGImage) -> String? {
    let longest = 14.0
    let scale = longest / Double(max(image.width, image.height, 1))
    let w = max(1, Int((Double(image.width) * scale).rounded()))
    let h = max(1, Int((Double(image.height) * scale).rounded()))
    var points = [UInt8](repeating: 255, count: 4 * w * h)
    let drawn = points.withUnsafeMutableBytes { memory -> Bool in
      guard let context = CGContext(data: memory.baseAddress, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 4 * w,
                                    space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return false }
      context.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
      context.fill(CGRect(x: 0, y: 0, width: w, height: h))
      context.interpolationQuality = .high
      context.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
      return true
    }
    guard drawn else { return nil }
    var out = Data([UInt8(w), UInt8(h)])
    for i in 0..<(w * h) {
      let r = UInt16(points[4 * i]) >> 3, g = UInt16(points[4 * i + 1]) >> 2, b = UInt16(points[4 * i + 2]) >> 3
      let v = r << 11 | g << 5 | b
      out.append(UInt8(v >> 8))
      out.append(UInt8(v & 255))
    }
    return out.base64EncodedString()
  }

  // The picture itself: the file as it is when it fits, else as big as fits.
  private static func fullPhoto(_ url: URL, _ source: CGImageSource, limit: Int) -> [String: Any]? {
    let types = ["public.jpeg": "image/jpeg", "public.png": "image/png", "com.compuserve.gif": "image/gif"]
    let attrs = try? FileManager.default.attributesOfItem(atPath: url.path)
    let size = (attrs?[.size] as? NSNumber)?.intValue ?? 0
    if size > 0, size <= limit, let kind = CGImageSourceGetType(source) as String?, let type = types[kind] {
      return ["path": url.path, "type": type, "fileSize": size]
    }
    let gif = CGImageSourceGetCount(source) > 1 ? smallerGif(source, limit: limit) : nil
    guard let photo = gif ?? smallerPhoto(source, limit: limit, side: 4096) else { return nil }
    let file = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("photo_\(UUID().uuidString)")
    do { try photo.data.write(to: file) } catch { return nil }
    return ["path": file.path, "type": photo.type, "fileSize": photo.data.count]
  }

  // One picture of the file, the right way up, no side longer than `side`.
  private static func picture(_ source: CGImageSource, _ index: Int, side: Int) -> CGImage? {
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: side,
    ]
    return CGImageSourceCreateThumbnailAtIndex(source, index, options as CFDictionary)
  }

  // side: the longest side to start with.
  private static func smallerPhoto(_ source: CGImageSource, limit: Int, side largest: Int) -> FittedPhoto? {
    for side in [4096, 2560, 1600, 1280, 960, 640] where side <= largest {
      guard let image = picture(source, 0, side: side) else { return nil }
      let size = CGSize(width: image.width, height: image.height)
      let format = UIGraphicsImageRendererFormat()
      format.scale = 1
      format.opaque = true
      // JPEG has no see-through parts: they become white.
      let flat = UIGraphicsImageRenderer(size: size, format: format).image { context in
        UIColor.white.setFill()
        context.fill(CGRect(origin: .zero, size: size))
        UIImage(cgImage: image).draw(in: CGRect(origin: .zero, size: size))
      }
      for quality in [0.8, 0.6, 0.4] {
        if let data = flat.jpegData(compressionQuality: CGFloat(quality)), data.count <= limit {
          return FittedPhoto(data: data, type: "image/jpeg", width: image.width, height: image.height)
        }
      }
    }
    return nil
  }

  // About ten pictures a second, at most 60, as big as fits. Same speed as before.
  private static func smallerGif(_ source: CGImageSource, limit: Int) -> FittedPhoto? {
    let count = CGImageSourceGetCount(source)
    let times = (0..<count).map { gifTime(source, $0) }
    let most = min(60, max(2, Int((times.reduce(0, +) * 10).rounded())))
    let step = max(1, Int((Double(count) / Double(most)).rounded(.up)))
    guard let first = picture(source, 0, side: 480) else { return nil }
    var side = max(first.width, first.height)
    for _ in 0..<6 {
      let out = NSMutableData()
      let kept = Array(stride(from: 0, to: count, by: step))
      guard let file = CGImageDestinationCreateWithData(out as CFMutableData, "com.compuserve.gif" as CFString, kept.count, nil) else {
        return nil
      }
      let forever = [kCGImagePropertyGIFDictionary: [kCGImagePropertyGIFLoopCount: 0]]
      CGImageDestinationSetProperties(file, forever as CFDictionary)
      var size = (width: 0, height: 0)
      for index in kept {
        let time = times[index..<min(index + step, count)].reduce(0, +)
        let ok: Bool = autoreleasepool {
          guard let image = picture(source, index, side: side) else { return false }
          size = (image.width, image.height)
          let info = [kCGImagePropertyGIFDictionary: [kCGImagePropertyGIFDelayTime: time]]
          CGImageDestinationAddImage(file, image, info as CFDictionary)
          return true
        }
        if !ok { return nil }
      }
      guard CGImageDestinationFinalize(file) else { return nil }
      if out.length <= limit {
        return FittedPhoto(data: out as Data, type: "image/gif", width: size.width, height: size.height)
      }
      let shrink = (Double(limit) / Double(out.length)).squareRoot() * 0.95
      side = Int(Double(side) * min(0.9, shrink))
      if side < 40 { return nil }
    }
    return nil
  }

  // How long a picture of a GIF is shown, in seconds.
  private static func gifTime(_ source: CGImageSource, _ index: Int) -> Double {
    let info = CGImageSourceCopyPropertiesAtIndex(source, index, nil) as? [CFString: Any]
    let gif = info?[kCGImagePropertyGIFDictionary] as? [CFString: Any]
    let time = (gif?[kCGImagePropertyGIFUnclampedDelayTime] as? NSNumber)?.doubleValue
      ?? (gif?[kCGImagePropertyGIFDelayTime] as? NSNumber)?.doubleValue ?? 0.1
    return time < 0.011 ? 0.1 : time
  }

  // One short tap (Settings → Haptic feedback).
  @objc(haptic)
  func haptic() {
    DispatchQueue.main.async { UIImpactFeedbackGenerator(style: .medium).impactOccurred() }
  }

  // iOS removes the text from the clipboard itself after the given time, and
  // does not pass it on to the person's other devices (Universal Clipboard).
  @objc(copyExpiring:seconds:)
  func copyExpiring(_ text: String, seconds: NSNumber) {
    DispatchQueue.main.async {
      UIPasteboard.general.setItems(
        [["public.utf8-plain-text": text]],
        options: [.expirationDate: Date().addingTimeInterval(seconds.doubleValue), .localOnly: true]
      )
    }
  }

  // Full-screen system player for a video file on this phone.
  // "Save to this device": puts a copy in Photos, only when the person asks.
  // Add-only access: the app can't see what is already in the library.
  // src: the path of a file of ours (sealed), or a picture as base64.
  @objc(saveToPhotos:isVideo:resolver:rejecter:)
  func saveToPhotos(_ src: String, isVideo: Bool,
                    resolver resolve: @escaping RCTPromiseResolveBlock,
                    rejecter reject: @escaping RCTPromiseRejectBlock) {
    PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
      guard status == .authorized else {
        reject("denied", "no access to Photos", nil)
        return
      }
      // Photos can only take in a video as a file: a plain copy, for as long
      // as that takes.
      var photo: Data?
      let copy = MediaFiles.temporary.appendingPathComponent("save_\(UUID().uuidString).mp4")
      do {
        if isVideo {
          let file = try StoredFile.open(URL(fileURLWithPath: src), Vault.fileKey())
          defer { file.close() }
          try file.copyOut(to: copy)
        } else if src.hasPrefix("/") {
          photo = try MediaFiles.whole(URL(fileURLWithPath: src))
        } else {
          photo = Data(base64Encoded: src, options: .ignoreUnknownCharacters)
        }
      } catch {}
      guard isVideo ? FileManager.default.fileExists(atPath: copy.path) : !(photo ?? Data()).isEmpty else {
        reject("missing", "nothing to save", nil)
        return
      }
      PHPhotoLibrary.shared().performChanges({
        let request = PHAssetCreationRequest.forAsset()
        if let photo = photo {
          request.addResource(with: .photo, data: photo, options: nil)
        } else {
          request.addResource(with: .video, fileURL: copy, options: nil)
        }
      }, completionHandler: { ok, error in
        try? FileManager.default.removeItem(at: copy)
        if ok {
          resolve(true)
        } else {
          reject("failed", "could not save", error)
        }
      })
    }
  }

  // Is a system screen (the photo picker) in front of the app?
  @objc(isCovered:rejecter:)
  func isCovered(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
    DispatchQueue.main.async {
      let root = UIApplication.shared.connectedScenes
        .compactMap { $0 as? UIWindowScene }
        .flatMap { $0.windows }
        .first { $0.isKeyWindow }?.rootViewController
      resolve(root?.presentedViewController != nil)
    }
  }

  // clearForLock: the passcode is asked for (src/components/AppLock.jsx). iOS
  // leaves the keyboard with the field that had it, and its own screens lie on
  // top of ours: a video, the share sheet, a question. All of them go.
  // The photo picker stays: nothing of the app is seen in it, and the app waits
  // for its answer.
  @objc(clearForLock)
  func clearForLock() {
    DispatchQueue.main.async {
      let windows = UIApplication.shared.connectedScenes
        .compactMap { $0 as? UIWindowScene }
        .flatMap { $0.windows }
      for window in windows {
        window.endEditing(true)
        var next = window.rootViewController?.presentedViewController
        while let shown = next {
          next = shown.presentedViewController
          guard shown is AVPlayerViewController || shown is UIAlertController || shown is UIActivityViewController else { continue }
          (shown as? AVPlayerViewController)?.player?.pause()
          shown.presentingViewController?.dismiss(animated: false) // and what lies on top of it
          // React Native's questions have a window of their own.
          let hide = Selector(("hide"))
          if shown is UIAlertController, shown.responds(to: hide) { shown.perform(hide) }
          break
        }
      }
    }
  }

  private static var playing: UInt8 = 0 // keeps SealedVideo with its player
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
      // Our own videos are sealed. One that was just picked is not.
      let sealed: SealedVideo? = SealedFile.isSealed(url) ? (try? SealedVideo(url)) : nil
      let player = sealed.map { AVPlayer(playerItem: AVPlayerItem(asset: $0.asset())) } ?? AVPlayer(url: url)
      if sealed != nil { player.allowsExternalPlayback = false } // a television could not open it
      let vc = AVPlayerViewController()
      if let sealed = sealed { objc_setAssociatedObject(vc, &CallKitModule.playing, sealed, .OBJC_ASSOCIATION_RETAIN) }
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
// A few small things that need no secret of the app's own: the fingerprint of
// the JavaScript bundle that is running (Settings, "Verifiable build"), the
// many rounds of a safety number, and the names for the lock screen.
@objc(SecureStore)
class SecureStore: NSObject {
  @objc static func requiresMainQueueSetup() -> Bool { false }

  private static let service = "org.offlineapp.storage"
  private static let account = "mmkv-key-v1"

  // The key of the app's storage in builds before the key room (Vault.swift):
  // read once, to move everything over.
  private static func oldKeyQuery() -> [String: Any] {
    [kSecClass as String: kSecClassGenericPassword,
     kSecAttrService as String: service,
     kSecAttrAccount as String: account]
  }

  enum OldKey { case here(Data), none, cannotTell }

  static func oldStorageKey() -> OldKey {
    var q = oldKeyQuery()
    q[kSecReturnData as String] = true
    q[kSecMatchLimit as String] = kSecMatchLimitOne
    var item: CFTypeRef?
    let status = SecItemCopyMatching(q as CFDictionary, &item)
    if status == errSecSuccess, let data = item as? Data { return .here(data) }
    return status == errSecItemNotFound ? .none : .cannotTell
  }

  static func forgetOldStorageKey() { SecItemDelete(oldKeyQuery() as CFDictionary) }

  /// For the safety number: thousands of rounds, too slow in JavaScript.
  @objc(sha512Rounds:key:rounds:)
  func sha512Rounds(_ first: NSString, key: NSString, rounds: NSString) -> NSString? {
    guard let start = Data(base64Encoded: first as String),
          let keyData = Data(base64Encoded: key as String),
          let n = Int(rounds as String), n >= 1, n <= 100_000 else { return nil }
    var h = Data(SHA512.hash(data: start))
    for _ in 1..<n { h = Data(SHA512.hash(data: h + keyData)) }
    return h.base64EncodedString() as NSString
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
