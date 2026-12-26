//  MediaFiles.swift: photos, videos and voice messages on this phone
//
//  They lie on the disk sealed (VaultFiles.swift), each with a key of its own.
//  To be shown or heard they are opened piece by piece in memory:
//
//    photos   as "offline-sealed:" pictures, see SealedPictures.m
//    videos   the player asks SealedVideo for the bytes it needs
//    voice    played from memory
//
//  Not sealed, for a moment: what the photo picker, the video converter and
//  the recorder make, until it is taken in, and a copy for the Photos app when
//  somebody saves one there. `tidy` removes what is left of those.
import AVFoundation
import Foundation
import UIKit

@objc(MediaFiles)
class MediaFiles: NSObject, AVAudioPlayerDelegate {
  @objc static func requiresMainQueueSetup() -> Bool { false }

  private static let work = DispatchQueue(label: "org.offlineapp.files", qos: .userInitiated)

  static let temporary = URL(fileURLWithPath: NSTemporaryDirectory())
  private static let folder = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("media")
  private static let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
  private static let started = Date()

  /// A file in Documents/media by its name alone.
  static func place(_ name: String) -> URL? {
    guard !name.isEmpty, !name.hasPrefix("."), !name.contains("/") else { return nil }
    return folder.appendingPathComponent(name)
  }

  /// For SealedPictures.m
  @objc static func picture(_ name: NSString) -> NSData? {
    guard let url = place(name as String), let d = try? whole(url) else { return nil }
    return d as NSData
  }

  static func whole(_ url: URL) throws -> Data {
    let f = try StoredFile.open(url, Vault.fileKey())
    defer { f.close() }
    return try f.read(at: 0, f.size)
  }

  private static func run(_ resolve: @escaping RCTPromiseResolveBlock, _ reject: @escaping RCTPromiseRejectBlock, _ f: @escaping () throws -> Any?) {
    work.async {
      do { resolve(try f()) } catch {
        let e = error as? VaultError
        reject(e?.code == "DAMAGED" ? "damaged" : "file", e?.message ?? "could not use the file", nil)
      }
    }
  }

  // take(from, to): seals a plain file and removes it.
  @objc(take:to:resolver:rejecter:)
  func take(_ from: String, to: String, resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
    MediaFiles.run(resolve, reject) {
      try SealedFile.takeIn(URL(fileURLWithPath: from), to: URL(fileURLWithPath: to), Vault.fileKey())
      return true
    }
  }

  // size(path) → bytes inside
  @objc(size:resolver:rejecter:)
  func size(_ path: String, resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
    MediaFiles.run(resolve, reject) {
      let f = try StoredFile.open(URL(fileURLWithPath: path), Vault.fileKey())
      defer { f.close() }
      return f.size
    }
  }

  // read(path, offset, length) → base64
  @objc(read:offset:length:resolver:rejecter:)
  func read(_ path: String, offset: NSNumber, length: NSNumber, resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
    MediaFiles.run(resolve, reject) {
      let f = try StoredFile.open(URL(fileURLWithPath: path), Vault.fileKey())
      defer { f.close() }
      return try f.read(at: offset.intValue, length.intValue).base64EncodedString()
    }
  }

  // join({ pieces: [path], labels: [text], key, path }): the older way of
  // sending. Opens the pieces (base64 in a file each) into one sealed file.
  @objc(join:resolver:rejecter:)
  func join(_ o: NSDictionary, resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
    MediaFiles.run(resolve, reject) {
      guard let pieces = o["pieces"] as? [String], let labels = o["labels"] as? [String], pieces.count == labels.count,
            let key = o["key"] as? String, let path = o["path"] as? String else { throw VaultError("bad request") }
      let url = URL(fileURLWithPath: path)
      do {
        try MediaPart.join(pieces.map { URL(fileURLWithPath: $0) }, labels, Key(b64: key), to: url, Vault.fileKey())
      } catch {
        try? FileManager.default.removeItem(at: url)
        throw error
      }
      return true
    }
  }

  // sealOld(): photos and videos from before they were sealed. → how many
  @objc(sealOld:rejecter:)
  func sealOld(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
    MediaFiles.run(resolve, reject) {
      let n = try SealedFile.sealAll(MediaFiles.folder, Vault.fileKey())
      // Downloads that were cut off are started again.
      let incoming = MediaFiles.caches.appendingPathComponent("vin")
      for f in (try? FileManager.default.contentsOfDirectory(at: incoming, includingPropertiesForKeys: nil)) ?? []
      where f.lastPathComponent.hasSuffix("_dl") && !SealedFile.isSealed(f) {
        try? FileManager.default.removeItem(at: f)
      }
      return n
    }
  }

  // tidy(): plain leftovers of recording, picking and converting, from before
  // this start of the app.
  @objc func tidy() {
    MediaFiles.work.async {
      let fm = FileManager.default
      func sweep(_ folder: URL, _ ours: (String) -> Bool) {
        for f in (try? fm.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.contentModificationDateKey])) ?? [] {
          let at = (try? f.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? .distantPast
          if at < MediaFiles.started, ours(f.lastPathComponent) { try? fm.removeItem(at: f) }
        }
      }
      sweep(MediaFiles.temporary) { _ in true }
      sweep(MediaFiles.caches) { $0.hasPrefix("vm_") || $0.hasPrefix("voice_") || $0 == "sound.m4a" }
    }
  }

  // MARK: Voice messages

  private var player: AVAudioPlayer?
  private var ended: RCTPromiseResolveBlock?

  // playVoice(source) → resolves when it has ended or was stopped.
  // source: { path } of a file, or { data }: the sound itself (base64).
  @objc(playVoice:resolver:rejecter:)
  func playVoice(_ source: NSDictionary, resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
    MediaFiles.work.async {
      var sound: Data?
      if let path = source["path"] as? String {
        sound = try? MediaFiles.whole(URL(fileURLWithPath: path))
      } else if let data = source["data"] as? String {
        sound = Data(base64Encoded: data, options: .ignoreUnknownCharacters)
      }
      DispatchQueue.main.async {
        self.finish()
        guard let sound, let player = try? AVAudioPlayer(data: sound) else {
          reject("file", "could not play it", nil)
          return
        }
        if !CallManager.inCall { // a call has the sound set up already
          let session = AVAudioSession.sharedInstance()
          try? session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetooth])
          try? session.setActive(true)
        }
        player.delegate = self
        guard player.play() else {
          reject("file", "could not play it", nil)
          return
        }
        self.player = player
        self.ended = resolve
      }
    }
  }

  @objc func stopVoice() { DispatchQueue.main.async { self.finish() } }

  private func finish() {
    player?.stop()
    player = nil
    ended?(true)
    ended = nil
  }
  func audioPlayerDidFinishPlaying(_ p: AVAudioPlayer, successfully flag: Bool) {
    DispatchQueue.main.async { if p === self.player { self.finish() } }
  }
}

// MARK: - Videos

/// Gives the player the bytes it asks for. Only what is being played is open,
/// and only in memory.
final class SealedVideo: NSObject, AVAssetResourceLoaderDelegate {
  static let scheme = "offline-sealed"
  private static let step = 1 << 20
  private let file: StoredFile
  private let size: Int
  private let queue = DispatchQueue(label: "org.offlineapp.player", qos: .userInitiated)

  init(_ url: URL) throws {
    file = try StoredFile.open(url, Vault.fileKey())
    size = file.size
  }
  deinit { file.close() }

  /// Whoever plays it has to hold on to this object: the asset does not.
  func asset() -> AVURLAsset {
    let a = AVURLAsset(url: URL(string: SealedVideo.scheme + ":///video.mp4")!)
    a.resourceLoader.setDelegate(self, queue: queue)
    return a
  }

  func resourceLoader(_ loader: AVAssetResourceLoader, shouldWaitForLoadingOfRequestedResource r: AVAssetResourceLoadingRequest) -> Bool {
    if let info = r.contentInformationRequest {
      info.contentType = AVFileType.mp4.rawValue
      info.contentLength = Int64(size)
      info.isByteRangeAccessSupported = true
    }
    guard let want = r.dataRequest else {
      r.finishLoading()
      return true
    }
    let end = want.requestsAllDataToEndOfResource ? size : min(size, Int(want.requestedOffset) + want.requestedLength)
    give(r, want, end, 0)
    return true
  }

  // One piece at a time, so that it can be told to stop in between. After the
  // first megabytes not faster than anyone watches.
  private func give(_ r: AVAssetResourceLoadingRequest, _ want: AVAssetResourceLoadingDataRequest, _ end: Int, _ given: Int) {
    if r.isCancelled || r.isFinished { return }
    let at = Int(want.currentOffset)
    if at >= end {
      r.finishLoading()
      return
    }
    guard let data = try? file.read(at: at, min(SealedVideo.step, end - at)), !data.isEmpty else {
      r.finishLoading(with: NSError(domain: NSURLErrorDomain, code: NSURLErrorCannotOpenFile))
      return
    }
    want.respond(with: data)
    queue.asyncAfter(deadline: .now() + (given < 12 ? 0 : 0.1)) { [weak self] in self?.give(r, want, end, given + 1) }
  }
}
