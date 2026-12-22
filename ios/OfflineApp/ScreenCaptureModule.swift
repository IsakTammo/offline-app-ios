//  ScreenCaptureModule.swift
//  Offline — detects screenshots and screen recording and reports them to JS.
//
//  Pinned JS interface (src/services/screencapture.js):
//    isScreenRecording() -> Promise<Bool>
//    event "screenshotTaken"           (fires when the user takes a screenshot)
//    event "screenRecordingChanged" { recording: Bool }
//
//  JS listens and posts a "<id> took a screenshot of chat" / "screen recorded
//  the chat" system message to the active conversation (and signals the peer).

import Foundation
import UIKit
// RCTEventEmitter comes in via the bridging header.

@objc(ScreenCaptureModule)
class ScreenCaptureModule: RCTEventEmitter {

  private var hasListeners = false

  override static func requiresMainQueueSetup() -> Bool { true }
  override func supportedEvents() -> [String]! { ["screenshotTaken", "screenRecordingChanged"] }

  override func startObserving() {
    hasListeners = true
    NotificationCenter.default.addObserver(
      self, selector: #selector(onScreenshot),
      name: UIApplication.userDidTakeScreenshotNotification, object: nil)
    NotificationCenter.default.addObserver(
      self, selector: #selector(onCaptureChanged),
      name: UIScreen.capturedDidChangeNotification, object: nil)
  }

  override func stopObserving() {
    hasListeners = false
    NotificationCenter.default.removeObserver(self)
  }

  @objc private func onScreenshot() {
    if hasListeners { sendEvent(withName: "screenshotTaken", body: [:]) }
  }

  @objc private func onCaptureChanged() {
    if hasListeners {
      sendEvent(withName: "screenRecordingChanged",
                body: ["recording": UIScreen.main.isCaptured])
    }
  }

  @objc(isScreenRecording:rejecter:)
  func isScreenRecording(_ resolve: @escaping RCTPromiseResolveBlock,
                         rejecter reject: RCTPromiseRejectBlock) {
    resolve(UIScreen.main.isCaptured)
  }
}
