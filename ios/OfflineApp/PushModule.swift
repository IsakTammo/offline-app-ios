//  PushModule.swift
//  Offline — push token bridge. The PushKit registry and the APNs alert token
//  live in CallManager (created at launch by AppDelegate); this module only
//  hands the tokens to JS so they can be registered with the relay.
//
//  JS interface (src/services/push.js):
//    getAlertToken() -> Promise<String>   ("" if unavailable)
//    getVoipToken()  -> Promise<String>   ("" if unavailable)

import Foundation
// RCTEventEmitter / RCT* blocks come in via the bridging header.

@objc(PushModule)
class PushModule: RCTEventEmitter {

  override init() {
    super.init()
    DispatchQueue.main.async { CallManager.shared.setupAtLaunch() }
  }

  override static func requiresMainQueueSetup() -> Bool { true }
  override func supportedEvents() -> [String]! { ["voipPush"] }

  @objc(getAlertToken:rejecter:)
  func getAlertToken(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
    DispatchQueue.main.async { CallManager.shared.getAlertToken { resolve($0) } }
  }

  @objc(getVoipToken:rejecter:)
  func getVoipToken(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
    DispatchQueue.main.async { CallManager.shared.getVoipToken { resolve($0) } }
  }
}
