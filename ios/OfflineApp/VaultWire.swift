//  VaultWire.swift: what goes to the relay by way of the middle server
//
//    cell    a request nobody can tie to a person, and its answer: two sizes each way
//    tunnel  the signed-in connection, in frames of one size
//    big     a photo or a piece of a video
//
//  All are locked to the relay's weekly key with X25519 and ML-KEM-768
//  together. The middle server can't open them. The server's side is
//  server/wire, the same thing in JavaScript is src/services/cryptoWire.js.
import Foundation
#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif

/// The relay's public keys of this week.
struct RelayKeys {
  let id: UInt32, x25519: Data, mlkem: Bytes
  init(_ a: Args) throws {
    let n = try a.int("id")
    guard n >= 0, n <= Int(UInt32.max) else { throw VaultError("bad relay key") }
    id = UInt32(n)
    x25519 = try a.data("x25519")
    mlkem = try Bytes(a.data("mlkem768"))
  }
}

final class VaultWire {
  static let cell = 8192, small = 1368, frame = 8192
  private static let head: Int = 1 + 4 + 32 + KEM.ctSize // version, key id, X25519, ML-KEM
  private static let cellRoom = cell - head - 16, smallRoom = small - head - 16
  private static let cellHead = 25 // kind, part, parts, time, message, length
  private static let cellData = cellRoom - cellHead
  private static let bigHead = 2048
  private static let frameRoom = frame - 16
  private static let frameData = frameRoom - 3
  private static let welcomeHead = 32 + KEM.ctSize
  /// What so many bytes are filled up to: 1 KB, or 1 KB and eight steps from each
  /// power of two to the next (wire/big.go).
  private static func bigSize(_ n: Int) -> Int {
    if n <= 1024 { return 1024 }
    let m = max(n - 1024, 1024), step = 1 << (Int.bitWidth - (m - 1).leadingZeroBitCount - 4)
    return 1024 + (m + step - 1) / step * step
  }

  // ---- pieces ----

  private static func u16(_ n: Int) -> Bytes { withUnsafeBytes(of: UInt16(n).bigEndian) { Bytes($0) } }
  private static func u32(_ n: Int) -> Bytes { withUnsafeBytes(of: UInt32(n).bigEndian) { Bytes($0) } }
  private static func r16(_ b: Data, _ o: Int) -> Int { b.withUnsafeBytes { Int(UInt16(bigEndian: $0.loadUnaligned(fromByteOffset: o, as: UInt16.self))) } }
  private static func r32(_ b: Data, _ o: Int) -> Int { b.withUnsafeBytes { Int(UInt32(bigEndian: $0.loadUnaligned(fromByteOffset: o, as: UInt32.self))) } }

  /// Every key here locks one single thing, so the nonce is 0. (Tunnel: a counter.)
  private static func close(_ key: Key, _ plain: Data, _ n: UInt64 = 0) throws -> Data {
    let s = try AES.GCM.seal(plain, using: key, nonce: nonce(n))
    return s.ciphertext + s.tag
  }
  private static func open(_ key: Key, _ sealed: Data, _ n: UInt64 = 0) throws -> Data {
    guard sealed.count >= 16 else { throw VaultError("too short") }
    return try AES.GCM.open(AES.GCM.SealedBox(nonce: nonce(n), ciphertext: sealed.dropLast(16), tag: sealed.suffix(16)), using: key)
  }
  private static func nonce(_ n: UInt64) throws -> AES.GCM.Nonce {
    var b = Bytes(repeating: 0, count: 4)
    withUnsafeBytes(of: n.bigEndian) { b.append(contentsOf: $0) }
    return try AES.GCM.Nonce(data: b)
  }
  private static func filled(_ n: Int, _ parts: any DataProtocol...) -> Data {
    var d = Data(capacity: n)
    for p in parts { d.append(contentsOf: p) }
    if d.count < n { d.append(Data(count: n - d.count)) }
    return d
  }

  private static func hello(_ keys: RelayKeys) throws -> (sk: Key, h: Data, s1: Key, s2: Key) {
    let sk = X.make()
    let e = try KEM.encapsulate(keys.mlkem)
    let h = filled(head, [1], u32(Int(keys.id)), sk.pub, e.ct)
    return (sk.priv, h, try X.dh(sk.priv, keys.x25519), e.ss)
  }

  /// A sealed box to the relay, and what the keys of its answer are made of.
  private struct Box {
    let out: Data, ikm: Key, salt: Bytes
    init(_ keys: RelayKeys, _ plain: Data, _ what: String) throws {
      let t = try VaultWire.hello(keys)
      ikm = join(t.s1, t.s2)
      salt = sha256(t.h)
      out = try t.h + VaultWire.close(hkdf(ikm, salt, "offline-\(what)-v1"), plain)
    }
    func key(_ what: String) -> Key { hkdf(ikm, salt, "offline-\(what)-v1") }
  }

  // ---- stamps ----

  private typealias Point = P256.KeyAgreement.PublicKey
  private static func point(_ x: Data) throws -> Point { try Point(compressedRepresentation: [2] + x) }
  /// The point that belongs to a number.
  private static func stampPoint(_ t: Data) throws -> Point {
    for n in 0..<256 {
      let x = sha256(utf8("offline-stamp-point-v1|" + String(format: "%08x", n) + "|") + t)
      if let p = try? point(Data(x)) { return p }
    }
    throw VaultError("no point")
  }
  /// The x coordinate of a secret times a point.
  private static func times(_ secret: Data, _ p: Point) throws -> Data {
    try P256.KeyAgreement.PrivateKey(rawRepresentation: secret).sharedSecretFromKeyAgreement(with: p).withUnsafeBytes { Data($0) }
  }

  // ---- what is under way ----

  private final class Tunnel {
    var up: Key, down: Key, sent: UInt64 = 0, got: UInt64 = 0
    var out = [Data(), Data()], into = [Data(), Data()]
    init(up: Key, down: Key) { self.up = up; self.down = down }
  }
  private enum Live {
    case cell(id: Bytes, keys: [Key])
    case hello(sk: Key, kem: Key, s1: Key, s2: Key, hello: Data)
    case tunnel(Tunnel)
    case big(Big)
  }
  private var live = Recent<Int, Live>(1500)
  private var last = 0
  private func hold(_ l: Live) -> Int { last += 1; live.set(last, l); return last }
  private static let gone = VaultError("nothing under way with that number")
  private func tunnel(_ a: Args) throws -> Tunnel {
    guard case .tunnel(let t)? = live[try a.int("no")] else { throw VaultWire.gone }
    return t
  }
  private func cells(_ a: Args) throws -> (id: Bytes, keys: [Key]) {
    guard case .cell(let id, let keys)? = live[try a.int("no")] else { throw VaultWire.gone }
    return (id, keys)
  }
  private func keys(_ a: Args) throws -> RelayKeys {
    guard let k = a.sub("keys") else { throw VaultError("missing: keys") }
    return try RelayKeys(k)
  }

  private func cell(_ keys: RelayKeys, _ kind: UInt8, _ part: Int, _ parts: Int, _ time: Int, _ id: Bytes, _ data: Data) throws -> (cell: String, key: Key) {
    let room = parts < 2 && data.count <= VaultWire.smallRoom - VaultWire.cellHead ? VaultWire.smallRoom : VaultWire.cellRoom
    let plain = VaultWire.filled(room, [kind, UInt8(part), UInt8(parts)], VaultWire.u32(time), id, VaultWire.u16(data.count), data)
    let box = try Box(keys, plain, "cell")
    return (b64(box.out), box.key("reply"))
  }

  // ---- a photo or a piece of a video (also straight from MediaStore.swift) ----

  struct Big {
    let head: Data
    private let body: Key, reply: Key

    init(_ keys: RelayKeys, request: String, time: Int) throws {
      let r = utf8(request)
      guard r.count <= VaultWire.bigHead - VaultWire.head - 16 - 6 else { throw VaultError("too long") }
      let box = try Box(keys, VaultWire.filled(VaultWire.bigHead - VaultWire.head - 16, VaultWire.u32(time), VaultWire.u16(r.count), r), "big")
      head = box.out
      body = box.key("body")
      reply = box.key("reply")
    }
    func seal(_ data: Data) throws -> Data {
      return try VaultWire.close(body, VaultWire.filled(VaultWire.bigSize(4 + data.count), VaultWire.u32(data.count), data))
    }
    func open(_ answer: Data) throws -> (status: Int, data: Data) {
      let p = try VaultWire.open(reply, answer)
      guard p.count >= 6 else { throw VaultError("bad answer") }
      let n = VaultWire.r32(p, 0)
      guard n >= 2, n <= p.count - 4 else { throw VaultError("bad answer") }
      return (VaultWire.r16(p, 4), Data(p.dropFirst(6).prefix(n - 2)))
    }
  }

  // ---- what the app can ask for ----

  func call(_ op: String, _ a: Args) throws -> Reply {
    switch op {
    case "cell.request": // "METHOD /path\nbody", cut in as many cells as it takes. data: more of the body, as bytes
      let k = try keys(a), all = Data(utf8(try a.str("request"))) + (try a.maybe("data").map(unb64) ?? Data()), time = try a.int("time"), id = random(16).bytes
      let parts = max(1, (all.count + VaultWire.cellData - 1) / VaultWire.cellData)
      guard parts <= 255 else { throw VaultError("too long") }
      let made = try (0..<parts).map { i in
        try cell(k, 1, i, parts, time, id, all.dropFirst(i * VaultWire.cellData).prefix(VaultWire.cellData))
      }
      return ["no": hold(.cell(id: id, keys: made.map { $0.key })), "cells": made.map { $0.cell }]
    case "cell.more": // the next piece of a long answer
      let o = try cells(a), piece = try a.int("piece")
      guard piece >= 0, piece <= 255 else { throw VaultWire.gone }
      let m = try cell(keys(a), 2, piece, 0, a.int("time"), o.id, Data())
      return ["no": hold(.cell(id: o.id, keys: [m.key])), "cells": [m.cell]]
    case "cell.answer":
      let o = try cells(a), i = try a.int("i")
      guard o.keys.indices.contains(i) else { throw VaultWire.gone }
      let p = try VaultWire.open(o.keys[i], a.data("reply"))
      guard p.count >= 5 else { throw VaultError("bad answer") }
      let status = VaultWire.r16(p, 0), inside = p.dropFirst(5).prefix(VaultWire.r16(p, 3))
      // raw: what came with a 200 is not text
      return ["status": status, "pieces": Int(p[p.startIndex + 2]), a.flag("raw") && status == 200 ? "data" : "text": a.flag("raw") && status == 200 ? b64(Bytes(inside)) : text(inside)]
    case "cell.done", "tun.close":
      live.take(try a.int("no"))
      return [:]

    // Stamps (server/stamps.go). Points of P-256, of which only x counts.
    case "stamp.points": // for each number its point times a secret of ours
      let t = try a.datas("t"), r = try a.datas("r")
      guard t.count == r.count else { throw VaultError("bad request") }
      return ["x": try zip(t, r).map { b64(try VaultWire.times($1, VaultWire.stampPoint($0))) }]
    case "stamp.times": // each point times a secret
      let x = try a.datas("x"), r = try a.datas("r")
      guard x.count == r.count else { throw VaultError("bad request") }
      return ["x": try zip(x, r).map { b64(try VaultWire.times($1, VaultWire.point($0))) }]

    case "tun.hello":
      let t = try VaultWire.hello(keys(a))
      let kem = try KEM.make()
      let hello = VaultWire.filled(VaultWire.frame, t.h, kem.pub, random(VaultWire.frame - VaultWire.head - KEM.pubSize).bytes)
      return ["no": hold(.hello(sk: t.sk, kem: kem.priv, s1: t.s1, s2: t.s2, hello: hello)), "frame": b64(hello)]
    case "tun.welcome":
      let no = try a.int("no"), w = Bytes(try a.data("frame"))
      guard case .hello(let sk, let kem, let s1, let s2, let hello)? = live[no] else { throw VaultWire.gone }
      guard w.count == VaultWire.frame else { throw VaultError("bad welcome") }
      let head = w[0..<VaultWire.welcomeHead]
      let ikm = join(s1, s2, try X.dh(sk, Data(w[0..<32])), try KEM.decapsulate(Bytes(w[32..<VaultWire.welcomeHead]), kem))
      let salt = sha256(hello + head)
      let inside = try VaultWire.open(hkdf(ikm, salt, "offline-tunnel-welcome-v1"), Data(w[VaultWire.welcomeHead...]))
      live.set(no, .tunnel(Tunnel(up: hkdf(ikm, salt, "offline-tunnel-up-v1"), down: hkdf(ikm, salt, "offline-tunnel-down-v1"))))
      return ["text": text(inside.prefix { $0 != 10 })]
    case "tun.write": // puts a message in a lane (1: before everything else)
      let t = try tunnel(a), m = Data(utf8(try a.str("text")))
      t.out[try a.int("lane") == 1 ? 1 : 0].append(VaultWire.u32(m.count) + m)
      return [:]
    case "tun.frame": // the next frame of a lane, also when nothing waits
      let t = try tunnel(a), lane = try a.int("lane") == 1 ? 1 : 0
      let data = Data(t.out[lane].prefix(VaultWire.frameData))
      t.out[lane] = Data(t.out[lane].dropFirst(VaultWire.frameData))
      let plain = VaultWire.filled(VaultWire.frameRoom, [UInt8(lane)], VaultWire.u16(data.count), data)
      let out = try VaultWire.close(t.up, plain, t.sent)
      t.sent += 1
      return ["frame": b64(out), "left": t.out[lane].count]
    case "tun.read":
      let t = try tunnel(a)
      let p = try VaultWire.open(t.down, a.data("frame"), t.got)
      t.got += 1
      guard p.count >= 3 else { throw VaultError("bad frame") }
      let lane = Int(p[p.startIndex]), n = VaultWire.r16(p, 1)
      guard lane <= 1, n <= VaultWire.frameData, n <= p.count - 3 else { throw VaultError("bad frame") }
      t.into[lane].append(p.dropFirst(3).prefix(n))
      var texts: [String] = []
      var b = t.into[lane][...]
      while b.count >= 4 {
        let len = VaultWire.r32(b, 0)
        guard b.count >= 4 + len else { break }
        texts.append(text(b.dropFirst(4).prefix(len)))
        b = b.dropFirst(4 + len)
      }
      guard b.count <= 16 << 20 else { throw VaultError("too long") }
      if !texts.isEmpty { t.into[lane] = Data(b) }
      return ["texts": texts]

    case "big.head":
      let b = try Big(keys(a), request: a.str("request"), time: a.int("time"))
      return ["no": hold(.big(b)), "head": b64(b.head)]
    case "big.body":
      guard case .big(let b)? = live[try a.int("no")] else { throw VaultWire.gone }
      return ["data": b64(try b.seal(a.data("data")))]
    case "big.answer":
      let no = try a.int("no")
      guard case .big(let b)? = live[no] else { throw VaultWire.gone }
      let r = try b.open(a.data("data"))
      live.take(no)
      return ["status": r.status, "data": b64(r.data)]
    default: throw VaultError("unknown request: " + op)
    }
  }
}
