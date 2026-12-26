//  NearbyModule.swift
//  Offline: messages without internet, from phone to phone over Bluetooth.
//
//  Every phone both offers a service and looks for others that do, so two
//  phones find each other whichever one was first. What goes over the link is
//  the same sealed envelope that otherwise goes to the relay (SEALED2). It is
//  handed to every Offline phone in reach and only the right one can open it:
//  nothing here says who it is from or for. The advertisement says "Offline is
//  here" and no more: no name, no ID.
//
//  Phones pass on what they get, so that a message reaches further than one
//  phone does: up to seven hops, as in Bitchat. A phone also carries small
//  packets for a few hours, in memory only, and hands them to phones it meets.
//  Everything is passed on in the same way, also what was for this phone, so
//  its neighbours cannot tell where a message ended.
//
//  Runs only while the app is open and the setting is on (services/nearby.js).
//
//  JS interface:
//    start(), stop(forget)  forget: also drop what we carry for others
//    send(packet, phone)   to one linked phone, or to all of them when phone is ""
//    event "nearbyState"  { state: on | off | denied | unsupported | stopped, phones: [String] }
//    event "nearbyPacket" { packet: String }

import CoreBluetooth
import CryptoKit
import Foundation
// RCTEventEmitter comes in via the bridging header.

@objc(NearbyModule)
class NearbyModule: RCTEventEmitter, CBCentralManagerDelegate, CBPeripheralManagerDelegate, CBPeripheralDelegate {

  private static let service = CBUUID(string: "9E3C51B4-6D0A-4F7E-9B35-2C8E07A1D6F2")
  private static let pipe = CBUUID(string: "9E3C51B5-6D0A-4F7E-9B35-2C8E07A1D6F2")

  private static let maxCalls = 5                // phones we connect to
  private static let maxCallers = 8              // phones that connect to us
  private static let maxPacket = 2_000_000       // bytes, one envelope
  private static let maxWaiting = 12_000_000     // bytes waiting for one phone
  private static let small = 20_000              // bytes, goes before the pictures
  private static let bytesPerMinute = 12_000_000 // more than Bluetooth manages for honest use
  private static let packetsPerMinute = 1200
  private static let maxHops: UInt8 = 6          // times it may be passed on: seven hops in all
  private static let passPerMinute = 120         // packets passed on from one link
  private static let passBytesPerMinute = 4_000_000
  private static let passInAllPerMinute = 500    // well under what our neighbours put up with
  private static let carrySeconds: TimeInterval = 6 * 3600
  private static let carryPackets = 300          // small ones only
  private static let shelfBytes = 8_000_000      // pictures kept until the neighbours have asked for them
  private static let shelfSeconds: TimeInterval = 120
  private static let askAgainSeconds: TimeInterval = 10
  private static let maxSeen = 20_000
  private static let maxWanted = 1000            // and a third of it for one neighbour
  private static let dialSeconds: TimeInterval = 10
  private static let scanAgainSeconds: TimeInterval = 15
  private static let tokenSeconds: TimeInterval = 600
  private static let banSeconds: TimeInterval = 300

  /// One connection. Two phones often have two, one from each side.
  private final class Link {
    let callee: CBPeripheral?          // we connected to them
    let caller: CBCentral?             // they connected to us
    var pipe: CBCharacteristic?
    var phone: String?                 // their token, once they have said hello
    var lanes = [Lane(), Lane()]       // small packets first, then pictures
    var waiting = 0
    var movedAt = Date()
    var parts: [UInt32: Incoming] = [:]
    var minute = Date()
    var bytes = 0
    var packets = 0
    var passed = 0
    var passedBytes = 0
    var served: [Data: Int] = [:]      // pictures they asked for
    var pieceAt = Date.distantPast
    var hellos = 0
    init(callee: CBPeripheral) { self.callee = callee; caller = nil }
    init(caller: CBCentral) { self.caller = caller; callee = nil }
    var id: UUID { callee?.identifier ?? caller!.identifier }
  }

  private struct Lane {
    var out: [Data] = []
    var head = 0
  }

  private struct Incoming {
    var pieces: [Data?]
    var left: Int
    var hops: UInt8
    var bytes = 0
    var at = Date()
  }

  /// A packet on its way through this phone.
  private final class Parcel {
    let data: Data
    let hash: Data
    let hops: UInt8                    // how many times the next phone may pass it on
    var at = Date()
    init(_ data: Data, _ hash: Data, _ hops: UInt8) { self.data = data; self.hash = hash; self.hops = hops }
  }

  private struct Seen {
    let at: Date
    var by: Set<String>                // neighbours that have it
  }

  private struct Wanted {
    var from: [Link]                   // who offered it; the first one has been asked
    var at = Date()
  }

  private let queue = DispatchQueue(label: "org.offlineapp.nearby")
  private var central: CBCentralManager?
  private var host: CBPeripheralManager?
  private var pipeOut: CBMutableCharacteristic?
  private var running = false
  private var listening = false
  private var calls: [UUID: Link] = [:]
  private var callers: [UUID: Link] = [:]
  private var dialing: [UUID: (peripheral: CBPeripheral, at: Date)] = [:]
  private var banned: [UUID: Date] = [:]
  private var timer: DispatchSourceTimer?
  private var scannedAt = Date.distantPast
  private var token = Data()
  private var tokenAt = Date.distantPast
  private var lastReport = ""
  private var nextPacket: UInt32 = 0
  private var seen: [Data: Seen] = [:]
  private var carried: [Parcel] = []
  private var shelf: [Data: Parcel] = [:]
  private var wanted: [Data: Wanted] = [:]
  private var tidiedAt = Date()
  private var passedInAll = 0

  override static func requiresMainQueueSetup() -> Bool { false }
  override func supportedEvents() -> [String]! { ["nearbyState", "nearbyPacket"] }
  override func startObserving() { queue.async { self.listening = true; self.lastReport = ""; self.report() } }
  override func stopObserving() { queue.async { self.listening = false } }

  // MARK: from JS

  @objc(start)
  func start() {
    queue.async {
      guard !self.running else { self.lastReport = ""; self.report(); return }
      self.running = true
      self.renewToken()
      // The first time, iOS asks the person for permission here.
      if self.central == nil {
        self.central = CBCentralManager(delegate: self, queue: self.queue, options: [CBCentralManagerOptionShowPowerAlertKey: false])
        self.host = CBPeripheralManager(delegate: self, queue: self.queue, options: [CBPeripheralManagerOptionShowPowerAlertKey: false])
      } else {
        self.scan()
        self.openPipe()
      }
      let timer = DispatchSource.makeTimerSource(queue: self.queue)
      timer.schedule(deadline: .now() + 2, repeating: 2)
      timer.setEventHandler { [weak self] in self?.tick() }
      timer.resume()
      self.timer = timer
      self.report()
    }
  }

  @objc(stop:)
  func stop(_ forget: Bool) {
    queue.async {
      if forget { self.carried = []; self.seen = [:]; self.shelf = [:] }
      guard self.running else { return }
      self.running = false
      self.timer?.cancel()
      self.timer = nil
      if let central = self.central, central.state == .poweredOn {
        central.stopScan()
        for link in self.calls.values { if let p = link.callee { central.cancelPeripheralConnection(p) } }
        for call in self.dialing.values { central.cancelPeripheralConnection(call.peripheral) }
      }
      if let host = self.host, host.state == .poweredOn {
        host.stopAdvertising()
        host.removeAllServices()
      }
      self.pipeOut = nil
      self.forgetLinks()
      self.report()
    }
  }

  @objc(send:to:)
  func send(_ packet: String, to phone: String) {
    queue.async {
      let data = Data(packet.utf8)
      guard self.running, !data.isEmpty, data.count <= Self.maxPacket else { return }
      let parcel = Parcel(data, Self.hash(data), Self.maxHops)
      if self.seen[parcel.hash] == nil { self.seen[parcel.hash] = Seen(at: Date(), by: []) }
      for link in self.greeted() where phone.isEmpty || link.phone == phone { self.give(parcel, to: link) }
    }
  }

  // MARK: state

  private var state: String {
    guard running else { return "stopped" }
    switch CBCentralManager.authorization {
    case .denied, .restricted: return "denied"
    default: break
    }
    switch central?.state {
    case .poweredOn: return "on"
    case .unauthorized: return "denied"
    case .unsupported: return "unsupported"
    default: return "off"
    }
  }

  private func report() {
    guard listening else { return }
    let phones = phonesNow()
    let state = self.state
    let now = state + "|" + phones.joined(separator: ",")
    guard now != lastReport else { return }
    lastReport = now
    sendEvent(withName: "nearbyState", body: ["state": state, "phones": phones] as [String: Any])
  }

  private func renewToken() {
    token = Data((0..<16).map { _ in UInt8.random(in: 0...255) })
    tokenAt = Date()
  }

  private static func hash(_ data: Data) -> Data { Data(SHA256.hash(data: data).prefix(16)) }

  private func forgetLinks() {
    wanted.removeAll()
    calls.removeAll()
    callers.removeAll()
    dialing.removeAll()
  }

  private func greeted() -> [Link] {
    (Array(calls.values) + Array(callers.values)).filter { $0.phone != nil }
  }

  private func phonesNow() -> [String] { Set(greeted().compactMap { $0.phone }).sorted() }

  private func tick() {
    let now = Date()
    for (id, call) in dialing where now.timeIntervalSince(call.at) > Self.dialSeconds {
      dialing[id] = nil
      central?.cancelPeripheralConnection(call.peripheral)
    }
    for (id, until) in banned where until < now { banned[id] = nil }
    for link in Array(calls.values) + Array(callers.values) {
      if link.hellos < 3 { hello(link) } // in case the first one was missed
      for (id, part) in link.parts where now.timeIntervalSince(part.at) > 60 { link.parts[id] = nil }
      // iOS says when there is room again, but not always: ask it now and then.
      if link.waiting > 0, now.timeIntervalSince(link.movedAt) > 3 { pump(link, push: true) }
    }
    // A phone that was found once is not reported again until we look anew.
    if now.timeIntervalSince(scannedAt) > Self.scanAgainSeconds { scan() }
    // So that nobody can follow a phone by its token. Links that are up stay.
    if now.timeIntervalSince(tokenAt) > Self.tokenSeconds { renewToken() }
    for (hash, parcel) in shelf where now.timeIntervalSince(parcel.at) > Self.shelfSeconds { shelf[hash] = nil }
    askAgain(now)
    guard now.timeIntervalSince(tidiedAt) > 60 else { return }
    tidiedAt = now
    passedInAll = 0
    carried.removeAll { now.timeIntervalSince($0.at) > Self.carrySeconds }
    // Remembered for longer than it is carried, or it would go round again.
    seen = seen.filter { now.timeIntervalSince($0.value.at) < Self.carrySeconds * 2 }
    for (hash, _) in seen.sorted(by: { $0.value.at < $1.value.at }).prefix(max(0, seen.count - Self.maxSeen)) { seen[hash] = nil }
  }

  // MARK: packets
  //
  //  hello:  1, token (16 bytes)
  //  piece:  2, times it may be passed on, packet number (4), index (2), how many (2), data
  //  have:   3, hash (16)   for pictures, and for what we carry when we meet
  //  want:   4, hash (16)   a phone: most will have got it from someone else

  private func hello(_ link: Link) {
    link.hellos += 1
    short(1, token, on: link)
  }

  private func short(_ kind: UInt8, _ value: Data, on link: Link) {
    guard link.waiting < Self.maxWaiting else { return }
    link.lanes[0].out.append(Data([kind]) + value)
    link.waiting += 17
    pump(link)
  }

  /// Small packets go over every link, also when a phone has two. Its token can
  /// be copied by someone nearby, who must not get a message instead of it.
  private func give(_ parcel: Parcel, to link: Link) {
    if parcel.data.count < Self.small { put(parcel, on: link); return }
    parcel.at = Date()
    shelf[parcel.hash] = parcel
    var bytes = 0
    for old in shelf.values.sorted(by: { $0.at > $1.at }) {
      bytes += old.data.count
      if bytes > Self.shelfBytes { shelf[old.hash] = nil }
    }
    short(3, parcel.hash, on: link)
  }

  private func put(_ parcel: Parcel, on link: Link) {
    let data = parcel.data
    nextPacket &+= 1
    let number = nextPacket
    let room = min(link.callee?.maximumWriteValueLength(for: .withoutResponse) ?? link.caller?.maximumUpdateValueLength ?? 20, 512) - 10
    guard room > 0, link.waiting + data.count <= Self.maxWaiting else { return }
    let count = (data.count + room - 1) / room
    guard count <= Int(UInt16.max) else { return }
    let lane = data.count < Self.small ? 0 : 1
    for i in 0..<count {
      var piece = Data([2, parcel.hops])
      for shift in [24, 16, 8, 0] { piece.append(UInt8((number >> UInt32(shift)) & 255)) }
      piece.append(UInt8(i >> 8)); piece.append(UInt8(i & 255))
      piece.append(UInt8(count >> 8)); piece.append(UInt8(count & 255))
      piece.append(data.subdata(in: (i * room)..<min(data.count, (i + 1) * room)))
      link.lanes[lane].out.append(piece)
      link.waiting += piece.count
    }
    pump(link)
  }

  /// Hand iOS as much as it takes. It calls back when it wants more.
  private func pump(_ link: Link, push: Bool = false) {
    var push = push
    while let lane = link.lanes.firstIndex(where: { $0.head < $0.out.count }) {
      let piece = link.lanes[lane].out[link.lanes[lane].head]
      if let callee = link.callee {
        guard let pipe = link.pipe, push || callee.canSendWriteWithoutResponse else { return }
        callee.writeValue(piece, for: pipe, type: .withoutResponse)
      } else if let caller = link.caller {
        guard let host = host, let pipeOut = pipeOut,
              host.updateValue(piece, for: pipeOut, onSubscribedCentrals: [caller]) else { return }
      }
      push = false
      link.lanes[lane].head += 1
      if link.lanes[lane].head == link.lanes[lane].out.count { link.lanes[lane] = Lane() }
      link.waiting -= piece.count
      link.movedAt = Date()
    }
  }

  private func take(_ frame: Data, from link: Link) {
    let now = Date()
    if now.timeIntervalSince(link.minute) > 60 {
      link.minute = now
      link.bytes = 0; link.packets = 0; link.passed = 0; link.passedBytes = 0
      link.served = [:]
    }
    link.bytes += frame.count
    if link.bytes > Self.bytesPerMinute || link.packets > Self.packetsPerMinute { ban(link); return }
    let b = [UInt8](frame)
    if b.count == 17, b[0] == 1 {
      guard link.phone == nil else { return }
      link.phone = b[1...].map { String(format: "%02x", $0) }.joined()
      report()
      meet(link)
      return
    }
    if b.count == 17, b[0] == 3 { offered(Data(b[1...]), by: link); return }
    if b.count == 17, b[0] == 4 {
      let hash = Data(b[1...])
      guard link.served[hash, default: 0] < 2 else { return }
      link.served[hash, default: 0] += 1
      if let parcel = shelf[hash] {
        parcel.at = now
        put(parcel, on: link)
      } else if let parcel = carried.first(where: { $0.hash == hash }) {
        put(parcel, on: link)
      }
      return
    }
    guard b.count > 10, b[0] == 2 else { return }
    let number = UInt32(b[2]) << 24 | UInt32(b[3]) << 16 | UInt32(b[4]) << 8 | UInt32(b[5])
    let index = Int(b[6]) << 8 | Int(b[7])
    let count = Int(b[8]) << 8 | Int(b[9])
    guard index < count else { return }
    link.pieceAt = now
    if link.parts[number] == nil {
      link.packets += 1
      guard link.parts.count < 8 else { return }
      link.parts[number] = Incoming(pieces: Array(repeating: nil, count: count), left: count, hops: min(b[1], Self.maxHops))
    }
    guard var part = link.parts.removeValue(forKey: number), part.pieces.count == count else { return }
    if part.pieces[index] == nil {
      part.pieces[index] = Data(b[10...])
      part.left -= 1
      part.bytes += b.count - 10
      part.at = now
    }
    guard part.bytes <= Self.maxPacket else { return }
    if part.left > 0 { link.parts[number] = part; return }
    let whole = part.pieces.reduce(into: Data(capacity: part.bytes)) { $0.append($1!) }
    guard let packet = String(data: whole, encoding: .utf8), packet.hasPrefix("SEALED2\n") else { return }
    let hash = Self.hash(whole)
    let known = seen[hash] != nil
    haveSeen(hash, link)
    wanted[hash] = nil
    if known { return }
    if listening { sendEvent(withName: "nearbyPacket", body: ["packet": packet]) }
    passOn(whole, hash, part.hops, from: link)
  }

  // MARK: passing on

  private func haveSeen(_ hash: Data, _ link: Link) {
    if seen[hash] == nil { seen[hash] = Seen(at: Date(), by: []) }
    if let phone = link.phone { seen[hash]!.by.insert(phone) }
  }

  private func passOn(_ data: Data, _ hash: Data, _ hops: UInt8, from link: Link) {
    guard hops > 0, passedInAll < Self.passInAllPerMinute, link.passed < Self.passPerMinute, link.passedBytes + data.count <= Self.passBytesPerMinute else { return }
    passedInAll += 1
    link.passed += 1
    link.passedBytes += data.count
    // The highest number must not mean "the phone next to you wrote this".
    let parcel = Parcel(data, hash, hops == Self.maxHops && Bool.random() ? hops : hops - 1)
    if data.count < Self.small {
      carried.append(parcel)
      if carried.count > Self.carryPackets { carried.removeFirst(carried.count - Self.carryPackets) }
    }
    // A short wait, different for each phone: those who hear it from someone
    // else meanwhile need not get it from us too.
    queue.asyncAfter(deadline: .now() + .milliseconds(Int.random(in: 10...200))) { [weak self] in
      guard let self = self, self.running else { return }
      self.spread(parcel, to: self.greeted())
    }
  }

  private func spread(_ parcel: Parcel, to links: [Link]) {
    let has = seen[parcel.hash]?.by ?? []
    for link in links where !has.contains(link.phone!) {
      give(parcel, to: link)
      if parcel.data.count < Self.small { haveSeen(parcel.hash, link) }
    }
  }

  /// A phone has turned up: tell it what we carry.
  private func meet(_ link: Link) {
    for parcel in carried { short(3, parcel.hash, on: link) }
  }

  private func offered(_ hash: Data, by link: Link) {
    if seen[hash] != nil { haveSeen(hash, link); return }
    if wanted[hash] != nil {
      if wanted[hash]!.from.count < 8, !wanted[hash]!.from.contains(where: { $0 === link }) { wanted[hash]!.from.append(link) }
      return
    }
    guard wanted.count < Self.maxWanted, wanted.values.filter({ $0.from.first === link }).count < Self.maxWanted / 3 else { return }
    wanted[hash] = Wanted(from: [link])
    short(4, hash, on: link)
  }

  /// The one we asked has gone quiet, or is gone: ask the next one.
  private func askAgain(_ now: Date) {
    for (hash, want) in wanted {
      guard let asked = want.from.first else { wanted[hash] = nil; continue }
      if now.timeIntervalSince(max(want.at, asked.pieceAt)) < Self.askAgainSeconds, now.timeIntervalSince(want.at) < Self.shelfSeconds { continue }
      let left = want.from.dropFirst().filter { calls[$0.id] === $0 || callers[$0.id] === $0 }
      wanted[hash] = left.isEmpty ? nil : Wanted(from: left)
      if let next = left.first { short(4, hash, on: next) }
    }
  }

  /// Far more than a person sends: leave that phone alone for a while.
  private func ban(_ link: Link) {
    banned[link.id] = Date().addingTimeInterval(Self.banSeconds)
    link.parts.removeAll()
    if let callee = link.callee {
      calls[link.id] = nil
      central?.cancelPeripheralConnection(callee)
    } else {
      callers[link.id] = nil // iOS cannot hang up on a caller, but nobody listens any more
    }
    report()
  }

  // MARK: we look for others

  func centralManagerDidUpdateState(_ central: CBCentralManager) {
    if central.state == .poweredOn { scan() } else { calls.removeAll(); dialing.removeAll() }
    report()
  }

  private func scan() {
    guard running, let central = central, central.state == .poweredOn else { return }
    scannedAt = Date()
    central.stopScan()
    central.scanForPeripherals(withServices: [Self.service], options: nil)
  }

  func centralManager(_ central: CBCentralManager, didDiscover peripheral: CBPeripheral, advertisementData: [String: Any], rssi RSSI: NSNumber) {
    let id = peripheral.identifier
    guard running, calls[id] == nil, dialing[id] == nil, banned[id] == nil, calls.count + dialing.count < Self.maxCalls else { return }
    dialing[id] = (peripheral, Date())
    central.connect(peripheral, options: nil)
  }

  func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
    guard running, dialing[peripheral.identifier] != nil else { central.cancelPeripheralConnection(peripheral); return }
    peripheral.delegate = self
    peripheral.discoverServices([Self.service])
  }

  func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) {
    dialing[peripheral.identifier] = nil
  }

  func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?) {
    dialing[peripheral.identifier] = nil
    calls[peripheral.identifier] = nil
    scannedAt = .distantPast // look again at the next tick
    report()
  }

  func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
    guard let service = peripheral.services?.first(where: { $0.uuid == Self.service }) else {
      central?.cancelPeripheralConnection(peripheral)
      return
    }
    peripheral.discoverCharacteristics([Self.pipe], for: service)
  }

  func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
    guard let pipe = service.characteristics?.first(where: { $0.uuid == Self.pipe }) else {
      central?.cancelPeripheralConnection(peripheral)
      return
    }
    peripheral.setNotifyValue(true, for: pipe)
  }

  func peripheral(_ peripheral: CBPeripheral, didUpdateNotificationStateFor characteristic: CBCharacteristic, error: Error?) {
    let id = peripheral.identifier
    guard characteristic.uuid == Self.pipe else { return }
    guard error == nil, characteristic.isNotifying, running else { central?.cancelPeripheralConnection(peripheral); return }
    guard calls[id] == nil else { return }
    dialing[id] = nil
    let link = Link(callee: peripheral)
    link.pipe = characteristic
    calls[id] = link
    hello(link)
  }

  func peripheral(_ peripheral: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic, error: Error?) {
    guard characteristic.uuid == Self.pipe, let value = characteristic.value, let link = calls[peripheral.identifier] else { return }
    take(value, from: link)
  }

  func peripheralIsReady(toSendWriteWithoutResponse peripheral: CBPeripheral) {
    if let link = calls[peripheral.identifier] { pump(link) }
  }

  // They turned it off or left the app.
  func peripheral(_ peripheral: CBPeripheral, didModifyServices invalidatedServices: [CBService]) {
    if invalidatedServices.contains(where: { $0.uuid == Self.service }) { central?.cancelPeripheralConnection(peripheral) }
  }

  // MARK: others find us

  func peripheralManagerDidUpdateState(_ peripheral: CBPeripheralManager) {
    callers.removeAll()
    pipeOut = nil
    if peripheral.state == .poweredOn { openPipe() }
    report()
  }

  private func openPipe() {
    guard running, let host = host, host.state == .poweredOn, pipeOut == nil else { return }
    let pipe = CBMutableCharacteristic(type: Self.pipe, properties: [.notify, .writeWithoutResponse], value: nil, permissions: [.readable, .writeable])
    let service = CBMutableService(type: Self.service, primary: true)
    service.characteristics = [pipe]
    pipeOut = pipe
    host.removeAllServices()
    host.add(service)
  }

  func peripheralManager(_ peripheral: CBPeripheralManager, didAdd service: CBService, error: Error?) {
    guard error == nil, running else { return }
    peripheral.startAdvertising([CBAdvertisementDataServiceUUIDsKey: [Self.service]])
  }

  func peripheralManager(_ peripheral: CBPeripheralManager, central: CBCentral, didSubscribeTo characteristic: CBCharacteristic) {
    guard running, banned[central.identifier] == nil, callers[central.identifier] == nil, callers.count < Self.maxCallers else { return }
    let link = Link(caller: central)
    callers[central.identifier] = link
    hello(link)
  }

  func peripheralManager(_ peripheral: CBPeripheralManager, central: CBCentral, didUnsubscribeFrom characteristic: CBCharacteristic) {
    callers[central.identifier] = nil
    report()
  }

  func peripheralManager(_ peripheral: CBPeripheralManager, didReceiveWrite requests: [CBATTRequest]) {
    for request in requests where request.characteristic.uuid == Self.pipe {
      if let value = request.value, let link = callers[request.central.identifier] { take(value, from: link) }
    }
  }

  func peripheralManagerIsReady(toUpdateSubscribers peripheral: CBPeripheralManager) {
    for link in callers.values { pump(link) }
  }
}
