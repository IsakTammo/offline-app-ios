//  VideoConverter.swift — a picked video made ready to send
//
//  Reads the video picture by picture and writes it again as HEVC (8-bit
//  colour; every phone that can run this app plays it) with stereo AAC sound,
//  at a size and a bitrate we choose. iOS's own export has only fixed qualities.
//  Nothing of the file's own information is copied: not the place, the time or
//  the phone it was filmed with.
import AVFoundation
import Foundation

final class VideoConverter {
  private static let soundRate = 64_000

  private let reader: AVAssetReader
  private let writer: AVAssetWriter
  private var lanes: [(from: AVAssetReaderTrackOutput, to: AVAssetWriterInput)] = []
  private let queue = DispatchQueue(label: "org.offlineapp.video", qos: .userInitiated)
  private var copying = 0 // lanes that still have something to copy
  private var moved = 0   // samples copied, to notice when nothing happens
  private var watch: DispatchSourceTimer?
  private var done: ((URL?) -> Void)?

  /// Calls `done` once: with the new file, or nil if this video can't be
  /// converted here. rate: bits per second for the picture.
  static func convert(_ asset: AVAsset, rate: Double, longestSide: CGFloat, done: @escaping (URL?) -> Void) {
    guard let converter = VideoConverter(asset, rate: rate, longestSide: longestSide) else {
      done(nil)
      return
    }
    converter.run(done)
  }

  private init?(_ asset: AVAsset, rate: Double, longestSide: CGFloat) {
    let url = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("vid_\(UUID().uuidString).mp4")
    guard let reader = try? AVAssetReader(asset: asset),
          let writer = try? AVAssetWriter(outputURL: url, fileType: .mp4) else { return nil }
    self.reader = reader
    self.writer = writer
    writer.shouldOptimizeForNetworkUse = true
    guard let picture = asset.tracks(withMediaType: .video).first(where: { $0.isEnabled && $0.isDecodable }),
          addPicture(picture, rate: rate, longestSide: longestSide) else { return nil }
    let sounds = asset.tracks(withMediaType: .audio)
    // A video without its sound is not the video: then iOS's own export does it.
    if !sounds.isEmpty {
      guard let sound = VideoConverter.plainSound(sounds), addSound(sound) else { return nil }
    }
  }

  // MARK: Picture and sound

  private func addPicture(_ track: AVAssetTrack, rate: Double, longestSide: CGFloat) -> Bool {
    let size = track.naturalSize
    let side = max(size.width, size.height)
    guard size.width > 0, size.height > 0, side.isFinite else { return false }
    let scale = min(1, longestSide / side)
    func even(_ length: CGFloat) -> Int { max(2, Int((length * scale / 2).rounded()) * 2) }
    // A video that is already small does not get bigger.
    let own = Double(track.estimatedDataRate)
    let bits = own > 0 ? min(rate, max(200_000, own)) : rate
    let settings: [String: Any] = [
      AVVideoCodecKey: AVVideoCodecType.hevc,
      AVVideoWidthKey: even(size.width),
      AVVideoHeightKey: even(size.height),
      AVVideoColorPropertiesKey: [
        AVVideoColorPrimariesKey: AVVideoColorPrimaries_ITU_R_709_2,
        AVVideoTransferFunctionKey: AVVideoTransferFunction_ITU_R_709_2,
        AVVideoYCbCrMatrixKey: AVVideoYCbCrMatrix_ITU_R_709_2,
      ],
      AVVideoCompressionPropertiesKey: [AVVideoAverageBitRateKey: Int(bits)],
    ]
    return add(track, reading: [
      kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
    ], type: .video, writing: settings) { input in
      var turn = track.preferredTransform // which way is up
      turn.tx *= scale
      turn.ty *= scale
      input.transform = turn
      input.mediaTimeScale = track.naturalTimeScale
    }
  }

  private func addSound(_ track: AVAssetTrack) -> Bool {
    add(track, reading: [AVFormatIDKey: kAudioFormatLinearPCM], type: .audio, writing: [
      AVFormatIDKey: kAudioFormatMPEG4AAC,
      AVSampleRateKey: 44_100,
      AVNumberOfChannelsKey: 2,
      AVEncoderBitRateKey: VideoConverter.soundRate,
    ]) { _ in }
  }

  // Newer iPhones also record spatial sound (four channels, which can't be
  // written as stereo) and keep an ordinary track next to it: take that one.
  private static func plainSound(_ tracks: [AVAssetTrack]) -> AVAssetTrack? {
    let plain = tracks.filter { track in
      let formats = track.formatDescriptions as! [CMFormatDescription]
      return track.isDecodable && !formats.isEmpty && formats.allSatisfy {
        (CMAudioFormatDescriptionGetStreamBasicDescription($0)?.pointee.mChannelsPerFrame ?? 9) <= 2
      }
    }
    return plain.first(where: { $0.isEnabled }) ?? plain.first
  }

  private func add(_ track: AVAssetTrack, reading: [String: Any], type: AVMediaType, writing: [String: Any],
                   _ adjust: (AVAssetWriterInput) -> Void) -> Bool {
    // Asked first: AVFoundation stops the whole app when settings don't fit.
    guard writer.canApply(outputSettings: writing, forMediaType: type) else { return false }
    let output = AVAssetReaderTrackOutput(track: track, outputSettings: reading)
    output.alwaysCopiesSampleData = false
    let input = AVAssetWriterInput(mediaType: type, outputSettings: writing)
    input.expectsMediaDataInRealTime = false
    adjust(input)
    guard reader.canAdd(output), writer.canAdd(input) else { return false }
    reader.add(output)
    writer.add(input)
    lanes.append((from: output, to: input))
    return true
  }

  // MARK: Copying

  private func run(_ done: @escaping (URL?) -> Void) {
    self.done = done
    queue.async {
      guard self.reader.startReading(), self.writer.startWriting() else {
        self.stop()
        return
      }
      self.writer.startSession(atSourceTime: .zero)
      self.copying = self.lanes.count
      self.keepWatch()
      for lane in self.lanes {
        var ended = false
        lane.to.requestMediaDataWhenReady(on: self.queue) {
          while !ended, lane.to.isReadyForMoreMediaData {
            if self.writer.status == .writing, let sample = lane.from.copyNextSampleBuffer(), lane.to.append(sample) {
              self.moved += 1
              continue
            }
            ended = true
            if self.writer.status == .writing { lane.to.markAsFinished() }
            self.copying -= 1
            if self.copying == 0 { self.close() }
          }
        }
      }
    }
  }

  private func close() {
    guard done != nil, reader.status == .completed, writer.status == .writing else {
      stop()
      return
    }
    writer.finishWriting {
      self.queue.async {
        if self.writer.status == .completed { self.report(self.writer.outputURL) } else { self.stop() }
      }
    }
  }

  // Something failed: leave nothing behind.
  private func stop() {
    if done == nil { return }
    if reader.status == .reading { reader.cancelReading() }
    if writer.status == .writing { writer.cancelWriting() }
    try? FileManager.default.removeItem(at: writer.outputURL)
    report(nil)
  }

  private func report(_ url: URL?) {
    watch?.cancel()
    watch = nil
    let answer = done
    done = nil
    answer?(url)
  }

  // Ends a conversion that failed or stands still, so that nobody waits for
  // it forever. (iOS stops it when the app leaves the screen.)
  private func keepWatch() {
    var last = -1
    var still = 0
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now() + 2, repeating: 2)
    timer.setEventHandler {
      still = self.moved == last ? still + 1 : 0
      last = self.moved
      let failed = self.reader.status == .failed || self.writer.status == .failed
      if failed || still >= 30 { self.stop() }
    }
    watch = timer
    timer.resume()
  }
}
