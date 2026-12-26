//  VaultFiles.swift: files that only this phone can read
//
//  Everything secret on the disk is locked with keys made from one master key,
//  which Vault.swift keeps in the Keychain, wrapped by the Secure Enclave. When
//  that key is thrown away, all of it is unreadable at once, also what might be
//  left on the flash memory of files that were deleted.
//
//    VaultFiles   small things: the identity key, prekeys, sessions
//    SealedFile   photos, videos and voice messages, each with a key of its own
import Foundation
#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif

/// Hands out the master key, and makes a new one after `forget`.
protocol VaultMaster: AnyObject {
  func key() throws -> Key
  func forget()
}

private func save(_ d: Data, _ url: URL) throws {
  #if os(iOS)
  try d.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
  #else
  try d.write(to: url, options: .atomic)
  #endif
}

func privateFolder(_ url: URL) throws {
  var url = url
  if FileManager.default.fileExists(atPath: url.path) { return }
  try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
  #if os(iOS)
  var v = URLResourceValues()
  v.isExcludedFromBackup = true
  try url.setResourceValues(v)
  try FileManager.default.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: url.path)
  #else
  _ = url
  #endif
}

// MARK: - Small secrets

final class VaultFiles: VaultStore {
  private let folder: URL, master: VaultMaster
  init(_ folder: URL, _ master: VaultMaster) { self.folder = folder; self.master = master }

  /// The names say who we write to, so they are hidden too.
  private func place(_ name: String) throws -> URL {
    let k = hkdf(try master.key(), utf8("offline-vault-v1"), "names")
    let hidden = mac(k, utf8(name)).bytes.prefix(20).map { String(format: "%02x", $0) }.joined()
    return folder.appendingPathComponent(hidden)
  }
  private func lockKey() throws -> Key { hkdf(try master.key(), utf8("offline-vault-v1"), "files") }

  func read(_ name: String) throws -> Key? {
    let url = try place(name)
    guard FileManager.default.fileExists(atPath: url.path) else { return nil }
    let packed: Data
    do { packed = try Data(contentsOf: url) } catch { throw VaultError("cannot read the key file", "LOCKED") }
    guard let plain = try? unlock(lockKey(), packed, "vault|" + name) else { throw VaultError("damaged key file") }
    return Key(taking: plain)
  }

  func write(_ name: String, _ value: Key?) throws {
    let url = try place(name)
    guard let value else {
      if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
      return
    }
    try privateFolder(folder)
    let sealed = try value.withUnsafeBytes { try lock(lockKey(), $0, "vault|" + name) }
    try save(sealed, url)
  }

  func destroy() {
    try? FileManager.default.removeItem(at: folder)
    master.forget()
  }
}

// MARK: - Photos, videos and voice messages

/// A file in pieces of 256 KB, each locked by itself, so that a video can be
/// played from the middle without opening the rest.
///
///   "OFS1" · salt (32) · pieces: nonce (12) · ciphertext · tag (16)
///
/// The key is made from the master key and the salt: every file has its own.
/// A piece is bound to its place in the file. How long the whole file is, the
/// message says (`size`).
struct SealedFile {
  static let piece = 256 << 10
  private static let magic = utf8("OFS1"), head = 36, extra = 28
  let url: URL
  private let key: Key
  private let handle: FileHandle

  private static func key(_ master: Key, _ salt: Data) -> Key { hkdf(master, salt, "offline-file-v1") }

  static func isSealed(_ url: URL) -> Bool {
    guard let h = try? FileHandle(forReadingFrom: url) else { return false }
    defer { try? h.close() }
    guard let start = try? h.read(upToCount: 4) else { return false }
    return Bytes(start) == magic
  }

  /// Opens a file, or with `making` starts one.
  init(_ url: URL, _ master: Key, making: Bool = false) throws {
    self.url = url
    if making, !FileManager.default.fileExists(atPath: url.path) {
      try privateFolder(url.deletingLastPathComponent())
      try save(Data(SealedFile.magic + random(32).bytes), url)
    }
    handle = try making ? FileHandle(forUpdating: url) : FileHandle(forReadingFrom: url)
    guard let h = try handle.read(upToCount: SealedFile.head), h.count == SealedFile.head, Bytes(h.prefix(4)) == SealedFile.magic else {
      throw VaultError("not a sealed file")
    }
    key = SealedFile.key(master, Data(h.dropFirst(4)))
  }
  func close() { try? handle.close() }

  /// Bytes inside, by what the file weighs.
  var size: Int {
    let n = Int((try? handle.seekToEnd()) ?? 0) - SealedFile.head
    let full = SealedFile.piece + SealedFile.extra
    return n <= 0 ? 0 : n / full * SealedFile.piece + max(0, n % full - SealedFile.extra)
  }

  private func place(_ i: Int) -> UInt64 { UInt64(SealedFile.head + i * (SealedFile.piece + SealedFile.extra)) }

  /// Puts `data` at `offset`, the start of a piece. What a broken attempt left
  /// after it goes. Only the last write may end inside a piece.
  func write(_ data: Data, at offset: Int) throws {
    guard offset % SealedFile.piece == 0, offset <= size else { throw VaultError("not the start of a piece") }
    try handle.truncate(atOffset: place(offset / SealedFile.piece))
    try put(data, at: offset)
  }

  /// The same for a part of a file whose parts come in any order. Whoever
  /// fetches them keeps in mind which ones are there.
  func put(_ data: Data, at offset: Int) throws {
    guard offset >= 0, offset % SealedFile.piece == 0 else { throw VaultError("not the start of a piece") }
    var i = offset / SealedFile.piece
    var rest = data[...]
    while !rest.isEmpty {
      let sealed = try lock(key, rest.prefix(SealedFile.piece), "piece|\(i)")
      try handle.seek(toOffset: place(i))
      try handle.write(contentsOf: sealed)
      rest = rest.dropFirst(SealedFile.piece)
      i += 1
    }
  }

  /// Up to `length` bytes from `offset` (less at the end of the file).
  func read(at offset: Int, _ length: Int) throws -> Data {
    var out = Data(capacity: length)
    var at = offset
    while out.count < length {
      let i = at / SealedFile.piece
      try handle.seek(toOffset: place(i))
      guard let c = try handle.read(upToCount: SealedFile.piece + SealedFile.extra), c.count > SealedFile.extra else { break }
      let plain = try unlock(key, c, "piece|\(i)")
      let from = at % SealedFile.piece
      guard from < plain.count else { break }
      let part = plain.dropFirst(from).prefix(length - out.count)
      out.append(part)
      at += part.count
      if plain.count < SealedFile.piece { break }
    }
    return out
  }

  /// Takes in a plain file and removes it.
  static func takeIn(_ plain: URL, to url: URL, _ master: Key) throws {
    try? FileManager.default.removeItem(at: url)
    let from = try FileHandle(forReadingFrom: plain)
    defer { try? from.close() }
    let to = try SealedFile(url, master, making: true)
    defer { to.close() }
    var at = 0
    while let d = try from.read(upToCount: piece * 8), !d.isEmpty {
      try to.write(d, at: at)
      at += d.count
    }
    try FileManager.default.removeItem(at: plain)
  }

  /// Every plain file in a folder. The new one takes its place in one step, so
  /// there is always one of the two.
  static func sealAll(_ folder: URL, _ master: Key) throws -> Int {
    let fm = FileManager.default
    let next = folder.appendingPathComponent(".sealing"), copy = folder.appendingPathComponent(".plain")
    var n = 0
    for f in (try? fm.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? [] {
      if [next.lastPathComponent, copy.lastPathComponent].contains(f.lastPathComponent) || isSealed(f) { continue }
      try? fm.removeItem(at: copy)
      try fm.linkItem(at: f, to: copy) // takeIn removes this name, not the file
      try takeIn(copy, to: next, master)
      guard rename(next.path, f.path) == 0 else { throw VaultError("could not replace a file") }
      n += 1
    }
    for f in [next, copy] { try? fm.removeItem(at: f) }
    return n
  }
}

/// A photo or video on this phone. Those from before files were sealed can
/// still be read, until MediaFiles.swift has sealed them.
enum StoredFile {
  case sealed(SealedFile), old(FileHandle)

  static func open(_ url: URL, _ master: Key) throws -> StoredFile {
    if SealedFile.isSealed(url) { return .sealed(try SealedFile(url, master)) }
    return .old(try FileHandle(forReadingFrom: url))
  }
  var size: Int {
    switch self {
    case .sealed(let f): return f.size
    case .old(let h): return Int((try? h.seekToEnd()) ?? 0)
    }
  }
  func read(at offset: Int, _ length: Int) throws -> Data {
    switch self {
    case .sealed(let f): return try f.read(at: offset, length)
    case .old(let h):
      try h.seek(toOffset: UInt64(offset))
      return try h.read(upToCount: length) ?? Data()
    }
  }
  /// A plain copy, for what can't read sealed files (Photos). Whoever asks removes it.
  func copyOut(to plain: URL) throws {
    #if os(iOS)
    try Data().write(to: plain, options: .completeFileProtectionUnlessOpen)
    #else
    try Data().write(to: plain)
    #endif
    let out = try FileHandle(forWritingTo: plain)
    defer { try? out.close() }
    var at = 0
    while true {
      let d = try read(at: at, SealedFile.piece * 8)
      if d.isEmpty { return }
      try out.write(contentsOf: d)
      at += d.count
    }
  }
  func close() {
    switch self {
    case .sealed(let f): f.close()
    case .old(let h): try? h.close()
    }
  }
}

// MARK: - A part of a file on its way

/// 2 MB of a photo or video (src/services/mediaParts.js), locked with the key
/// that the people in the chat have.
enum MediaPart {
  /// `length` bytes from `offset`, filled up with zeros to `total` so that the
  /// relay does not learn the exact size.
  static func seal(_ file: URL, _ master: Key, offset: Int, length: Int, total: Int, key: Key, label: String) throws -> Data {
    guard length >= 0, total >= length, total > 0, offset >= 0 else { throw VaultError("bad part") }
    var plain = Data(capacity: total)
    if length > 0 {
      let f = try StoredFile.open(file, master)
      defer { f.close() }
      plain.append(try f.read(at: offset, length))
    }
    guard plain.count == length else { throw VaultError("the file is too short") }
    plain.append(Data(count: total - length))
    return try lock(key, plain, label)
  }

  /// Opens a part and puts it at its place in a sealed file.
  static func open(_ part: Data, to file: URL, _ master: Key, offset: Int, length: Int, total: Int, key: Key, label: String) throws {
    guard let plain = try? unlock(key, part, label), plain.count == total, length >= 0, length <= total else { throw VaultError("damaged part", "DAMAGED") }
    if length == 0 { return }
    // Two parts at the same time must not both begin the file.
    beginning.lock()
    let f: SealedFile
    do { f = try SealedFile(file, master, making: true) } catch { beginning.unlock(); throw error }
    beginning.unlock()
    defer { f.close() }
    try f.put(plain.prefix(length), at: offset)
  }
  private static let beginning = NSLock()
  /// The older way of sending, in pieces: puts them together.
  static func join(_ pieces: [URL], _ labels: [String], _ key: Key, to file: URL, _ master: Key) throws {
    let f = try SealedFile(file, master, making: true)
    defer { f.close() }
    var rest = Data(), at = 0
    func flush(_ all: Bool) throws {
      let n = all ? rest.count : rest.count / SealedFile.piece * SealedFile.piece
      if n == 0 { return }
      try f.write(rest.prefix(n), at: at)
      at += n
      rest = Data(rest.dropFirst(n))
    }
    for (url, label) in zip(pieces, labels) {
      let sealed = try unb64(String(decoding: Data(contentsOf: url), as: UTF8.self))
      guard let plain = try? unlock(key, sealed, label) else { throw VaultError("damaged piece", "DAMAGED") }
      rest.append(plain)
      try flush(false)
    }
    try flush(true)
  }
}
