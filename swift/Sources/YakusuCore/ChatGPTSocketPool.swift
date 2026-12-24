import Foundation
import Synchronization

public protocol WebSocketConnection: Sendable {
  func sendText(_ text: String) async throws
  func receiveText() async throws -> String
  func sendPing() async throws
  func close()
}

public typealias WebSocketFactory =
  @Sendable (_ url: URL, _ bearerToken: String) async throws -> any WebSocketConnection

public enum ChatGPTSocketOutcome: Equatable, Sendable {
  case completed
  case fallbackToHTTP
}

public enum ChatGPTSocketError: Error, Equatable, Sendable {
  case committedFailure(ProviderError)
  case cancelled
}

private final class WebSocketHandshakeDelegate: NSObject, URLSessionWebSocketDelegate, Sendable {
  private let box = Mutex<CheckedContinuation<Void, Error>?>(nil)

  func wait(timeout: Duration) async throws {
    let timer = Task {
      try? await Task.sleep(for: timeout)
      self.resolve(.failure(ProviderError.network))
    }
    defer { timer.cancel() }
    try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        box.withLock { $0 = continuation }
      }
    } onCancel: {
      self.resolve(.failure(ProviderError.cancelled))
    }
  }

  private func resolve(_ result: Result<Void, Error>) {
    box.withLock { c -> CheckedContinuation<Void, Error>? in
      let cur = c
      c = nil
      return cur
    }?.resume(with: result)
  }

  func urlSession(
    _ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol: String?
  ) { resolve(.success(())) }

  func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest
  ) async -> URLRequest? {
    task.cancel()
    resolve(.failure(ProviderError.network))
    return nil
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    resolve(.failure(error ?? ProviderError.network))
  }
}

public final class URLSessionWebSocketConnection: WebSocketConnection, Sendable {
  private let session: URLSession
  private let task: URLSessionWebSocketTask
  private let pongTimeout: Duration

  public static func connect(
    url: URL, bearerToken: String,
    handshakeTimeout: Duration = .seconds(5), pongTimeout: Duration = .seconds(10)
  ) async throws -> URLSessionWebSocketConnection {
    var request = URLRequest(url: url)
    request.setValue("Bearer \(bearerToken)", forHTTPHeaderField: "Authorization")
    let config = URLSessionConfiguration.ephemeral
    config.httpShouldSetCookies = false
    let delegate = WebSocketHandshakeDelegate()
    let session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
    let task = session.webSocketTask(with: request)
    task.resume()
    do {
      try await delegate.wait(timeout: handshakeTimeout)
      return URLSessionWebSocketConnection(session: session, task: task, pongTimeout: pongTimeout)
    } catch {
      task.cancel(with: .goingAway, reason: nil)
      session.invalidateAndCancel()
      throw error
    }
  }

  private init(session: URLSession, task: URLSessionWebSocketTask, pongTimeout: Duration) {
    self.session = session
    self.task = task
    self.pongTimeout = pongTimeout
  }

  public func sendText(_ text: String) async throws { try await task.send(.string(text)) }

  public func receiveText() async throws -> String {
    switch try await task.receive() {
    case .string(let text): return text
    case .data(let data):
      guard let text = String(data: data, encoding: .utf8) else {
        throw ProviderError.api(status: 0)
      }
      return text
    @unknown default: throw ProviderError.network
    }
  }

  public func sendPing() async throws {
    let box = Mutex<CheckedContinuation<Void, Error>?>(nil)
    let timer = Task {
      try? await Task.sleep(for: pongTimeout)
      box.withLock { c -> CheckedContinuation<Void, Error>? in
        let cur = c
        c = nil
        return cur
      }?.resume(throwing: ProviderError.network)
    }
    defer { timer.cancel() }
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      box.withLock { $0 = continuation }
      task.sendPing { error in
        let cont = box.withLock { c -> CheckedContinuation<Void, Error>? in
          let cur = c
          c = nil
          return cur
        }
        if let error { cont?.resume(throwing: error) } else { cont?.resume() }
      }
    }
  }

  public func close() {
    task.cancel(with: .normalClosure, reason: nil)
    session.invalidateAndCancel()
  }
}

public actor ChatGPTSocketPool {
  public static let defaultEndpoint = URL(string: "wss://api.openai.com/v1/responses")!
  public static let maxConnections = 2
  public static let maxConnectionAgeSeconds: TimeInterval = 55 * 60
  public static let defaultPingInterval: Duration = .seconds(30)

  private struct Entry {
    let id: UUID
    let accountId, token: String
    let connection: any WebSocketConnection
    let createdAt: Date
    var inFlight = false
    var committed = false
    var retiring = false
    var heartbeat: Task<Void, Never>?
  }

  private let endpoint: URL
  private let factory: WebSocketFactory
  private let now: @Sendable () -> Date
  private let pingInterval: Duration

  private var entries: [UUID: Entry] = [:]
  private var connectingCount = 0
  private var retireGeneration: UInt64 = 0

  public init(
    endpoint: URL = defaultEndpoint,
    pingInterval: Duration = defaultPingInterval,
    now: @escaping @Sendable () -> Date = { Date() },
    factory: @escaping WebSocketFactory = { url, token in
      try await URLSessionWebSocketConnection.connect(url: url, bearerToken: token)
    }
  ) {
    self.endpoint = endpoint
    self.pingInterval = pingInterval
    self.now = now
    self.factory = factory
  }

  public func warm(accountId: String, token: String) async {
    evictStaleIdle(matching: accountId, token: token)
    let hasIdle = entries.values.contains {
      !$0.inFlight && !$0.retiring && $0.accountId == accountId && $0.token == token
    }
    guard !hasIdle, entries.count + connectingCount < Self.maxConnections else { return }
    let gen = retireGeneration
    connectingCount += 1
    let conn = try? await factory(endpoint, token)
    connectingCount -= 1
    guard let conn else { return }
    guard gen == retireGeneration, entries.count < Self.maxConnections else {
      conn.close()
      return
    }
    insertEntry(accountId: accountId, token: token, connection: conn, inFlight: false)
  }

  public func retire() {
    retireGeneration &+= 1
    for id in Array(entries.keys) {
      if entries[id]?.committed == true { entries[id]?.retiring = true } else { discard(id: id) }
    }
  }

  public func closeAll() {
    retireGeneration &+= 1
    for id in Array(entries.keys) { discard(id: id) }
  }

  public func run(
    accountId: String, token: String, payload: String,
    onMessage: @Sendable (String) throws -> Bool
  ) async throws -> ChatGPTSocketOutcome {
    if Task.isCancelled { throw ChatGPTSocketError.cancelled }
    guard let id = try await acquire(accountId: accountId, token: token) else {
      return .fallbackToHTTP
    }
    guard let connection = entries[id]?.connection, entries[id]?.retiring == false else {
      discard(id: id)
      return .fallbackToHTTP
    }
    if Task.isCancelled {
      releaseIdleOrDiscard(id: id)
      throw ChatGPTSocketError.cancelled
    }

    // Pre-send commit boundary: mark committed immediately before sending.
    entries[id]?.committed = true
    do {
      try await withTaskCancellationHandler {
        try await connection.sendText(payload)
        if entries.count + connectingCount < Self.maxConnections {
          Task { await self.warm(accountId: accountId, token: token) }
        }
        while true {
          if Task.isCancelled { throw ChatGPTSocketError.cancelled }
          let message = try await connection.receiveText()
          if Task.isCancelled { throw ChatGPTSocketError.cancelled }
          if try onMessage(message) { return }
        }
      } onCancel: {
        connection.close()
      }
      if Task.isCancelled { throw ChatGPTSocketError.cancelled }
      releaseIdleOrDiscard(id: id)
      return .completed
    } catch let err as ChatGPTSocketError {
      discard(id: id)
      throw err
    } catch {
      discard(id: id)
      if Task.isCancelled || error is CancellationError || (error as? ProviderError) == .cancelled {
        throw ChatGPTSocketError.cancelled
      }
      throw ChatGPTSocketError.committedFailure((error as? ProviderError) ?? .network)
    }
  }

  private func acquire(accountId: String, token: String) async throws -> UUID? {
    evictStaleIdle(matching: accountId, token: token)
    if let existingId = entries.values.first(where: {
      !$0.inFlight && !$0.retiring && $0.accountId == accountId && $0.token == token
    })?.id {
      entries[existingId]?.inFlight = true
      return existingId
    }
    guard entries.count + connectingCount < Self.maxConnections else { return nil }
    let gen = retireGeneration
    connectingCount += 1
    let conn: any WebSocketConnection
    do {
      conn = try await factory(endpoint, token)
      connectingCount -= 1
    } catch {
      connectingCount -= 1
      if Task.isCancelled || error is CancellationError { throw ChatGPTSocketError.cancelled }
      return nil
    }
    if Task.isCancelled {
      if gen == retireGeneration, entries.count < Self.maxConnections {
        insertEntry(accountId: accountId, token: token, connection: conn, inFlight: false)
      } else {
        conn.close()
      }
      throw ChatGPTSocketError.cancelled
    }
    guard gen == retireGeneration else {
      conn.close()
      return nil
    }
    return insertEntry(accountId: accountId, token: token, connection: conn, inFlight: true)
  }

  @discardableResult
  private func insertEntry(
    accountId: String, token: String, connection: any WebSocketConnection, inFlight: Bool
  ) -> UUID {
    let id = UUID()
    var entry = Entry(
      id: id, accountId: accountId, token: token, connection: connection,
      createdAt: now(), inFlight: inFlight
    )
    entry.heartbeat = Task { [weak self, pingInterval] in
      while !Task.isCancelled {
        try? await Task.sleep(for: pingInterval)
        guard !Task.isCancelled else { return }
        do { try await connection.sendPing() } catch {
          await self?.discard(id: id)
          return
        }
      }
    }
    entries[id] = entry
    return id
  }

  private func evictStaleIdle(matching accountId: String, token: String) {
    let cutoff = now()
    for (id, entry) in entries where !entry.inFlight {
      let expired = cutoff.timeIntervalSince(entry.createdAt) >= Self.maxConnectionAgeSeconds
      if entry.retiring || expired || entry.accountId != accountId || entry.token != token {
        discard(id: id)
      }
    }
  }

  private func releaseIdleOrDiscard(id: UUID) {
    guard var entry = entries[id] else { return }
    let expired = now().timeIntervalSince(entry.createdAt) >= Self.maxConnectionAgeSeconds
    if entry.retiring || expired {
      discard(id: id)
    } else {
      entry.inFlight = false
      entry.committed = false
      entries[id] = entry
    }
  }

  private func discard(id: UUID) {
    guard let entry = entries.removeValue(forKey: id) else { return }
    entry.heartbeat?.cancel()
    entry.connection.close()
  }
}
