//  VaultGroups.swift: what one member writes to all the others at once
//
//  How it works and why is told in src/services/cryptoGroup.js, which does
//  exactly the same in JavaScript.
import Foundation
#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif

/// The chains of one group: ours, and those the others gave us.
struct GroupKeys: Packed {
  struct Chain { var id = "", c = "", ck = Packer.none, hk = Packer.none, n = 0, at = 0 }
  struct Skipped { var id = "", c = "", n = 0, mk = Packer.none, at = 0 }
  var own: [Chain] = [], theirs: [Chain] = [], skipped: [Skipped] = []
  mutating func pack(_ p: Packer) throws {
    func one(_ x: inout Chain) throws {
      try p.text(&x.id); try p.text(&x.c); try p.key(&x.ck); try p.key(&x.hk); try p.int(&x.n); try p.int(&x.at)
    }
    try p.list(&own, Chain(), one)
    try p.list(&theirs, Chain(), one)
    try p.list(&skipped, Skipped()) { try p.text(&$0.id); try p.text(&$0.c); try p.int(&$0.n); try p.key(&$0.mk); try p.int(&$0.at) }
  }
}

final class VaultGroups {
  /// What it needs from the key room.
  struct Room {
    let load: (String) throws -> GroupKeys?, save: (String, GroupKeys?) throws -> Void
    let toThem: (String) throws -> Key, fromThem: (String) throws -> Key? // the key two people share
    let now: () -> Int
  }
  private let room: Room
  init(_ room: Room) { self.room = room }

  private static let half = 3464, space = half - 28, proof = 16, ahead = 100, keepFor = 86400, most = 200
  private static let salt = "offline-group-v1"

  private func number(_ n: Int) -> Bytes { withUnsafeBytes(of: UInt32(truncatingIfNeeded: n).bigEndian) { Bytes($0) } }
  private func step(_ ck: Key) -> (mk: Key, next: Key) { (mac(ck, [1]), mac(ck, [2])) }
  private func short(_ k: Key, _ what: String, _ n: Int) -> String { mac(k, utf8(what)).withUnsafeBytes { b64($0.prefix(n)) } }
  private func label(_ gid: String, _ c: String, _ n: Int) -> String { "offline-group-v1|\(gid)|\(c)|\(n)" }
  private func proof(_ pair: Key, _ gid: String, _ c: String, _ n: Int, _ body: Bytes) -> Bytes {
    mac(hkdf(pair, utf8(Self.salt), "proof|\(gid)|\(c)"), number(n) + sha256(body)).withUnsafeBytes { Bytes($0.prefix(Self.proof)) }
  }
  private func make() -> GroupKeys.Chain {
    let ck = random(32)
    return .init(c: b64(random(8).bytes), ck: ck, hk: mac(ck, [3]), n: 0, at: room.now())
  }

  /// Forward to n. The keys of what is passed over are kept for a while.
  private func forward(_ g: inout GroupKeys, _ i: Int, _ n: Int, keepKeys: Bool) throws {
    var t = g.theirs[i]
    guard n - t.n <= (keepKeys ? Self.ahead : 100_000) else { throw VaultError("too far ahead") }
    while t.n < n {
      let s = step(t.ck)
      if keepKeys { g.skipped.append(.init(id: t.id, c: t.c, n: t.n, mk: s.mk, at: room.now())) }
      t.ck = s.next
      t.n += 1
    }
    g.theirs[i] = t
    g.skipped = g.skipped.filter { room.now() - $0.at < Self.keepFor }.suffix(Self.most)
  }

  private func open(_ a: Args, _ gid: String) throws -> Reply {
    var g = try room.load(gid) ?? GroupKeys()
    let id = try a.str("id"), c = try a.str("c"), n = try a.int("n"), data = try a.data("data")
    guard let i = g.theirs.firstIndex(where: { $0.id == id && $0.c == c }), let pair = try room.fromThem(id) else { throw VaultError("no such chain") }
    let mk: Key
    if let at = g.skipped.firstIndex(where: { $0.id == id && $0.c == c && $0.n == n }) {
      mk = g.skipped[at].mk
      g.skipped.remove(at: at)
    } else {
      guard n >= g.theirs[i].n else { throw VaultError("read before") }
      try forward(&g, i, n, keepKeys: true)
      let s = step(g.theirs[i].ck)
      mk = s.mk
      g.theirs[i].ck = s.next
      g.theirs[i].n += 1
    }
    let plain = try Bytes(unlock(mac(mk, utf8("key")), Data(data.prefix(Self.half)), label(gid, c, n)))
    guard plain.count >= 3 else { throw VaultError("bad message") }
    let count = Int(plain[0]), size = Int(plain[1]) << 8 | Int(plain[2]), from = 3 + count * Self.proof
    guard from + size <= plain.count else { throw VaultError("bad message") }
    let body = Bytes(plain[from..<(from + size)]), want = proof(pair, gid, c, n, body)
    let good = (0..<count).contains { k in Bytes(plain[(3 + k * Self.proof)..<(3 + (k + 1) * Self.proof)]) == want }
    guard good else { throw VaultError("not from them") } // and nothing is kept: the real one can still come
    try room.save(gid, g)
    return ["text": text(body)]
  }

  private func seal(_ a: Args, _ gid: String) throws -> Reply {
    var g = try room.load(gid) ?? GroupKeys()
    guard let o = g.own.first else { throw VaultError("no such chain") }
    let s = step(o.ck), body = utf8(try a.str("text")), to = (a.o["to"] as? [String]) ?? []
    guard to.count <= 255, 3 + to.count * Self.proof + body.count <= Self.space else { throw VaultError("too long") }
    var plain: Bytes = [UInt8(to.count), UInt8(body.count >> 8), UInt8(body.count & 255)]
    for id in to { plain += try proof(room.toThem(id), gid, o.c, o.n, body) }
    plain += body
    plain += Bytes(repeating: 0, count: Self.space - plain.count)
    let first = try lock(mac(s.mk, utf8("key")), plain, label(gid, o.c, o.n))
    g.own[0].ck = s.next
    g.own[0].n += 1
    try room.save(gid, g)
    return ["c": o.c, "n": o.n, "mark": short(s.mk, "mark", 8), "address": short(s.mk, "address", 16), "data": b64(Bytes(first) + random(Self.half).bytes)]
  }

  func call(_ op: String, _ a: Args) throws -> Reply {
    let gid = try a.str("gid")
    var g = try room.load(gid) ?? GroupKeys()
    switch op {
    case "grp.own":
      if g.own.isEmpty { g.own.append(make()); try room.save(gid, g) }
      return ["chains": g.own.map { ["c": $0.c, "n": $0.n, "at": $0.at] as Reply }]
    case "grp.make":
      let k = make()
      g.own = Array(g.own.prefix(1)) + [k]
      try room.save(gid, g)
      return ["c": k.c]
    case "grp.turn":
      if g.own.count > 1 { g.own.removeFirst(); try room.save(gid, g) }
      return [:]
    case "grp.wrap":
      let id = try a.str("id"), c = a.maybe("c")
      guard let o = c == nil ? g.own.first : g.own.first(where: { $0.c == c }) else { throw VaultError("no such chain") }
      let k = try hkdf(room.toThem(id), utf8(Self.salt), "give|" + gid)
      let plain = try join(unb64(o.c), number(o.n), o.ck, o.hk)
      return ["w": b64(try plain.withUnsafeBytes { try lock(k, Data($0), Self.salt) })]
    case "grp.take":
      let id = try a.str("id")
      guard let pair = try room.fromThem(id) else { throw VaultError("no key of theirs") }
      let b = Key(taking: try unlock(hkdf(pair, utf8(Self.salt), "give|" + gid), a.data("w"), Self.salt))
      guard b.count == 76 else { throw VaultError("bad chain") }
      let n = b.part(8, 12).bytes.reduce(0) { $0 << 8 | Int($1) }
      let k = GroupKeys.Chain(id: id, c: b64(b.part(0, 8).bytes), ck: b.part(12, 44), hk: b.part(44, 76), n: n)
      // One we have is further on: never back.
      if !g.theirs.contains(where: { $0.id == id && $0.c == k.c }) {
        let old = g.theirs.filter { $0.id == id }
        if old.count > 1 { g.theirs.removeAll { $0.id == id && $0.c == old[0].c } }
        g.theirs.append(k)
        try room.save(gid, g)
      }
      return ["c": k.c, "n": k.n]
    case "grp.next":
      let id = try a.str("id"), count = try a.int("count")
      var list: [Reply] = []
      for t in g.theirs where t.id == id {
        var ck = t.ck
        for i in 0..<max(0, min(count, 100)) {
          let s = step(ck)
          list.append(["c": t.c, "n": t.n + i, "mark": short(s.mk, "mark", 8), "address": short(s.mk, "address", 16)])
          ck = s.next
        }
      }
      return ["list": list]
    case "grp.missed":
      let id = try a.str("id")
      return ["list": g.skipped.filter { $0.id == id }.map { x -> Reply in
        ["c": x.c, "n": x.n, "mark": short(x.mk, "mark", 8), "address": short(x.mk, "address", 16)]
      }]
    case "grp.here":
      let id = a.maybe("id"), texts = (a.o["texts"] as? [String]) ?? []
      let list = id == nil ? Array(g.own.prefix(1)) : g.theirs.filter { $0.id == id }
      return ["marks": list.flatMap { x in texts.map { short(x.hk, $0, 8) } }]
    case "grp.seal": return try seal(a, gid)
    case "grp.open": return try open(a, gid)
    case "grp.skip":
      let id = try a.str("id"), c = try a.str("c"), n = try a.int("n")
      guard let i = g.theirs.firstIndex(where: { $0.id == id && $0.c == c }) else { return [:] }
      if let at = g.skipped.firstIndex(where: { $0.id == id && $0.c == c && $0.n == n }) {
        g.skipped.remove(at: at)
      } else if n >= g.theirs[i].n {
        try forward(&g, i, n, keepKeys: n - g.theirs[i].n <= Self.ahead)
        try forward(&g, i, n + 1, keepKeys: false)
      } else { return [:] }
      try room.save(gid, g)
      return [:]
    case "grp.drop":
      if let id = a.maybe("id") {
        g.theirs.removeAll { $0.id == id }
        g.skipped.removeAll { $0.id == id }
        try room.save(gid, g)
      } else { try room.save(gid, nil) }
      return [:]
    default: throw VaultError("unknown request: " + op)
    }
  }
}
