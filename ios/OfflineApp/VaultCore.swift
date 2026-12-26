//  VaultCore.swift: the key room. Everything that touches a secret key.
//
//  JavaScript never holds a secret key. It asks for things to be done ("sign
//  this", "encrypt this for that person") and gets the result. How the
//  protocols work and why is told in src/services/cryptoCore.js, which does
//  exactly the same in JavaScript and is what this file is tested against, in
//  both directions. The parts that go to the relay by way of the middle server
//  are in VaultWire.swift, and where the keys lie on the phone in Vault.swift.
//
//  Secret bytes are kept in `Key`, which overwrites them when it is let go.
//  Exceptions, because the app needs them itself: the texts, and the keys of
//  attachments, which travel inside the texts.
import Foundation
#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto // the same thing on Linux, for tests
#endif
#if canImport(OfflineMlkem)
import OfflineMlkem // on the phone: offline_mlkem.h in the bridging header
#endif

typealias Key = SymmetricKey
typealias Bytes = [UInt8]

struct VaultError: Error {
  let message: String
  var code: String?
  init(_ message: String, _ code: String? = nil) { self.message = message; self.code = code }
}

// MARK: - Bytes

func wipe(_ p: UnsafeMutableRawBufferPointer) {
  guard let start = p.baseAddress else { return }
  #if canImport(Darwin)
  memset_s(start, p.count, 0, p.count)
  #else
  explicit_bzero(start, p.count)
  #endif
}

/// n secret bytes that `fill` writes. No copy of them is left behind.
func secret(_ n: Int, _ fill: (UnsafeMutableRawBufferPointer) throws -> Void) rethrows -> Key {
  let p = UnsafeMutableRawBufferPointer.allocate(byteCount: n, alignment: 16)
  p.initializeMemory(as: UInt8.self, repeating: 0)
  defer { wipe(p); p.deallocate() }
  try fill(p)
  return Key(data: UnsafeRawBufferPointer(p))
}

func join(_ parts: any ContiguousBytes...) -> Key {
  secret(parts.reduce(0) { n, p in n + p.withUnsafeBytes { $0.count } }) { out in
    var at = 0
    for p in parts {
      p.withUnsafeBytes { b in
        if b.count > 0 { out[at..<(at + b.count)].copyBytes(from: b) }
        at += b.count
      }
    }
  }
}

extension SymmetricKey {
  var count: Int { withUnsafeBytes { $0.count } }
  func part(_ from: Int, _ to: Int) -> Key { withUnsafeBytes { Key(data: UnsafeRawBufferPointer(rebasing: $0[from..<to])) } }
  /// For things that are not secret, or that have to leave this room.
  var bytes: Bytes { withUnsafeBytes { Bytes($0) } }
  var b64: String { withUnsafeBytes { Data($0).base64EncodedString() } }

  /// Takes over what a library handed out as Data, and wipes that.
  init(taking d: Data) {
    var d = d
    self = d.withUnsafeBytes { SymmetricKey(data: $0) }
    d.resetBytes(in: d.startIndex..<d.endIndex)
  }
  init(b64 s: String) throws { self.init(taking: try unb64(s)) }
}

func random(_ n: Int) -> Key { Key(size: SymmetricKeySize(bitCount: n * 8)) }
func utf8(_ s: String) -> Bytes { Bytes(s.utf8) }
func text(_ b: some Sequence<UInt8>) -> String { String(decoding: Bytes(b), as: UTF8.self) }
func b64(_ b: some Sequence<UInt8>) -> String { Data(b).base64EncodedString() }
func unb64(_ s: String) throws -> Data {
  guard let d = Data(base64Encoded: s) else { throw VaultError("not base64") }
  return d
}
func sha256(_ b: some DataProtocol) -> Bytes { Bytes(SHA256.hash(data: b)) }
func sha256(_ k: Key) -> Bytes { k.withUnsafeBytes { sha256($0) } }
func lines(_ s: String) -> [String] { s.components(separatedBy: "\n") }

// MARK: - AES-GCM, HMAC, HKDF

func lock(_ key: Key, _ plain: some DataProtocol, _ aad: String) throws -> Data {
  guard let out = try AES.GCM.seal(plain, using: key, authenticating: utf8(aad)).combined else { throw VaultError("could not encrypt") }
  return out
}
func unlock(_ key: Key, _ packed: Data, _ aad: String) throws -> Data {
  try AES.GCM.open(AES.GCM.SealedBox(combined: packed), using: key, authenticating: utf8(aad))
}

func mac(_ key: Key, _ data: Bytes) -> Key {
  HMAC<SHA256>.authenticationCode(for: data, using: key).withUnsafeBytes { Key(data: $0) }
}

func hkdf(_ ikm: Key, _ salt: any ContiguousBytes, _ info: String, _ n: Int = 32) -> Key {
  salt.withUnsafeBytes { HKDF<SHA256>.deriveKey(inputKeyMaterial: ikm, salt: $0, info: utf8(info), outputByteCount: n) }
}

// MARK: - Padding

enum Padding {
  static let buckets = [1024, 4096, 16384, 65536, 262144, 1048576]
  static func count(_ n: Int) -> Bytes { withUnsafeBytes(of: UInt32(n).littleEndian) { Bytes($0) } }

  static func add(_ plain: some Collection<UInt8>) -> Bytes {
    let n = plain.count
    let size = buckets.first { 4 + n <= $0 } ?? 4 + n
    var out = count(n)
    out.reserveCapacity(size)
    out.append(contentsOf: plain)
    if size > 4 + n { out.append(contentsOf: random(size - 4 - n).bytes) }
    return out
  }

  static func remove(_ d: Data) throws -> Data {
    let b = Data(d)
    guard b.count >= 4 else { throw VaultError("padded bytes too short") }
    let n = Int(b.withUnsafeBytes { UInt32(littleEndian: $0.loadUnaligned(as: UInt32.self)) })
    guard n <= b.count - 4 else { throw VaultError("invalid pad length") }
    return b.subdata(in: 4..<(4 + n))
  }
}

// MARK: - P-256, X25519, ML-KEM-768

enum EC {
  private static let head: Bytes = [
    0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01,
    0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
  ]
  static func raw(_ d: Data) throws -> Data {
    let b = Data(d)
    if b.count == 65, b[0] == 4 { return b }
    if b.count == 91 { return b.subdata(in: 26..<91) }
    throw VaultError("unexpected key length: \(b.count)")
  }
  static func spki(_ raw: Data) -> String { b64(head + raw) }

  /// The 32 secret bytes, also out of the PKCS8 form of the oldest builds.
  static func scalar(_ k: Key) throws -> Key {
    if k.count == 32 { return k }
    let at = k.withUnsafeBytes { b -> Int? in
      var i = 4
      while i < b.count - 33 { if b[i] == 4, b[i + 1] == 0x20 { return i + 2 }; i += 1 }
      return nil
    }
    guard let at else { throw VaultError("cannot read the private key") }
    return k.part(at, at + 32)
  }

  static func make() -> (priv: Key, pub: String) {
    let k = P256.KeyAgreement.PrivateKey()
    return (Key(taking: k.rawRepresentation), spki(k.publicKey.x963Representation))
  }
  static func pub(of priv: Key) throws -> String {
    spki(try priv.withUnsafeBytes { try P256.KeyAgreement.PrivateKey(rawRepresentation: $0) }.publicKey.x963Representation)
  }
  static func dh(_ priv: Key, _ pub: String) throws -> Key {
    let mine = try priv.withUnsafeBytes { try P256.KeyAgreement.PrivateKey(rawRepresentation: $0) }
    let theirs = try P256.KeyAgreement.PublicKey(x963Representation: raw(unb64(pub)))
    return try mine.sharedSecretFromKeyAgreement(with: theirs).withUnsafeBytes { Key(data: $0) }
  }
  static func sign(_ priv: Key, _ msg: String) throws -> String {
    let k = try priv.withUnsafeBytes { try P256.Signing.PrivateKey(rawRepresentation: $0) }
    return try k.signature(for: utf8(msg)).rawRepresentation.base64EncodedString()
  }
  static func verify(_ pub: String, _ msg: String, _ sig: String) -> Bool {
    guard let p = try? raw(unb64(pub)), let k = try? P256.Signing.PublicKey(x963Representation: p),
          let s = try? P256.Signing.ECDSASignature(rawRepresentation: unb64(sig)) else { return false }
    return k.isValidSignature(s, for: utf8(msg))
  }
}

enum X {
  static func make() -> (priv: Key, pub: Data) {
    let k = Curve25519.KeyAgreement.PrivateKey()
    return (Key(taking: k.rawRepresentation), k.publicKey.rawRepresentation)
  }
  static func dh(_ priv: Key, _ pub: Data) throws -> Key {
    let mine = try priv.withUnsafeBytes { try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: $0) }
    let theirs = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: pub)
    return try mine.sharedSecretFromKeyAgreement(with: theirs).withUnsafeBytes {
      // All zeros: a public key made so that everyone gets the same answer.
      guard $0.contains(where: { $0 != 0 }) else { throw VaultError("not a usable key") }
      return Key(data: $0)
    }
  }
}

enum KEM {
  static let pubSize = 1184, ctSize = 1088, privSize = 2400

  static func make(seed: Key = random(64)) throws -> (priv: Key, pub: Bytes) {
    var pub = Bytes(repeating: 0, count: pubSize)
    let priv = try secret(privSize) { sk in
      let ok = seed.withUnsafeBytes { offline_mlkem_keypair(&pub, sk.bindMemory(to: UInt8.self).baseAddress, $0.bindMemory(to: UInt8.self).baseAddress) }
      if ok != 0 || seed.count != 64 { throw VaultError("no ML-KEM key") }
    }
    return (priv, pub)
  }
  static func encapsulate(_ pub: Bytes) throws -> (ct: Bytes, ss: Key) {
    guard pub.count == pubSize else { throw VaultError("bad ML-KEM key") }
    var ct = Bytes(repeating: 0, count: ctSize)
    let ss = try secret(32) { s in
      let ok = random(32).withUnsafeBytes { offline_mlkem_encapsulate(&ct, s.bindMemory(to: UInt8.self).baseAddress, pub, $0.bindMemory(to: UInt8.self).baseAddress) }
      if ok != 0 { throw VaultError("bad ML-KEM key") }
    }
    return (ct, ss)
  }
  static func decapsulate(_ ct: Bytes, _ priv: Key) throws -> Key {
    guard ct.count == ctSize, priv.count == privSize else { throw VaultError("bad ML-KEM ciphertext") }
    return try secret(32) { s in
      let ok = priv.withUnsafeBytes { offline_mlkem_decapsulate(s.bindMemory(to: UInt8.self).baseAddress, ct, $0.bindMemory(to: UInt8.self).baseAddress) }
      if ok != 0 { throw VaultError("bad ML-KEM ciphertext") }
    }
  }
}

// MARK: - Packing secrets for the disk

protocol Packed { init(); mutating func pack(_ p: Packer) throws }

/// The same function of a type writes it and reads it, so the two can't differ.
/// Counts first, so that the secret bytes are written once and in one place.
final class Packer {
  private enum Mode { case count, write, read }
  private let mode: Mode
  private let b: UnsafeMutableRawBufferPointer
  private var at = 0
  private init(_ mode: Mode, _ b: UnsafeMutableRawBufferPointer) { self.mode = mode; self.b = b }

  static func pack<T: Packed>(_ value: T) throws -> Key {
    var v = value
    let c = Packer(.count, UnsafeMutableRawBufferPointer(start: nil, count: 0))
    try v.pack(c)
    return try secret(c.at) { try v.pack(Packer(.write, $0)) }
  }
  static func unpack<T: Packed>(_ k: Key) throws -> T {
    var v = T()
    try k.withUnsafeBytes { try v.pack(Packer(.read, UnsafeMutableRawBufferPointer(mutating: $0))) }
    return v
  }

  private func room(_ n: Int) throws -> UnsafeMutableRawBufferPointer? {
    defer { at += n }
    if mode == .count { return nil }
    guard n >= 0, at + n <= b.count else { throw VaultError("damaged key file") }
    return UnsafeMutableRawBufferPointer(rebasing: b[at..<(at + n)])
  }
  func int(_ v: inout Int) throws {
    guard let r = try room(8) else { return }
    if mode == .write { r.storeBytes(of: Int64(v).littleEndian, as: Int64.self) } else { v = Int(Int64(littleEndian: r.loadUnaligned(as: Int64.self))) }
  }
  func double(_ v: inout Double) throws { var i = Int(bitPattern: UInt(v.bitPattern)); try int(&i); v = Double(bitPattern: UInt64(UInt(bitPattern: i))) }
  func flag(_ v: inout Bool) throws { var i = v ? 1 : 0; try int(&i); v = i == 1 }
  func text(_ v: inout String) throws {
    var n = v.utf8.count
    try int(&n)
    guard let r = try room(n) else { return }
    if mode == .write { r.copyBytes(from: v.utf8) } else { v = String(decoding: r, as: UTF8.self) }
  }
  func key(_ v: inout Key) throws {
    var n = v.count
    try int(&n)
    guard let r = try room(n) else { return }
    if mode == .write { v.withUnsafeBytes { r.copyMemory(from: $0) } } else { v = Key(data: UnsafeRawBufferPointer(r)) }
  }
  func maybe<T>(_ v: inout T?, _ empty: T, _ f: (inout T) throws -> Void) throws {
    var there = v != nil
    try flag(&there)
    if !there { v = nil; return }
    var x = v ?? empty
    try f(&x)
    v = x
  }
  func text(_ v: inout String?) throws { try maybe(&v, "") { try text(&$0) } }
  func key(_ v: inout Key?) throws { try maybe(&v, Packer.none) { try key(&$0) } }
  func list<T>(_ v: inout [T], _ empty: @autoclosure () -> T, _ f: (inout T) throws -> Void) throws {
    var n = v.count
    try int(&n)
    if mode == .read {
      guard n >= 0, n <= b.count else { throw VaultError("damaged key file") }
      v = []
      for _ in 0..<n { var x = empty(); try f(&x); v.append(x) }
    } else { for i in v.indices { try f(&v[i]) } }
  }
  static let none = Key(data: Bytes())
}

struct Identity: Packed {
  var pub = "", priv = Packer.none
  mutating func pack(_ p: Packer) throws { try p.text(&pub); try p.key(&priv) }
}

struct Prekeys: Packed {
  struct One { var id = 0, pub = "", priv = Packer.none, ts = 0 }
  var spk: [One] = [], kem: [One] = [], opk: [One] = [], next = 1
  mutating func pack(_ p: Packer) throws {
    func one(_ o: inout One) throws { try p.int(&o.id); try p.text(&o.pub); try p.key(&o.priv); try p.int(&o.ts) }
    try p.list(&spk, One(), one)
    try p.list(&kem, One(), one)
    try p.list(&opk, One(), one)
    try p.int(&next)
  }
}

struct ControlKey {
  var id = "", k = Packer.none, heard = false
}

struct Names: Packed {
  var all: [String] = []
  mutating func pack(_ p: Packer) throws { try p.list(&all, "") { try p.text(&$0) } }
}

/// The keys other people's marks are made with, by their id.
struct Marks: Packed {
  struct One { var id = "", k = Packer.none }
  var all: [String: Key] = [:]
  mutating func pack(_ p: Packer) throws {
    var l = all.map { One(id: $0.key, k: $0.value) }
    try p.list(&l, One()) { try p.text(&$0.id); try p.key(&$0.k) }
    all = Dictionary(l.map { ($0.id, $0.k) }, uniquingKeysWith: { a, _ in a })
  }
}

/// One conversation's Double Ratchet. What each field is for: cryptoCore.js, newSession.
struct Session: Packed {
  struct Skipped { var name = "", mk = Packer.none, ts = 0 }
  var format = 1
  var initiator = false, peerPub = ""
  var root0 = Packer.none, root = Packer.none
  var sendCk: Key?, recvCk: Key?
  var sendDhPub = "", sendDh = Packer.none, peerDh: String?
  var sendCount = 0, recvCount = 0, prevSendCount = 0
  var skipped: [String: Skipped] = [:]
  var earlySendCk: Key?, earlySendN = 0, earlyRecvCk: Key?, earlyRecvN = 0
  var pqInit: String?, earlyPq: String?, toKem: String?
  var kemSeed: Key?, kemField: String?
  var answered = false, pqBootstrapped = false
  var hsMain: String?, hsEarly: String?
  var born = 0.0, bornHere = 0.0, lastMain = 0.0
  var ctl: [ControlKey] = []
  var seq = 0

  mutating func pack(_ p: Packer) throws {
    try p.int(&format)
    guard format == 1 else { throw VaultError("unknown session format") }
    try p.flag(&initiator); try p.text(&peerPub)
    try p.key(&root0); try p.key(&root)
    try p.key(&sendCk); try p.key(&recvCk)
    try p.text(&sendDhPub); try p.key(&sendDh); try p.text(&peerDh)
    try p.int(&sendCount); try p.int(&recvCount); try p.int(&prevSendCount)
    var kept = Array(skipped.values)
    try p.list(&kept, Skipped()) { try p.text(&$0.name); try p.key(&$0.mk); try p.int(&$0.ts) }
    skipped = Dictionary(kept.map { ($0.name, $0) }, uniquingKeysWith: { a, _ in a })
    try p.key(&earlySendCk); try p.int(&earlySendN); try p.key(&earlyRecvCk); try p.int(&earlyRecvN)
    try p.text(&pqInit); try p.text(&earlyPq); try p.text(&toKem)
    try p.key(&kemSeed); try p.text(&kemField)
    try p.flag(&answered); try p.flag(&pqBootstrapped)
    try p.text(&hsMain); try p.text(&hsEarly)
    try p.double(&born); try p.double(&bornHere); try p.double(&lastMain)
    try p.list(&ctl, ControlKey()) { try p.text(&$0.id); try p.key(&$0.k); try p.flag(&$0.heard) }
    try p.int(&seq)
  }
}

struct OldSession: Packed {
  var at = 0, s = Session()
  mutating func pack(_ p: Packer) throws { try p.int(&at); try s.pack(p) }
}

/// Where the secrets lie. nil: nothing there.
protocol VaultStore: AnyObject {
  func read(_ name: String) throws -> Key?
  func write(_ name: String, _ value: Key?) throws
  func destroy()
}

/// The newest things, up to a number of them.
struct Recent<K: Hashable, V> {
  private(set) var order: [K] = []
  private var all: [K: V] = [:]
  let most: Int
  init(_ most: Int) { self.most = most }
  subscript(_ k: K) -> V? { all[k] }
  mutating func set(_ k: K, _ v: V) {
    if all.updateValue(v, forKey: k) != nil { order.removeAll { $0 == k } }
    order.append(k)
    if order.count > most { all[order.removeFirst()] = nil }
  }
  @discardableResult mutating func take(_ k: K) -> V? {
    guard let v = all.removeValue(forKey: k) else { return nil }
    order.removeAll { $0 == k }
    return v
  }
  mutating func clear() { order = []; all = [:] }
}

// MARK: - What the app asks with

struct Args {
  let o: [String: Any]
  init(_ o: [String: Any]) { self.o = o }
  func maybe(_ k: String) -> String? { o[k] as? String }
  func str(_ k: String) throws -> String {
    guard let s = o[k] as? String else { throw VaultError("missing: " + k) }
    return s
  }
  func int(_ k: String) throws -> Int {
    guard let n = o[k] as? NSNumber, n.doubleValue.magnitude < 9e15 else { throw VaultError("missing: " + k) }
    return Int(n.doubleValue.rounded(.down))
  }
  func double(_ k: String) -> Double { (o[k] as? NSNumber)?.doubleValue ?? 0 }
  func flag(_ k: String) -> Bool { (o[k] as? NSNumber)?.boolValue ?? false }
  func sub(_ k: String) -> Args? { (o[k] as? [String: Any]).map(Args.init) }
  func list(_ k: String) -> [Args] { ((o[k] as? [[String: Any]]) ?? []).map(Args.init) }
  func data(_ k: String) throws -> Data { try unb64(str(k)) }
  func datas(_ k: String) throws -> [Data] {
    guard let l = o[k] as? [String] else { throw VaultError("missing: " + k) }
    return try l.map(unb64)
  }
  func key(_ k: String) throws -> Key { try Key(b64: str(k)) }
  func maybeKey(_ k: String) throws -> Key? { try maybe(k).map { try Key(b64: $0) } }
}

typealias Reply = [String: Any]

// MARK: - The room

final class VaultCore {
  let store: VaultStore
  let wire = VaultWire()
  private lazy var groups = VaultGroups(.init(
    load: { [unowned self] in try self.get("grp:" + $0) },
    save: { [unowned self] in try self.keepGroup($0, $1) },
    toThem: { [unowned self] in try self.markKey($0) },
    fromThem: { [unowned self] in (try self.get("marks") as Marks?)?.all[$0] },
    now: { [unowned self] in self.now }))
  private var pending: Identity? // made or read from a sign-in code, not yet ours

  init(_ store: VaultStore) { self.store = store }

  private func get<T: Packed>(_ name: String) throws -> T? { try store.read(name).map { try Packer.unpack($0) } }
  private func set<T: Packed>(_ name: String, _ v: T?) throws { try store.write(name, v.map { try Packer.pack($0) }) }

  private var now: Int { Int(Date().timeIntervalSince1970) }
  private var clock: Double { Date().timeIntervalSince1970 }

  // ---- identity ----

  private func identity() throws -> Identity {
    guard let k: Identity = try get("id") else { throw VaultError("no identity", "NO_IDENTITY") }
    return k
  }

  private static let letters = Array("ABCDEFGHJKLMNPQRSTUVWXYZ23456789")
  private func clean(_ p: String?) -> String {
    String(decoding: (p ?? "").uppercased().utf8.filter { ($0 >= 65 && $0 <= 90) || ($0 >= 48 && $0 <= 57) }, as: UTF8.self)
  }
  private func signInKey(_ password: String?, _ salt: Data) -> Key {
    hkdf(Key(data: utf8(clean(password))), utf8("offline-signin-v4") + salt, "signin-key")
  }

  private func signInCode(_ id: String?) throws -> Reply {
    let me = try identity()
    let id = id ?? ""
    guard VaultCore.isId(id) || id.isEmpty else { throw VaultError("bad id") }
    let picked = random(16).bytes.map { VaultCore.letters[Int($0 & 31)] }
    let password = stride(from: 0, to: 16, by: 4).map { String(picked[$0..<($0 + 4)]) }.joined(separator: "-")
    let salt = Data(random(16).bytes)
    let body = Key(data: utf8("{\"pub\":\"\(me.pub)\",\"priv\":\"\(me.priv.b64)\",\"id\":\"\(id)\"}"))
    let sealed = try body.withUnsafeBytes { try lock(signInKey(password, salt), $0, "OFFLINE4") }
    return ["code": "OFFLINE4:" + b64(salt) + ":" + b64(sealed), "password": password]
  }

  static func isId(_ s: String) -> Bool {
    s.utf8.count >= 6 && s.utf8.count <= 80 && s.utf8.allSatisfy { ($0 >= 48 && $0 <= 57) || ($0 >= 65 && $0 <= 90) || ($0 >= 97 && $0 <= 122) || $0 == 45 || $0 == 95 }
  }

  private func readSignInCode(_ raw: String, _ password: String?) throws -> (key: Identity, id: String) {
    let code = raw.filter { !$0.isWhitespace }
    guard code.hasPrefix("OFFLINE"), let v = code.dropFirst(7).first, "1234".contains(v), code.dropFirst(8).first == ":" else {
      throw VaultError("This is not an Offline sign-in code")
    }
    let parts = code.dropFirst(9).components(separatedBy: ":")
    var pub = "", priv = "", id = ""
    if v == "4" {
      guard parts.count == 2 else { throw VaultError("The code is incomplete") }
      guard !clean(password).isEmpty else { throw VaultError("Enter the password shown next to the code") }
      guard let plain = try? unlock(signInKey(password, unb64(parts[0])), unb64(parts[1]), "OFFLINE4"),
            let o = (try? JSONSerialization.jsonObject(with: plain)) as? [String: Any] else {
        throw VaultError("Wrong password, or the code is damaged")
      }
      pub = o["pub"] as? String ?? ""; priv = o["priv"] as? String ?? ""; id = o["id"] as? String ?? ""
    } else {
      guard parts.count >= 2 else { throw VaultError("The code is incomplete") }
      pub = parts[0]; priv = parts[1]
      let at = v == "1" ? 2 : v == "2" ? 4 : 6
      id = parts.count > at ? parts[at] : ""
    }
    guard !pub.isEmpty, !priv.isEmpty else { throw VaultError("The code is incomplete") }
    guard let scalar = try? EC.scalar(Key(b64: priv)), let point = try? EC.spki(EC.raw(unb64(pub))) else {
      throw VaultError("Damaged code (identity key)")
    }
    guard (try? EC.pub(of: scalar)) == point else { throw VaultError("Damaged code: keys do not match") }
    guard id.isEmpty || VaultCore.isId(id) else { throw VaultError("Damaged code (id)") }
    return (Identity(pub: point, priv: scalar), id)
  }

  // ---- prekeys ----

  private static let rotate = 7 * 86400, keepFor = 35 * 86400
  /// The number of a prekey is signed with it. From here on up it says: this app
  /// needs no id on what is sent to it (`older` in messages.js). So nobody can
  /// pretend that it is one that does.
  private static let noIdFrom = 1 << 40
  private func prekeys() throws -> Prekeys { try get("prekeys") ?? Prekeys() }
  private func newest(_ a: [Prekeys.One]) -> Prekeys.One? { a.reduce(nil) { m, e in m == nil || e.ts > m!.ts ? e : m } }

  private func ensurePrekeys() throws -> Bool {
    let t = now
    var s = try prekeys()
    var changed = false
    if s.next < VaultCore.noIdFrom { s.next += VaultCore.noIdFrom }
    func next() -> Int { defer { s.next += 1 }; return s.next }
    if newest(s.spk).map({ t - $0.ts > VaultCore.rotate || $0.id < VaultCore.noIdFrom }) ?? true {
      let k = X.make()
      s.spk.append(.init(id: next(), pub: b64(k.pub), priv: k.priv, ts: t))
      changed = true
    }
    if newest(s.kem).map({ t - $0.ts > VaultCore.rotate }) ?? true {
      let k = try KEM.make()
      s.kem.append(.init(id: next(), pub: b64(k.pub), priv: k.priv, ts: t))
      changed = true
    }
    // Forget old private halves (forward secrecy for first messages). After a
    // long time away the ML-KEM key before the newest stays one more turn:
    // what still waits on the server was sealed to it.
    let lastSpk = newest(s.spk)!.id, lastKem = newest(s.kem)!.id
    let before = newest(s.kem.filter { $0.id != lastKem })?.id
    s.spk.removeAll { $0.id != lastSpk && t - $0.ts > VaultCore.keepFor }
    s.kem.removeAll { $0.id != lastKem && $0.id != before && t - $0.ts > VaultCore.keepFor }
    try set("prekeys", s)
    return changed
  }

  private func oneTimePrekeys(_ n: Int) throws -> [Reply] {
    var s = try prekeys()
    var out: [Reply] = []
    for _ in 0..<max(0, min(n, 300)) {
      let k = X.make()
      s.opk.append(.init(id: s.next, pub: "", priv: k.priv, ts: 0))
      out.append(["id": s.next, "key": b64(k.pub)])
      s.next += 1
    }
    s.opk.sort { $0.id < $1.id }
    if s.opk.count > 300 { s.opk.removeFirst(s.opk.count - 300) } // never more unused ones
    try set("prekeys", s)
    return out
  }

  private func kemTag(_ pub: String) throws -> String { b64(sha256(try unb64(pub)).prefix(9)) }

  // ---- PQXDH ----

  private struct Bundle { let spkId: String, spk: Data, kemId: String, kem: Bytes, kemText: String }
  private struct Opk { let id: String, key: Data }
  private func name(_ a: Args, _ k: String) throws -> String { try a.maybe(k) ?? String(a.int(k)) }
  private func bundle(_ a: Args) throws -> Bundle? {
    guard let b = a.sub("bundle") else { return nil }
    return try Bundle(spkId: name(b, "spk_id"), spk: b.data("spk"), kemId: name(b, "kem_id"), kem: Bytes(b.data("kem")), kemText: b.str("kem"))
  }
  private func opk(_ a: Args) throws -> Opk? { try a.sub("opk").map { try Opk(id: name($0, "id"), key: $0.data("key")) } }

  private func handshake(_ root: Key, _ b: Bundle, _ o: Opk?, _ salt: String) throws -> (root: Key, field: String) {
    let e = try KEM.encapsulate(b.kem)
    let sk = X.make()
    let x1 = try X.dh(sk.priv, b.spk)
    let x2 = try o.map { try X.dh(sk.priv, $0.key) } ?? Packer.none
    let oid = o?.id ?? "-"
    let next = hkdf(join(root, e.ss, x1, x2), utf8(salt), "pqxdh2|\(b.spkId)|\(b.kemId)|\(oid)")
    return (next, ["P2", b.spkId, b.kemId, oid, b64(e.ct), b64(sk.pub)].joined(separator: ","))
  }

  private func answerHandshake(_ root: Key, _ field: String, _ salt: String) throws -> (root: Key, opk: String?) {
    let p = field.components(separatedBy: ",")
    guard p.count == 6, p[0] == "P2" else { throw VaultError("bad handshake") }
    let s = try prekeys()
    guard let spk = s.spk.first(where: { String($0.id) == p[1] }), let kem = s.kem.first(where: { String($0.id) == p[2] }) else {
      throw VaultError("prekey expired")
    }
    let once = p[3] == "-" ? nil : s.opk.first { String($0.id) == p[3] }
    if p[3] != "-", once == nil { throw VaultError("one-time prekey already used") }
    let ss = try KEM.decapsulate(Bytes(unb64(p[4])), kem.priv)
    let eph = try unb64(p[5])
    let x1 = try X.dh(spk.priv, eph)
    let x2 = try once.map { try X.dh($0.priv, eph) } ?? Packer.none
    return (hkdf(join(root, ss, x1, x2), utf8(salt), "pqxdh2|\(p[1])|\(p[2])|\(p[3])"), once == nil ? nil : p[3])
  }

  // ---- envelopes (SEALED2) ----

  private var capsules = Recent<String, (tag: String, ss: Key)>(400) // made by us, for the packets of one call
  private var opened = Recent<String, (tag: String, ss: Key, at: Double)>(60) // made for us
  private var tags = Recent<String, String>(20) // our ML-KEM public key -> tag

  private func makeCapsule(_ kem: String) throws -> Reply {
    let e = try KEM.encapsulate(Bytes(unb64(kem)))
    let ct = b64(e.ct), tag = try kemTag(kem)
    capsules.set(ct, (tag, e.ss))
    return ["tag": tag, "ct": ct]
  }

  private func openCapsule(_ tag: String, _ ct: String) throws -> Key {
    while let old = opened.order.first, abs(clock - opened[old]!.at) >= 600 { opened.take(old) }
    if let have = opened[ct], have.tag == tag { return have.ss }
    let mine = try prekeys().kem.first {
      if tags[$0.pub] == nil { tags.set($0.pub, try kemTag($0.pub)) }
      return tags[$0.pub] == tag
    }
    guard let mine else { throw VaultError("sealed to a key we no longer have", "OLD_KEY") }
    let ss = try KEM.decapsulate(Bytes(unb64(ct)), mine.priv)
    opened.set(ct, (tag, ss, clock))
    return ss
  }

  private static func b64Letter(_ c: UInt8) -> Bool { (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 43 || c == 47 }
  static func isDeliveryKey(_ s: String) -> Bool { s.utf8.count >= 16 && s.utf8.count <= 64 && s.utf8.allSatisfy { b64Letter($0) || $0 == 61 } }
  static func isTag(_ s: String) -> Bool { s.utf8.count == 12 && s.utf8.allSatisfy(b64Letter) }
  static func isLog(_ s: String) -> Bool {
    let p = s.components(separatedBy: ".")
    let ten = { (x: String) in x.utf8.count == 10 && x.utf8.allSatisfy { $0 >= 48 && $0 <= 57 } }
    let long = { (x: String, n: Int, end: String) in x.utf8.count == n + end.utf8.count && x.hasSuffix(end) && x.utf8.prefix(n).allSatisfy(b64Letter) }
    return p.count == 4 && ten(p[0]) && long(p[1], 43, "=") && ten(p[2]) && long(p[3], 86, "==")
  }

  /// "gate.name.line.number.theirs", see gates.js
  static func isWay(_ s: String) -> Bool {
    let p = s.components(separatedBy: ".")
    let digits = { (x: String, most: Int) in x.utf8.count >= 1 && x.utf8.count <= most && x.utf8.allSatisfy { $0 >= 48 && $0 <= 57 } }
    let line = { (x: String, n: Int) in x.utf8.count == n && x.utf8.allSatisfy { ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 122) } }
    guard p.count == 5, digits(p[0], 3), digits(p[3], 9), line(p[2], 8),
      p[4].isEmpty || line(p[4], 8) || (p[4].hasPrefix("-") && line(String(p[4].dropFirst()), 7)) else { return false }
    return p[1].utf8.count == 24 && p[1].hasSuffix("==") && p[1].utf8.prefix(22).allSatisfy(b64Letter)
  }

  // ---- marks (the board): what they are is written in cryptoCore.js ----

  private func markKey(_ id: String) throws -> Key { hkdf(try identity().priv, utf8("offline-marks-v1"), "marks for|" + id) }
  private func marks(_ k: Key, _ a: Args) -> Reply {
    ["marks": ((a.o["texts"] as? [String]) ?? []).map { t in mac(k, utf8(t)).withUnsafeBytes { b64(Data($0.prefix(8))) } }]
  }
  static func isMarkKey(_ s: String) -> Bool { s.utf8.count == 44 && s.hasSuffix("=") && s.utf8.prefix(43).allSatisfy(b64Letter) }

  // ---- a hello to someone who does not know us: see HELLO in cryptoCore.js ----

  private func helloKeys(_ z: Key, _ e: Data, _ spk: String) -> (s: Data, tag: Data) {
    hkdf(z, utf8("offline-hello-v1"), b64(e) + "|" + spk, 40).withUnsafeBytes { (Data($0.prefix(32)), Data($0.suffix(8))) }
  }
  private func makeHello(_ spk: String) throws -> Reply {
    let k = X.make()
    let h = helloKeys(try X.dh(k.priv, unb64(spk)), k.pub, spk)
    return ["hello": b64(k.pub + h.tag), "s": b64(h.s)]
  }
  private func findHellos(_ list: [Data]) throws -> Reply {
    let mine = try prekeys().spk
    var found: [Reply] = []
    for (i, h) in list.enumerated() where h.count == 40 {
      let e = Data(h.prefix(32)), tag = Data(h.suffix(8))
      for k in mine {
        guard let z = try? X.dh(k.priv, e) else { break }
        let x = helloKeys(z, e, k.pub)
        if x.tag == tag { found.append(["i": i, "s": b64(x.s)]); break }
      }
    }
    return ["found": found]
  }

  // Every short message is as long as the longest of them, and fits in one
  // packet (pairLine.js). Longer ones go up in steps. Without this the length
  // says how many digits a counter has.
  private static func filler(_ n: Int) -> String {
    let short = 3648, step = 512
    return String(repeating: "0", count: n <= short ? short - n : (step - n % step) % step)
  }

  private func sealEnvelope(_ a: Args) throws -> String {
    let ct = try a.str("ct"), to = try a.str("to"), from = try a.str("from")
    guard let cap = capsules[ct] else { throw VaultError("no post-quantum key for recipient") }
    if a.flag("once") { capsules.take(ct) }
    let me = try identity()
    let e = EC.make()
    let dh1 = try EC.dh(e.priv, to)
    let dh2 = try EC.dh(me.priv, to)
    let k0 = hkdf(dh1, utf8("offline-sealed3-k0"), "k0|\(e.pub)|\(to)")
    let h0 = try e.pub + "|" + b64(lock(k0, utf8(cap.tag), "SEALED2|" + e.pub)) + "|" + ct
    let k1 = hkdf(join(dh1, cap.ss), utf8("offline-sealed3-k1"), "k1|\(e.pub)|\(to)")
    let h1 = try h0 + "|" + b64(lock(k1, utf8(from + "\n" + me.pub), "SEALED2|" + h0))
    let k2 = hkdf(join(dh1, dh2, cap.ss), utf8("offline-sealed3-k2"), "k2|\(e.pub)|\(me.pub)|\(to)")
    // "time;delivery key;key tag;newest head of the key log;key for our marks;1 if we have theirs;where we are reached;filler"
    func given(_ k: String, _ ok: (String) -> Bool) -> String { a.maybe(k).flatMap { ok($0) ? $0 : nil } ?? "" }
    var head = try [String(a.int("ts")), given("dk", VaultCore.isDeliveryKey), given("tag", VaultCore.isTag)]
    let log = given("log", VaultCore.isLog), toId = a.maybe("toId") ?? ""
    if !log.isEmpty || !toId.isEmpty { head.append(log) }
    if !toId.isEmpty {
      let theirs: Marks? = try get("marks")
      head += [try markKey(toId).b64, theirs?.all[toId] == nil ? "" : "1", given("way", VaultCore.isWay)]
    }
    let body = try utf8(a.str("payload"))
    if !toId.isEmpty, a.flag("fill") { head.append(VaultCore.filler(head.joined(separator: ";").utf8.count + 2 + body.count)) }
    let c2 = try lock(k2, utf8(head.joined(separator: ";") + "\n") + body, "SEALED2|" + h1)
    return (["SEALED2"] + h1.components(separatedBy: "|") + [b64(c2)]).joined(separator: "\n")
  }

  private struct Half { let E: String, dh1: Key, ss: Key, h: String, c2: String, id: String, pub: String }
  private var halfOpen = Recent<Int, Half>(200) // number -> what the second step needs
  private var marksAt: [String: Int] = [:]      // id -> when the envelope was sent that their key for marks came from
  private var halfNo = 0

  /// Who does it say it is from? The app decides if it trusts that key for that id.
  private func openEnvelope(_ envelope: String) throws -> Reply {
    let p = lines(envelope)
    guard p.count == 6, p[0] == "SEALED2" else { throw VaultError("not a SEALED2 envelope") }
    let E = p[1], c0 = p[2], ct = p[3], c1 = p[4]
    let me = try identity()
    let dh1 = try EC.dh(me.priv, E)
    let tag = try text(unlock(hkdf(dh1, utf8("offline-sealed3-k0"), "k0|\(E)|\(me.pub)"), unb64(c0), "SEALED2|" + E))
    let ss = try openCapsule(tag, ct)
    let h0 = E + "|" + c0 + "|" + ct
    let head = try text(unlock(hkdf(join(dh1, ss), utf8("offline-sealed3-k1"), "k1|\(E)|\(me.pub)"), unb64(c1), "SEALED2|" + h0))
    guard let nl = head.firstIndex(of: "\n"), nl != head.startIndex else { throw VaultError("bad sealed header") }
    let o = Half(E: E, dh1: dh1, ss: ss, h: h0 + "|" + c1, c2: p[5], id: String(head[..<nl]), pub: String(head[head.index(after: nl)...]))
    halfNo += 1
    halfOpen.set(halfNo, o)
    return ["no": halfNo, "id": o.id, "pub": o.pub]
  }

  private func finishEnvelope(_ no: Int) throws -> Reply {
    guard let o = halfOpen.take(no) else { throw VaultError("nothing to finish") }
    let me = try identity()
    let dh2 = try EC.dh(me.priv, o.pub)
    let k2 = hkdf(join(o.dh1, dh2, o.ss), utf8("offline-sealed3-k2"), "k2|\(o.E)|\(o.pub)|\(me.pub)")
    let body = try unlock(k2, unb64(o.c2), "SEALED2|" + o.h)
    guard let nl = body.firstIndex(of: 10), nl != body.startIndex else { throw VaultError("bad sealed body") }
    let head = text(body[..<nl]).components(separatedBy: ";")
    guard let ts = Int(head[0]), ts > 0 else { throw VaultError("bad sealed time") }
    func field(_ i: Int, _ ok: (String) -> Bool) -> Any { head.count > i && ok(head[i]) ? head[i] : NSNull() }
    let given = head.count > 5 && VaultCore.isMarkKey(head[4])
    if given {
      let k = try Key(b64: head[4])
      var m: Marks = try get("marks") ?? Marks()
      // One from their old phone can come after the first one from their new phone.
      if m.all[o.id] == nil || ts >= marksAt[o.id] ?? 0 {
        marksAt[o.id] = ts
        if m.all[o.id].map({ $0 == k }) != true { m.all[o.id] = k; try set("marks", m) }
      }
    }
    return ["marks": given && head[5] == "1", "id": o.id, "pub": o.pub, "ts": ts, "payload": text(body[(nl + 1)...]), "envId": String(o.E.suffix(32)),
            "dk": field(1, VaultCore.isDeliveryKey), "tag": field(2, VaultCore.isTag), "log": field(3, VaultCore.isLog), "way": field(6, VaultCore.isWay)]
  }

  // ---- Double Ratchet (DR7) ----

  private static let info = "offline-double-ratchet-v1"
  private static let maxSkip = 1000, skipKeep = 30 * 86400, skipMax = 2000
  private static let varLen = 1623
  private static let straggler = 600.0

  private func session(_ id: String) throws -> Session? { try get("rt:" + id) }
  private func startRoot(_ me: Identity, _ pub: String) throws -> Key {
    hkdf(try EC.dh(me.priv, pub), utf8("offline-ratchet-init-v1"), VaultCore.info)
  }
  private func newSession(_ me: Identity, _ pub: String) throws -> Session {
    var r = Session()
    r.root = try startRoot(me, pub)
    r.root0 = r.root
    r.initiator = me.pub.utf8.lexicographicallyPrecedes(pub.utf8)
    r.peerPub = pub
    r.sendDhPub = me.pub
    r.sendDh = me.priv
    return r
  }
  private func sessionWith(_ id: String, _ pub: String, _ me: Identity) throws -> Session {
    if let r = try session(id), r.peerPub.isEmpty || r.peerPub == pub { return r }
    return try newSession(me, pub)
  }
  private func names() throws -> Names { try get("ids") ?? Names() }
  private func keep(_ id: String, _ s: Session) throws {
    var r = s
    r.seq += 1
    try set("rt:" + id, r)
    var n = try names()
    if !n.all.contains(id) { n.all.append(id); try set("ids", n) }
  }
  private func keepGroup(_ gid: String, _ g: GroupKeys?) throws {
    try set("grp:" + gid, g)
    var n: Names = try get("gids") ?? Names()
    let there = n.all.contains(gid)
    if g != nil, !there { n.all.append(gid); try set("gids", n) }
    if g == nil, there { n.all.removeAll { $0 == gid }; try set("gids", n) }
  }
  /// The session before this one: see `before` in cryptoCore.js.
  private func before(_ id: String) throws -> OldSession? {
    guard let o: OldSession = try get("ro:" + id), now - o.at <= VaultCore.skipKeep else { return nil }
    return o
  }
  private func setAside(_ id: String) throws {
    guard let r = try session(id) else { return }
    retireControlKeys(id)
    try set("ro:" + id, OldSession(at: now, s: r))
    try store.write("rt:" + id, nil)
  }
  private func sweepBefore() throws {
    for id in try names().all where try store.read("ro:" + id) != nil && before(id) == nil {
      try store.write("ro:" + id, nil)
      if try session(id) == nil { try drop(id) }
    }
  }
  private func drop(_ id: String) throws {
    retireControlKeys(id)
    try store.write("rt:" + id, nil)
    try store.write("ro:" + id, nil)
    var n = try names()
    if n.all.contains(id) { n.all.removeAll { $0 == id }; try set("ids", n) }
  }

  private func chain(_ ck: Key) -> (mk: Key, next: Key) { (mac(ck, [1]), mac(ck, [2])) }

  private struct KemStep { let ct: Bytes, ek: Bytes, ss: Key }
  /// Root step; with an ML-KEM secret it is bound to its key and ciphertext.
  private func rootStep(_ root: Key, _ dhOut: Key, _ kem: KemStep?) -> (root: Key, ck: Key) {
    let out = kem.map { hkdf(join(dhOut, $0.ss, sha256($0.ct + $0.ek)), root, VaultCore.info + "|kem", 64) } ?? hkdf(dhOut, root, VaultCore.info, 64)
    return (out.part(0, 32), out.part(32, 64))
  }
  private func kemField(_ field: String, _ tag: String, _ len: Int) throws -> Bytes {
    guard field.hasPrefix(tag + ",") else { throw VaultError("post-quantum ratchet field missing") }
    guard let b = try? unb64(String(field.dropFirst(2))), b.count == len else { throw VaultError("bad post-quantum ratchet field") }
    return Bytes(b)
  }
  private func earlyChain(_ root: Key, _ sender: String) -> Key { hkdf(root, utf8("offline-early-chain-v1"), "early|" + sender) }

  private static let noBundle = VaultError("The contact has no valid post-quantum keys yet (they need the latest version of Offline).", "NO_BUNDLE")

  private func encryptDR(_ a: Args) throws -> Reply {
    let id = try a.str("id"), pub = try a.str("pub"), plain = try a.str("text")
    let me = try identity()
    var r = try sessionWith(id, pub, me)
    var usedOpk = false
    // We began a session they never answered, and now they have other prekeys:
    // a new phone can't open it. Begin again, and keep what they wrote.
    if r.initiator, r.sendCk != nil, !r.answered, let to = r.toKem, let b = try bundle(a), to != (try kemTag(b.kemText)) {
      r.sendCk = nil
      r.root = r.root0
      r.sendCount = 0
    }
    if r.sendCk == nil, r.initiator {
      guard let b = try bundle(a) else { throw VaultCore.noBundle }
      let hs = try handshake(r.root, b, opk(a), "offline-pqxdh-v2")
      r.pqInit = hs.field
      r.toKem = try kemTag(b.kemText)
      r.pqBootstrapped = true
      let kp = EC.make()
      r.sendDhPub = kp.pub
      r.sendDh = kp.priv
      r.peerDh = pub
      let s = rootStep(hs.root, try EC.dh(kp.priv, pub), nil)
      r.root = s.root
      r.sendCk = s.ck
      noteControlKey(&r, s.root, false)
      usedOpk = true
    }
    var mode = "m"
    let dhPub: String, n: Int, pn: Int, mk: Key
    if let ck = r.sendCk {
      let c = chain(ck)
      r.sendCk = c.next
      mk = c.mk; n = r.sendCount; pn = r.prevSendCount; dhPub = r.sendDhPub
      r.sendCount += 1
    } else {
      // Responder writing before hearing anything: a one-way early chain from
      // its OWN fresh PQXDH handshake against the initiator's prekeys.
      mode = "e"
      if r.earlySendCk == nil {
        guard let b = try bundle(a) else { throw VaultCore.noBundle }
        let hs = try handshake(r.root0, b, opk(a), "offline-pqxdh-v2-early")
        usedOpk = true
        r.earlyPq = hs.field
        r.earlySendCk = earlyChain(hs.root, me.pub)
        noteControlKey(&r, hs.root, false)
      }
      let c = chain(r.earlySendCk!)
      r.earlySendCk = c.next
      mk = c.mk; n = r.earlySendN; pn = 0; dhPub = me.pub
      r.earlySendN += 1
    }
    // Early chain and the initiator's first chain carry their PQXDH handshake,
    // every later chain its ML-KEM ratchet field. Never send without it.
    guard var pq = mode == "e" ? r.earlyPq : (r.initiator && !r.answered) ? r.pqInit : r.kemField else { throw VaultError("no post-quantum field") }
    pq += String(repeating: ".", count: max(0, VaultCore.varLen - pq.utf8.count - String(n).count - String(pn).count))
    let ct = try lock(mk, Padding.add(utf8(plain)), "DR7|\(mode)|\(dhPub)|\(n)|\(pn)|\(pq)")
    try keep(id, r)
    return ["env": ["DR7", mode, dhPub, String(n), String(pn), pq, b64(ct)].joined(separator: "\n"), "usedOpk": usedOpk]
  }

  private func dhStep(_ r: inout Session, _ peerDh: String, _ field: String) throws {
    // Responder: the peer's new chain answers the ML-KEM key we offered. (Its
    // very first chain has the PQXDH handshake instead.)
    var recvKem: KemStep?
    var peerEk = Bytes()
    if r.initiator {
      peerEk = try kemField(field, "K", KEM.pubSize)
    } else if let seed = r.kemSeed {
      let ct = try kemField(field, "C", KEM.ctSize)
      let kp = try KEM.make(seed: seed)
      recvKem = KemStep(ct: ct, ek: kp.pub, ss: try KEM.decapsulate(ct, kp.priv))
    }
    r.prevSendCount = r.sendCount
    r.sendCount = 0
    r.recvCount = 0
    r.peerDh = peerDh
    var s = rootStep(r.root, try EC.dh(r.sendDh, peerDh), recvKem)
    r.recvCk = s.ck
    noteControlKey(&r, s.root, true)
    let kp = EC.make()
    r.sendDhPub = kp.pub
    r.sendDh = kp.priv
    var sendKem: KemStep?
    if r.initiator {
      let e = try KEM.encapsulate(peerEk)
      sendKem = KemStep(ct: e.ct, ek: peerEk, ss: e.ss)
      r.kemField = "C," + b64(e.ct)
    } else {
      let seed = random(64)
      r.kemSeed = seed // replaces the old one: that secret is gone
      r.kemField = "K," + b64(try KEM.make(seed: seed).pub)
    }
    s = rootStep(s.root, try EC.dh(kp.priv, peerDh), sendKem)
    r.root = s.root
    r.sendCk = s.ck
    noteControlKey(&r, s.root, false)
  }

  /// Drop skipped keys older than 30 days, and the oldest beyond 2000.
  private func pruneSkipped(_ r: inout Session) {
    let t = now
    r.skipped = r.skipped.filter { t - $0.value.ts <= VaultCore.skipKeep }
    if r.skipped.count > VaultCore.skipMax {
      for old in r.skipped.values.sorted(by: { $0.ts > $1.ts }).dropFirst(VaultCore.skipMax) { r.skipped[old.name] = nil }
    }
  }
  private func skip(_ r: inout Session, _ name: String, _ mk: Key) { r.skipped[name] = .init(name: name, mk: mk, ts: now) }
  private func skipTo(_ r: inout Session, _ until: Int) throws {
    guard r.recvCount + VaultCore.maxSkip >= until else { throw VaultError("too many skipped messages") }
    while r.recvCount < until, let ck = r.recvCk {
      let c = chain(ck)
      skip(&r, "\(r.peerDh ?? ""):\(r.recvCount)", c.mk)
      r.recvCk = c.next
      r.recvCount += 1
    }
  }

  // Only for a while: later than that, it is their clock that was set back.
  private func isStraggler(_ r: Session, _ sentAt: Double) -> Bool {
    sentAt > 0 && r.born > 0 && sentAt < r.born && abs(clock - r.bornHere) < VaultCore.straggler
  }
  private static let stale = VaultError("from before the current session", "STALE")

  /// What becomes the session before this one.
  private enum Over { case no, early, all }
  /// They started over: see sessionFor in cryptoCore.js.
  private func sessionFor(_ given: Session, _ mode: String, _ hs: String?, _ sentAt: Double, _ me: Identity, _ pub: String, _ over: inout Over) throws -> Session {
    var r = given
    // An early message after ordinary ones: they no longer have the session.
    let lostIt = r.answered && r.lastMain > 0 && sentAt > r.lastMain
    let begun = mode == "e" ? (r.earlyRecvCk != nil || lostIt) : r.pqBootstrapped
    guard let hs, begun, hs != (mode == "e" ? r.hsEarly : r.hsMain) else { return r }
    if isStraggler(r, sentAt) { throw VaultCore.stale }
    if mode == "e", !r.answered {
      // Our own new session may still be on its way to them: keep that part.
      r.earlyRecvCk = nil
      r.earlyRecvN = 0
      r.skipped = r.skipped.filter { !$0.key.hasPrefix("E:") }
      over = .early
      return r
    }
    var fresh = try newSession(me, pub)
    fresh.seq = r.seq
    over = .all
    return fresh
  }

  private func decryptDR(_ a: Args) throws -> Reply {
    let id = try a.str("id"), old = try before(id)
    let p = lines(try a.str("env"))
    let hs = p.count == 7 && p[5].hasPrefix("P2,") ? b64(sha256(utf8(VaultCore.unfilled(p[5])))) : nil
    if let old, let hs, hs == old.s.hsMain || hs == old.s.hsEarly { return try openDR(a, old) }
    do { return try openDR(a) } catch {
      if let old, hs == nil, let r = try? openDR(a, old) { return r }
      // Written before they started over: no reason to reset the new session.
      if let r = try session(a.str("id")), isStraggler(r, a.double("sentAt")) { throw VaultCore.stale }
      throw error
    }
  }

  // Works on a copy of the session. Only a message that decrypts and
  // authenticates changes the stored one.
  private static func unfilled(_ s: String) -> String { String(decoding: s.utf8.reversed().drop { $0 == 46 }.reversed(), as: UTF8.self) }
  private func openDR(_ a: Args, _ old: OldSession? = nil) throws -> Reply {
    let id = try a.str("id"), pub = try a.str("pub"), sentAt = a.double("sentAt")
    let p = lines(try a.str("env"))
    guard p.count == 7, p[0] == "DR7" else { throw VaultError("not a DR7 envelope") }
    let mode = p[1], peerDh = p[2], padded = p[5]
    let pq = VaultCore.unfilled(padded)
    guard let n = Int(p[3]), let pn = Int(p[4]), n >= 0, pn >= 0, n < 1 << 40, pn < 1 << 40 else { throw VaultError("bad counters") }
    let ct = try unb64(p[6])
    let ad = "DR7|\(mode)|\(peerDh)|\(n)|\(pn)|\(padded)"
    let me = try identity()
    let hs = pq.hasPrefix("P2,") ? b64(sha256(utf8(pq))) : nil
    if let old, old.s.peerPub != pub { throw VaultError("from another key") }
    var over = Over.no
    var w = try old?.s ?? sessionFor(sessionWith(id, pub, me), mode, hs, sentAt, me, pub, &over)
    var usedOpk: String?
    func open(_ mk: Key) throws -> String { try text(Padding.remove(unlock(mk, ct, ad))) }
    func done(_ out: String) throws -> Reply {
      pruneSkipped(&w)
      if let old { try set("ro:" + id, OldSession(at: old.at, s: w)); return ["text": out] }
      if over != .no {
        var was = over == .early ? try session(id) : nil
        try setAside(id)
        // The main part goes on in the new one: only their early chain is old.
        if was != nil {
          was!.root = was!.root0
          was!.sendCk = nil
          was!.recvCk = nil
          was!.sendDh = Packer.none
          was!.ctl = []
          try set("ro:" + id, OldSession(at: now, s: was!))
        }
      }
      try keep(id, w)
      if let used = usedOpk {
        var s = try prekeys()
        s.opk.removeAll { String($0.id) == used }
        try set("prekeys", s)
      }
      return ["text": out]
    }

    if mode == "e" {
      // Early message from a responder: separate chain, main ratchet untouched.
      guard w.initiator else { throw VaultError("early message from initiator") }
      if let old = w.skipped["E:\(n)"] {
        let out = try open(old.mk)
        w.skipped["E:\(n)"] = nil
        return try done(out)
      }
      guard n >= w.earlyRecvN else { throw VaultError("early key already used") }
      guard n - w.earlyRecvN <= VaultCore.maxSkip else { throw VaultError("too many skipped messages") }
      var ck: Key
      if let have = w.earlyRecvCk { ck = have } else {
        let hx = try answerHandshake(w.root0, pq, "offline-pqxdh-v2-early")
        usedOpk = hx.opk
        ck = earlyChain(hx.root, pub)
        noteControlKey(&w, hx.root, true)
        w.hsEarly = hs
        w.born = sentAt
        w.bornHere = clock
      }
      for i in w.earlyRecvN..<n {
        let c = chain(ck)
        ck = c.next
        skip(&w, "E:\(i)", c.mk)
      }
      let c = chain(ck)
      let out = try open(c.mk)
      w.earlyRecvN = n + 1
      w.earlyRecvCk = c.next
      return try done(out)
    }
    guard mode == "m" else { throw VaultError("unknown mode") }

    // Responder: finish the PQXDH handshake before the first ratchet step.
    if !w.initiator, w.peerDh == nil, !w.pqBootstrapped {
      let hx = try answerHandshake(w.root, pq, "offline-pqxdh-v2")
      w.root = hx.root
      w.pqBootstrapped = true
      w.hsMain = hs
      w.born = sentAt
      w.bornHere = clock
      usedOpk = hx.opk
    }
    if let old = w.skipped["\(peerDh):\(n)"], let out = try? open(old.mk) {
      w.skipped["\(peerDh):\(n)"] = nil
      return try done(out)
    }
    if w.peerDh != peerDh {
      if w.peerDh != nil { try skipTo(&w, pn) }
      try dhStep(&w, peerDh, pq)
      if w.initiator { w.answered = true; w.pqInit = nil }
    }
    try skipTo(&w, n)
    guard let ck = w.recvCk else { throw VaultError("nothing to open it with") }
    let c = chain(ck)
    let out = try open(c.mk)
    w.recvCk = c.next
    w.recvCount += 1
    w.lastMain = max(w.lastMain, sentAt)
    return try done(out)
  }

  /// A session out of a build that kept it in the app's own storage.
  private func putSession(_ id: String, _ o: Args) throws {
    guard (try? o.int("version")) == 7, let root = try o.maybeKey("rootKeyB64") else { return }
    var r = Session()
    r.initiator = o.flag("initiator")
    r.peerPub = o.maybe("peerPubB64") ?? ""
    r.root = root
    r.root0 = try o.maybeKey("root0B64") ?? root
    r.sendCk = try o.maybeKey("sendChainKeyB64")
    r.recvCk = try o.maybeKey("recvChainKeyB64")
    r.sendDhPub = o.maybe("sendDhPubB64") ?? ""
    r.sendDh = try EC.scalar(o.key("sendDhPrivB64"))
    r.peerDh = o.maybe("peerDhPubB64")
    r.sendCount = (try? o.int("sendCount")) ?? 0
    r.recvCount = (try? o.int("recvCount")) ?? 0
    r.prevSendCount = (try? o.int("prevSendCount")) ?? 0
    for (name, v) in (o.o["skippedKeysB64"] as? [String: Any]) ?? [:] {
      let p = (v as? String ?? "").components(separatedBy: "|")
      if let mk = try? Key(b64: p[0]) { r.skipped[name] = .init(name: name, mk: mk, ts: p.count > 1 ? Int(p[1]) ?? now : now) }
    }
    r.earlySendCk = try o.maybeKey("earlySendCkB64")
    r.earlySendN = (try? o.int("earlySendN")) ?? 0
    r.earlyRecvCk = try o.maybeKey("earlyRecvCkB64")
    r.earlyRecvN = (try? o.int("earlyRecvN")) ?? 0
    r.pqInit = o.maybe("pqInit")
    r.toKem = o.maybe("toKem")
    r.earlyPq = o.maybe("earlyPq")
    r.kemSeed = try o.maybeKey("kemSeedB64")
    r.kemField = o.maybe("kemField")
    r.answered = o.flag("answered")
    r.pqBootstrapped = o.flag("pqBootstrapped")
    r.hsMain = o.maybe("hsMain")
    r.hsEarly = o.maybe("hsEarly")
    r.born = o.double("born")
    r.bornHere = o.double("bornHere")
    r.lastMain = o.double("lastMain")
    r.ctl = try o.list("ctl").map { try ControlKey(id: $0.str("id"), k: $0.key("k"), heard: $0.flag("heard")) }
    r.seq = (try? o.int("seq")) ?? 0
    try keep(id, r)
  }

  // ---- control packets (CT1) ----

  private static let ctlKeys = 6, ctlField = 1710
  private static let ctlReply = 120.0, ctlOnce = 3600.0

  private func controlKey(_ root: Key, _ info: String) -> ControlKey {
    let k = hkdf(root, utf8("offline-ctl-v1"), info)
    return ControlKey(id: String(b64(sha256(join(utf8("offline-ctl-id|"), k))).prefix(16)), k: k)
  }
  /// A turn of the ratchet: `heard` = the peer made this root, so it surely has it.
  private func noteControlKey(_ r: inout Session, _ root: Key, _ heard: Bool) {
    var c = controlKey(root, "ratchet")
    c.heard = heard
    r.ctl = Array(([c] + r.ctl).prefix(VaultCore.ctlKeys))
  }

  /// A one-shot key, in memory only.
  private final class Once {
    let id: String, k: Key, pub: String, made: Double, field: String?, kem: String?
    var last: Double, dead = false
    init(_ c: ControlKey, pub: String, at: Double, field: String? = nil, kem: String? = nil) {
      id = c.id; k = c.k; self.pub = pub; made = at; last = at; self.field = field; self.kem = kem
    }
  }
  private var ctlOut = Recent<String, [Once]>(300) // peer -> keys we made, newest first
  private var ctlIn = Recent<String, [Once]>(300) // peer -> keys they made, most recently used first

  private func kept(_ list: [Once]?, _ key: Once) -> [Once] { Array(([key] + (list ?? []).filter { $0.id != key.id }).prefix(4)) }
  private func onceKeys(_ peer: String) -> [Once] { (ctlOut[peer] ?? []) + (ctlIn[peer] ?? []) }
  private func retireControlKeys(_ peer: String) { onceKeys(peer).forEach { $0.dead = true } }
  private func ratchetKeys(_ id: String, _ pub: String) throws -> [ControlKey] {
    guard let r = try session(id), r.peerPub == pub else { return [] }
    return r.ctl
  }

  /// The key for the next packet, or nil: then their bundle is needed.
  private func controlKeyTo(_ a: Args) throws -> (id: String, k: Key, field: String?)? {
    let id = try a.str("id"), pub = try a.str("pub")
    let call = a.flag("call"), live = a.flag("live"), t = clock
    func fromRatchet() throws -> (id: String, k: Key, field: String?)? {
      let l = try ratchetKeys(id, pub)
      return (l.first { $0.heard } ?? l.first).map { ($0.id, $0.k, nil) }
    }
    if !call, let r = try fromRatchet() { return r }
    if let b = try bundle(a) {
      if let have = ctlOut[id]?.first(where: { !$0.dead && $0.pub == pub && $0.kem == b.kemText && t - $0.made < VaultCore.ctlOnce }) {
        have.last = t
        return (have.id, have.k, have.field)
      }
      let me = try identity()
      let hs = try handshake(startRoot(me, pub), b, nil, "offline-ctl-pqxdh-v1")
      let key = Once(controlKey(hs.root, "once|\(me.pub)|\(pub)"), pub: pub, at: t, field: hs.field, kem: b.kemText)
      ctlOut.set(id, kept(ctlOut[id], key))
      return (key.id, key.k, key.field)
    }
    if a.flag("noBundle") {
      guard let r = try fromRatchet() else { throw VaultError("no post-quantum key for this person yet", "NO_BUNDLE") }
      return r
    }
    if a.flag("ring") {
      // A new call: whatever was used before may be gone (their app was closed,
      // or they have a new phone). Also for the packets right behind this one.
      onceKeys(id).forEach { $0.last = 0 }
      return nil
    }
    let theirs = ctlIn[id]?.first { !$0.dead && $0.pub == pub && (live || t - $0.last < VaultCore.ctlReply) }
    let ours = call ? ctlOut[id]?.first { !$0.dead && $0.pub == pub && (live || t - $0.last < VaultCore.ctlOnce) } : nil
    if let x = theirs, ours == nil || x.last >= ours!.last { return (x.id, x.k, x.field) }
    return ours.map { ($0.id, $0.k, $0.field) }
  }

  private func encryptCT(_ a: Args) throws -> Reply {
    guard let key = try controlKeyTo(a) else { return ["need": "bundle"] }
    let me = try identity()
    let call = a.flag("call")
    // Theirs is answered with its id alone: the handshake was theirs.
    var field = key.field ?? "-"
    let salt = random(16).bytes
    if !call { field += String(repeating: ".", count: max(0, VaultCore.ctlField - field.utf8.count)) }
    let head = ["CT1", key.id, b64(salt), field].joined(separator: "\n")
    let plain = utf8(try a.str("text"))
    // Everything but call set-up is filled up to exactly the size of a short
    // message. Call packets are marked as calls anyway, and must be quick.
    let body = call ? Padding.count(plain.count) + plain : Padding.add(plain)
    return ["env": try head + "\n" + b64(lock(hkdf(key.k, salt, "packet|" + me.pub), body, head))]
  }

  /// Open a control packet from someone the envelope has already proven.
  private func decryptCT(_ a: Args) throws -> Reply {
    let id = try a.str("id"), pub = try a.str("pub")
    let p = lines(try a.str("env"))
    guard p.count == 5, p[0] == "CT1" else { throw VaultError("not a control packet") }
    let me = try identity()
    let mine = { (x: Once) in x.id == p[1] && x.pub == pub }
    var k = try ratchetKeys(id, pub).first { $0.id == p[1] }?.k ?? ctlOut[id]?.first(where: mine)?.k
    var theirs: Once?
    if k == nil {
      theirs = ctlIn[id]?.first(where: mine)
      if theirs == nil {
        let field = String(decoding: p[3].utf8.reversed().drop { $0 == 46 }.reversed(), as: UTF8.self)
        if field == "-" { throw VaultError("unknown control key") }
        let hs = try answerHandshake(startRoot(me, pub), field, "offline-ctl-pqxdh-v1")
        theirs = Once(controlKey(hs.root, "once|\(pub)|\(me.pub)"), pub: pub, at: clock)
        guard theirs!.id == p[1] else { throw VaultError("bad control handshake") }
      }
      k = theirs!.k
    }
    let mk = hkdf(k!, try unb64(p[2]), "packet|" + pub)
    let out = try Padding.remove(unlock(mk, unb64(p[4]), p[0..<4].joined(separator: "\n")))
    // Only a packet that opened may bring in a key or keep one in use.
    if let theirs { theirs.last = clock; ctlIn.set(id, kept(ctlIn[id], theirs)) }
    return ["text": text(out)]
  }

  // ---- everything ----

  private func forgetMemory() {
    ctlOut.clear(); ctlIn.clear(); opened.clear(); capsules.clear(); tags.clear(); halfOpen.clear(); marksAt = [:]
    pending = nil
  }

  func call(_ op: String, _ a: Args) throws -> Reply {
    switch op {
    case "id.make":
      let k = EC.make()
      pending = Identity(pub: k.pub, priv: k.priv)
      return ["pub": k.pub]
    case "id.read":
      let c = try readSignInCode(a.str("code"), a.maybe("password"))
      pending = c.key
      return ["pub": c.key.pub, "id": c.id]
    case "id.take": // the one just made or read becomes ours. fresh: everything of the old one goes
      let pub = try a.str("pub")
      guard let k = pending, k.pub == pub else { throw VaultError("no such identity") }
      if a.flag("fresh") { _ = try call("wipe", Args([:])) }
      try set("id", k)
      pending = nil
      return ["pub": pub]
    case "id.put": // from a build that kept it in the app's own storage
      let priv = try EC.scalar(a.key("priv")), pub = try EC.spki(EC.raw(a.data("pub")))
      guard try EC.pub(of: priv) == pub else { throw VaultError("keys do not match") }
      try set("id", Identity(pub: pub, priv: priv))
      return ["pub": try a.str("pub")]
    case "id.get":
      let k: Identity? = try get("id")
      return ["pub": k?.pub ?? NSNull()]
    case "id.sign": return ["sig": try EC.sign(identity().priv, a.str("msg"))]
    case "id.code": return try signInCode(a.maybe("id"))

    case "pk.ensure":
      try sweepBefore()
      return ["changed": try ensurePrekeys()]
    case "pk.bundle":
      let s = try prekeys()
      guard let sp = newest(s.spk), let km = newest(s.kem) else { return ["bundle": NSNull()] }
      return ["bundle": ["spk_id": sp.id, "spk": sp.pub, "kem_id": km.id, "kem": km.pub] as Reply]
    case "pk.once": return ["keys": try oneTimePrekeys(a.int("n"))]
    case "pk.dropOnce":
      var s = try prekeys()
      s.opk = []
      try set("prekeys", s)
      return [:]
    case "pk.clear": try store.write("prekeys", nil); return [:]
    case "pk.put": // from a build that kept them in the app's own storage
      guard let o = a.sub("prekeys") else { throw VaultError("missing: prekeys") }
      let one = { (x: Args) throws -> Prekeys.One in try .init(id: x.int("id"), pub: x.str("pub"), priv: x.key("priv"), ts: x.int("ts")) }
      var s = Prekeys()
      s.spk = try o.list("spk").map(one)
      s.kem = try o.list("kem").map(one)
      for (id, k) in (o.o["opk"] as? [String: String]) ?? [:] { if let n = Int(id) { s.opk.append(.init(id: n, pub: "", priv: try Key(b64: k), ts: 0)) } }
      s.next = try o.int("next")
      try set("prekeys", s)
      return [:]

    case "env.capsule": return try makeCapsule(a.str("kem"))
    case "env.seal": return ["env": try sealEnvelope(a)]
    case "env.open": return try openEnvelope(a.str("env"))
    case "env.finish": return try finishEnvelope(a.int("no"))

    case "dr.encrypt": return try encryptDR(a)
    case "dr.decrypt": return try decryptDR(a)
    case "dr.info":
      guard let r = try session(a.str("id")) else { return ["session": NSNull()] }
      // open: something can be sent without their prekeys.
      let open: Bool = r.initiator ? r.sendCk != nil : (r.earlySendCk != nil || r.peerDh != nil)
      var s: Reply = ["pub": r.peerPub, "initiator": r.initiator, "pq": r.pqBootstrapped, "open": open]
      // The tag of the prekey our unanswered beginning was made for.
      if r.initiator, open, !r.answered, let to = r.toKem { s["to"] = to }
      return ["session": s]
    case "dr.ids": return ["ids": try names().all]
    case "dr.drop":
      if a.flag("keep") { try setAside(a.str("id")) } else { try drop(a.str("id")) }
      return [:]
    case "mark.make": return try marks(markKey(a.str("id")), a)
    case "mark.know":
      let m: Marks? = try get("marks")
      guard let k = m?.all[try a.str("id")] else { return ["marks": [String]()] }
      return marks(k, a)
    case "mark.drop":
      var m: Marks = try get("marks") ?? Marks()
      if m.all.removeValue(forKey: try a.str("id")) != nil { try set("marks", m) }
      return [:]
    case "hello.make": return try makeHello(a.str("spk"))
    case "hello.find": return try findHellos(a.datas("list"))
    case "grp.ids":
      let n: Names? = try get("gids")
      return ["ids": n?.all ?? []]
    case "grp.own", "grp.make", "grp.turn", "grp.wrap", "grp.take", "grp.next", "grp.missed", "grp.here", "grp.seal", "grp.open", "grp.skip", "grp.drop":
      return try groups.call(op, a)
    case "dr.put":
      if let s = a.sub("session") { try putSession(a.str("id"), s) }
      return [:]

    case "ct.encrypt": return try encryptCT(a)
    case "ct.decrypt": return try decryptCT(a)

    // A photo or voice message inside a message, or a file on this phone: each
    // has its own key.
    case "box.key": return ["key": random(32).b64]
    case "box.seal":
      let plain = try a.maybe("text").map { Data($0.utf8) } ?? a.data("data")
      return ["data": b64(try lock(a.key("key"), a.flag("pad") ? Data(Padding.add(plain)) : plain, a.str("aad")))]
    case "box.open":
      let plain = try unlock(a.key("key"), a.data("data"), a.str("aad"))
      let out = a.flag("pad") ? try Padding.remove(plain) : plain
      return a.flag("asText") ? ["text": text(out)] : ["data": b64(out)]

    case "forget": forgetMemory(); return [:]
    case "wipe":
      for id in (try? names().all) ?? [] { try? store.write("rt:" + id, nil); try? store.write("ro:" + id, nil) }
      let gids: Names? = try? get("gids")
      for id in gids?.all ?? [] { try? store.write("grp:" + id, nil) }
      for n in ["ids", "gids", "id", "prekeys", "marks"] { try? store.write(n, nil) }
      forgetMemory()
      store.destroy()
      return [:]

    // no secrets, only faster here
    case "ed.verify":
      guard let pub = try? a.data("pub"), let sig = try? a.data("sig"),
            let k = try? Curve25519.Signing.PublicKey(rawRepresentation: pub) else { return ["ok": false] }
      return ["ok": k.isValidSignature(sig, for: utf8(try a.str("msg")))]
    case "p256.verify": return ["ok": EC.verify(try a.str("pub"), try a.str("msg"), try a.str("sig"))]
    default: return try wire.call(op, a)
    }
  }
}
