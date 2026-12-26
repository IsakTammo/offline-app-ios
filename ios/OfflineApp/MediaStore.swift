//  MediaStore.swift: photos, videos and long messages, to and from the relay
//
//  A file is cut into parts of 2 MB. Each part is encrypted on this phone
//  with the file's own key (MediaPart in VaultFiles.swift), and goes to the
//  relay by way of the middle server, locked once more (Big in
//  VaultWire.swift). What is asked for, retried and shown is decided in
//  JavaScript (src/services/mediaParts.js and mix.js). The heavy work is done
//  here, off the main thread, so the app never stops while it happens.
import Foundation
import Network
import UIKit

// MARK: - The bridge

@objc(MediaStore)
class MediaStore: NSObject {
  @objc static func requiresMainQueueSetup() -> Bool { false }

  // Nothing is cached or remembered between requests.
  private static let session: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    config.urlCache = nil
    config.httpCookieStorage = nil
    config.httpShouldSetCookies = false
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    config.waitsForConnectivity = true
    config.timeoutIntervalForRequest = 30
    config.timeoutIntervalForResource = 300
    return URLSession(configuration: config)
  }()

  // Each takes { url, keys, request, time } (see `sealed` in mix.js) and gives
  // { status, text }: the relay's answer, or with `outer` the middle server's
  // own. Rejects with 'network' when there was none.

  // sendBig({ ..., text }), or with bytes: { ..., data } (base64). `raw`: the
  // answer is bytes too, { status, data }.
  @objc(sendBig:resolver:rejecter:)
  func sendBig(_ part: NSDictionary,
               resolver resolve: @escaping RCTPromiseResolveBlock,
               rejecter reject: @escaping RCTPromiseRejectBlock) {
    MediaStore.go(part, resolve, reject) { a in
      if a.maybe("data") != nil { return try a.data("data") }
      return Data(try a.str("text").utf8)
    }
  }

  // putPart({ ..., path, offset, length, total, key, label })
  @objc(putPart:resolver:rejecter:)
  func putPart(_ part: NSDictionary,
               resolver resolve: @escaping RCTPromiseResolveBlock,
               rejecter reject: @escaping RCTPromiseRejectBlock) {
    MediaStore.go(part, resolve, reject) { a in
      try MediaPart.seal(URL(fileURLWithPath: a.str("path")), Vault.fileKey(), offset: a.int("offset"), length: a.int("length"),
                         total: a.int("total"), key: a.key("key"), label: a.str("label"))
    }
  }

  // getPart({ ..., path, offset, length, total, key, label }): fetches the part
  // and writes its first `length` bytes into the file (the rest was filling).
  @objc(getPart:resolver:rejecter:)
  func getPart(_ part: NSDictionary,
               resolver resolve: @escaping RCTPromiseResolveBlock,
               rejecter reject: @escaping RCTPromiseRejectBlock) {
    MediaStore.go(part, resolve, reject) { _ in Data() } got: { a, data in
      try MediaPart.open(data, to: URL(fileURLWithPath: a.str("path")), Vault.fileKey(), offset: a.int("offset"), length: a.int("length"),
                         total: a.int("total"), key: a.key("key"), label: a.str("label"))
    }
  }

  private static func go(_ part: NSDictionary, _ resolve: @escaping RCTPromiseResolveBlock, _ reject: @escaping RCTPromiseRejectBlock,
                         body: @escaping (Args) throws -> Data, got: ((Args, Data) throws -> Void)? = nil) {
    guard let o = part as? [String: Any] else {
      reject("bad", "bad part", nil)
      return
    }
    let a = Args(o)
    awake(true)
    DispatchQueue.global(qos: .userInitiated).async {
      var request: URLRequest, big: VaultWire.Big, data: Data
      do {
        guard let url = URL(string: try a.str("url")), let keys = a.sub("keys") else { throw VaultError("bad part") }
        big = try VaultWire.Big(RelayKeys(keys), request: a.str("request"), time: a.int("time"))
        let plain = try body(a)
        data = plain.isEmpty ? plain : try big.seal(plain)
        request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        request.setValue(big.head.base64EncodedString(), forHTTPHeaderField: "X-Head")
      } catch {
        awake(false)
        reject("file", "could not read the file", nil)
        return
      }
      session.uploadTask(with: request, from: data) { answer, response, error in
        defer { awake(false) }
        guard error == nil, let answer = answer, let http = response as? HTTPURLResponse else {
          reject("network", "no answer", nil)
          return
        }
        if http.statusCode != 200 {
          resolve(["status": http.statusCode, "text": "", "outer": true] as [String: Any])
          return
        }
        guard let r = try? big.open(answer) else { // cut off, or not from the relay
          reject("network", "a false answer", nil)
          return
        }
        if r.status == 200, let got = got {
          do {
            try got(a, r.data)
          } catch {
            let damaged = (error as? VaultError)?.code == "DAMAGED"
            reject(damaged ? "damaged" : "file", damaged ? "could not open the part" : "could not write the file", nil)
            return
          }
          resolve(["status": 200, "text": ""] as [String: Any])
        } else if a.maybe("raw") != nil {
          resolve(["status": r.status, "data": r.data.base64EncodedString()] as [String: Any])
        } else {
          resolve(["status": r.status, "text": String(decoding: r.data, as: UTF8.self)] as [String: Any])
        }
      }.resume()
    }
  }

  // MARK: Wi-Fi
  //
  // Videos are fetched by themselves only on Wi-Fi (or a cable). iOS tells us
  // once at the start and then every time it changes.
  private static let paths = DispatchQueue(label: "org.offlineapp.wifi")
  private static var wifi: Bool? // nil: iOS has not said yet
  private static var asked: [(Bool) -> Void] = []
  private static var hoping: [() -> Void] = []

  // Which network: the way out and the machines at the end of it.
  private static var card = "", doors = Set<String>()
  private static var network = 0, since = 0.0 // its number, and when it began (ms)
  private static var following: [() -> Void] = []

  private static func look(_ path: NWPath) {
    guard path.status == .satisfied else { card = ""; return } // the next one is new, whichever it is
    let now = path.availableInterfaces.first?.name ?? "?"
    let ends = Set(path.gateways.map { "\($0)" })
    // More of the same comes a moment later (IPv6 after IPv4): that is no other network.
    let same = now == card && (ends.isEmpty || doors.isEmpty || !ends.isDisjoint(with: doors))
    card = now
    doors = ends
    if same { return }
    network += 1
    since = Date().timeIntervalSince1970 * 1000
    let then = following
    following = []
    then.forEach { $0() }
  }

  private static let monitor: NWPathMonitor = {
    let monitor = NWPathMonitor()
    monitor.pathUpdateHandler = { path in
      look(path)
      wifi = path.status == .satisfied && (path.usesInterfaceType(.wifi) || path.usesInterfaceType(.wiredEthernet))
      let now = asked
      asked = []
      now.forEach { $0(wifi == true) }
      if wifi == true {
        let then = hoping
        hoping = []
        then.forEach { $0() }
      }
    }
    monitor.start(queue: paths)
    return monitor
  }()

  // isWifi() → true or false, now
  @objc(isWifi:rejecter:)
  func isWifi(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
    MediaStore.paths.async {
      _ = MediaStore.monitor
      if let wifi = MediaStore.wifi { resolve(wifi) } else { MediaStore.asked.append { resolve($0) } }
    }
  }

  // whenWifi() → resolves as soon as we are on Wi-Fi
  @objc(whenWifi:rejecter:)
  func whenWifi(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
    MediaStore.paths.async {
      _ = MediaStore.monitor
      if MediaStore.wifi == true { resolve(true) } else { MediaStore.hoping.append { resolve(true) } }
    }
  }

  // whenMoved(no) → { no, at } as soon as we have another network than that one
  @objc(whenMoved:resolver:rejecter:)
  func whenMoved(_ no: NSNumber, resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
    MediaStore.paths.async {
      _ = MediaStore.monitor
      let tell = { resolve(["no": MediaStore.network, "at": MediaStore.since]) }
      if MediaStore.network > 0 && MediaStore.network != no.intValue { tell() } else { MediaStore.following.append(tell) }
    }
  }

  // MARK: Staying awake
  //
  // iOS stops an app soon after it leaves the screen. While parts are on
  // their way it is asked for the extra time it gives (about half a minute);
  // the rest continues when the app is opened again.
  private static var busy = 0
  private static var task: UIBackgroundTaskIdentifier = .invalid

  private static func awake(_ on: Bool) {
    // A short pause at the end, so the next part does not have to ask again.
    DispatchQueue.main.asyncAfter(deadline: .now() + (on ? 0 : 2)) {
      busy += on ? 1 : -1
      if on, task == .invalid {
        task = UIApplication.shared.beginBackgroundTask(withName: "media") { rest() }
      } else if busy == 0 {
        rest()
      }
    }
  }

  private static func rest() {
    if task == .invalid { return }
    UIApplication.shared.endBackgroundTask(task)
    task = .invalid
  }
}
