//  Vault.swift: the key room on the phone, and the way in for JavaScript
//
//  One master key locks everything secret this app has on the disk. It lies in
//  the Keychain (only on this phone, never in a backup, only after the first
//  unlock since a restart), and there it is wrapped with a key that lives in
//  the Secure Enclave and can't leave it. Whoever copies the Keychain and all
//  files still has nothing without this very phone.
//
//  The Secure Enclave itself can only do P-256, with keys it has made. The
//  app's protocol needs ML-KEM-768, X25519, and an identity key that can be
//  moved to a new phone with a sign-in code. So those are used here, in Swift
//  and C, and only while something is being done with them.
//
//    VaultCore.swift    what can be asked for
//    VaultWire.swift    what goes by way of the middle server
//    VaultFiles.swift   the locked files
import CryptoKit
import Foundation
import Security
import UIKit

// MARK: - The master key

final class PhoneMaster: VaultMaster {
  private static let item: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: "org.offlineapp.vault",
    kSecAttrAccount as String: "master-v1",
  ]
  private var known: Key?

  private struct Wrapped: Packed {
    var enclave = false, blob = Packer.none, pub = Packer.none, sealed = Packer.none
    mutating func pack(_ p: Packer) throws { try p.flag(&enclave); try p.key(&blob); try p.key(&pub); try p.key(&sealed) }
  }

  func key() throws -> Key {
    if let known { return known }
    var q = PhoneMaster.item
    q[kSecReturnData as String] = true
    q[kSecMatchLimit as String] = kSecMatchLimitOne
    var found: CFTypeRef?
    let status = SecItemCopyMatching(q as CFDictionary, &found)
    if status == errSecSuccess, let d = found as? Data {
      let w: Wrapped = try Packer.unpack(Key(taking: d))
      for wait in [0, 0.1, 0.5] {
        Thread.sleep(forTimeInterval: wait)
        if let k = try? PhoneMaster.unwrap(w) {
          known = k
          if !w.enclave { wrapNow(k) }
          return k
        }
      }
      // Either the Enclave does not answer just now, or it does not know this
      // key any more (the phone was erased, and the Keychain put back). Only
      // if it can do the same with a new key is the old one truly gone: then
      // nobody can open what was locked with it, and we start again.
      let probe = random(32)
      guard let again = try? PhoneMaster.unwrap(PhoneMaster.wrap(probe, only: true)), again.bytes == probe.bytes else {
        throw VaultError("the phone does not answer", "LOCKED")
      }
      forget()
    } else if status != errSecItemNotFound {
      // Make a new key only when there truly is none.
      throw VaultError("the phone has not been unlocked yet", "LOCKED")
    }
    let k = random(32)
    var add = PhoneMaster.item
    add[kSecValueData as String] = try Packer.pack(PhoneMaster.wrap(k)).withUnsafeBytes { Data($0) }
    add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    guard SecItemAdd(add as CFDictionary, nil) == errSecSuccess else { throw VaultError("could not keep the key", "LOCKED") }
    known = k
    return k
  }

  // The Enclave made no key the first time: it gets another chance.
  private func wrapNow(_ k: Key) {
    guard let w = try? PhoneMaster.wrap(k, only: true), let back = try? PhoneMaster.unwrap(w), back.bytes == k.bytes,
          let packed = try? Packer.pack(w) else { return }
    SecItemUpdate(PhoneMaster.item as CFDictionary, [kSecValueData as String: packed.withUnsafeBytes { Data($0) }] as CFDictionary)
  }

  func forget() {
    known = nil
    SecItemDelete(PhoneMaster.item as CFDictionary)
  }

  private static func wrap(_ k: Key, only: Bool = false) throws -> Wrapped {
    guard SecureEnclave.isAvailable, // false only in the simulator
          let rule = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, .privateKeyUsage, nil),
          let inside = try? SecureEnclave.P256.KeyAgreement.PrivateKey(accessControl: rule) else {
      if only { throw VaultError("no Secure Enclave") }
      return Wrapped(enclave: false, sealed: k)
    }
    let once = P256.KeyAgreement.PrivateKey()
    let shared = try once.sharedSecretFromKeyAgreement(with: inside.publicKey)
    let pub = once.publicKey.rawRepresentation
    let sealed = try k.withUnsafeBytes { try lock(between(shared, pub), $0, "master") }
    return Wrapped(enclave: true, blob: Key(data: inside.dataRepresentation), pub: Key(data: pub), sealed: Key(data: sealed))
  }

  private static func unwrap(_ w: Wrapped) throws -> Key {
    if !w.enclave { return w.sealed }
    let inside = try SecureEnclave.P256.KeyAgreement.PrivateKey(dataRepresentation: Data(w.blob.bytes))
    let pub = Data(w.pub.bytes)
    let shared = try inside.sharedSecretFromKeyAgreement(with: P256.KeyAgreement.PublicKey(rawRepresentation: pub))
    return Key(taking: try unlock(between(shared, pub), Data(w.sealed.bytes), "master"))
  }

  private static func between(_ shared: SharedSecret, _ pub: Data) -> Key {
    shared.hkdfDerivedSymmetricKey(using: SHA256.self, salt: pub, sharedInfo: utf8("offline-master-v1"), outputByteCount: 32)
  }
}

// MARK: - The way in

@objc(Vault)
class Vault: NSObject {
  @objc static func requiresMainQueueSetup() -> Bool { false }

  private static let turn = NSRecursiveLock()
  private static let master = PhoneMaster()
  private static let core: VaultCore = {
    let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    return VaultCore(VaultFiles(base.appendingPathComponent("vault"), master))
  }()
  static func alone<T>(_ f: () throws -> T) rethrows -> T {
    turn.lock()
    defer { turn.unlock() }
    return try f()
  }

  /// The key for photos, videos and voice messages (VaultFiles.swift).
  static func fileKey() throws -> Key { try alone { try master.key() } }

  // call(op, args as JSON) → JSON, at once. Failed: {"error", "code"}.
  @objc(call:args:)
  func call(_ op: NSString, args: NSString) -> NSString {
    var out: Reply
    do {
      guard let o = try JSONSerialization.jsonObject(with: Data((args as String).utf8)) as? [String: Any] else { throw VaultError("bad request") }
      out = try Vault.alone { try Vault.core.call(op as String, Args(o)) }
    } catch let e as VaultError {
      out = ["error": e.message]
      if let c = e.code { out["code"] = c }
    } catch {
      out = ["error": "could not open it"]
    }
    guard let d = try? JSONSerialization.data(withJSONObject: out, options: .withoutEscapingSlashes) else { return "{\"error\":\"no answer\"}" }
    return String(decoding: d, as: UTF8.self) as NSString
  }

  // MARK: The app's own storage (MMKV)
  //
  // Chats and settings are encrypted by MMKV with AES-128. Its key goes
  // straight from here to MMKV (scripts/patch-mmkv.js), not by way of
  // JavaScript, which only says which one: ours, or the one that builds before
  // this kept in the Keychain. nil: there is no such key now.
  @objc static func storageKey(_ which: NSString) -> NSData? {
    switch which {
    case "vault:storage-key-v1":
      guard let k = try? fileKey() else { return nil }
      return Data(hkdf(k, utf8("offline-storage-v1"), "mmkv", 16).bytes) as NSData
    case "keychain:storage-key-v1":
      if case .here(let k) = SecureStore.oldStorageKey() { return k as NSData }
      return nil
    default: return nil
    }
  }

  // storageId() → tells one storage key from another (a hash), or nil while
  // the phone has not been unlocked since it was started.
  @objc func storageId() -> NSString? {
    guard let k = try? Vault.fileKey() else {
      Vault.startAgainWhenUnlocked()
      return nil
    }
    return hkdf(k, utf8("offline-storage-v1"), "id", 12).b64 as NSString
  }

  // hasOldStorageKey() → "yes", "no", or nil when it can't be told now.
  @objc func hasOldStorageKey() -> NSString? {
    switch SecureStore.oldStorageKey() {
    case .here: return "yes"
    case .none: return "no"
    case .cannotTell: return nil
    }
  }

  // dropStorage(name): the files of a store that is not open.
  @objc(dropStorage:)
  func dropStorage(_ name: NSString) -> NSString? {
    let folder = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("mmkv")
    for f in [name as String, (name as String) + ".crc"] { try? FileManager.default.removeItem(at: folder.appendingPathComponent(f)) }
    return nil
  }
  @objc func forgetOldStorageKey() -> NSString? {
    SecureStore.forgetOldStorageKey()
    return nil
  }

  // iOS can start the app for a call before the phone has been unlocked since
  // a restart. Then nothing can be read, and JavaScript starts without an
  // identity. As soon as the phone is unlocked it is started once more.
  private static var watching: [NSObjectProtocol] = []
  private static func startAgainWhenUnlocked() {
    DispatchQueue.main.async {
      if !watching.isEmpty { return }
      let look: (Notification) -> Void = { _ in
        if watching.isEmpty || CallManager.inCall { return }
        if (try? fileKey()) == nil { return }
        watching.forEach { NotificationCenter.default.removeObserver($0) }
        watching = []
        RCTTriggerReloadCommandListeners("the phone was unlocked")
      }
      for name in [UIApplication.protectedDataDidBecomeAvailableNotification, UIApplication.willEnterForegroundNotification,
                   UIApplication.didEnterBackgroundNotification] {
        watching.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main, using: look))
      }
    }
  }
}
