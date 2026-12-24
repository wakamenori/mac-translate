import Foundation
import Network
import Synchronization

public struct ChatGPTLoopbackResult: Equatable, Sendable {
  public let code: String
  public let clientId: String

  public init(code: String, clientId: String) {
    self.code = code
    self.clientId = clientId
  }
}

public final class ChatGPTLoopbackServer: Sendable {
  public static let callbackPath = "/auth/callback"
  public static let maxHeaderBytes = 8 * 1024
  public static let connectionLifetime: Duration = .seconds(5)

  private static let successHTML = """
    <!doctype html>
    <html lang="ja">
    <meta charset="utf-8">
    <title>Yakusu</title>
    <p>Yakusuに戻ってください。このタブは閉じてかまいません。</p>
    </html>
    """

  private struct State: Sendable {
    var listener: NWListener?
    var connections: [ObjectIdentifier: NWConnection] = [:]
    var continuation: CheckedContinuation<ChatGPTLoopbackResult, Error>?
    var finishedResult: Result<ChatGPTLoopbackResult, Error>?
    var closed = false
  }

  public let port: UInt16
  public let redirectURI: String

  private let expectedHost: String
  private let expectedState: String
  private let requestedClientId: String?
  private let timeout: Duration
  private let queue: DispatchQueue
  private let state: Mutex<State>

  private init(
    listener: NWListener,
    port: UInt16,
    expectedState: String,
    requestedClientId: String?,
    timeout: Duration,
    queue: DispatchQueue
  ) {
    self.port = port
    self.expectedHost = "127.0.0.1:\(port)"
    self.redirectURI = "http://127.0.0.1:\(port)\(Self.callbackPath)"
    self.expectedState = expectedState
    self.requestedClientId = requestedClientId
    self.timeout = timeout
    self.queue = queue
    self.state = Mutex(State(listener: listener))
  }

  public static func start(
    state expectedState: String,
    requestedClientId: String? = nil,
    timeout: Duration = .seconds(300)
  ) async throws -> ChatGPTLoopbackServer {
    let params = NWParameters.tcp
    params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: .any)
    params.allowLocalEndpointReuse = true

    let listener: NWListener
    do { listener = try NWListener(using: params) } catch { throw ChatGPTAuthError.network }

    let queue = DispatchQueue(label: "local.yakusu.chatgpt.loopback")
    let readyBox = Mutex<CheckedContinuation<UInt16, Error>?>(nil)
    let serverBox = Mutex<ChatGPTLoopbackServer?>(nil)

    listener.newConnectionHandler = { conn in
      if let srv = serverBox.withLock({ $0 }) {
        srv.handleConnection(conn)
      } else {
        conn.cancel()
      }
    }

    let port: UInt16 = try await withCheckedThrowingContinuation { continuation in
      readyBox.withLock { $0 = continuation }
      listener.stateUpdateHandler = { listenerState in
        func take() -> CheckedContinuation<UInt16, Error>? {
          readyBox.withLock { c in
            let cur = c
            c = nil
            return cur
          }
        }
        switch listenerState {
        case .ready:
          if let bound = listener.port?.rawValue, bound > 0 {
            take()?.resume(returning: bound)
          } else {
            listener.cancel()
            take()?.resume(throwing: ChatGPTAuthError.network)
          }
        case .failed:
          listener.cancel()
          take()?.resume(throwing: ChatGPTAuthError.network)
        case .cancelled:
          take()?.resume(throwing: ChatGPTAuthError.cancelled)
        default:
          break
        }
      }
      listener.start(queue: queue)
    }

    let server = ChatGPTLoopbackServer(
      listener: listener, port: port, expectedState: expectedState,
      requestedClientId: requestedClientId, timeout: timeout, queue: queue
    )
    serverBox.withLock { $0 = server }
    listener.newConnectionHandler = { [weak server] conn in server?.handleConnection(conn) }
    serverBox.withLock { $0 = nil }
    listener.stateUpdateHandler = { [weak server] st in
      if case .failed = st { server?.finish(with: .failure(ChatGPTAuthError.network)) }
    }
    return server
  }

  public func waitForCallback() async throws -> ChatGPTLoopbackResult {
    let timeoutTask = Task { [weak self, timeout] in
      try? await Task.sleep(for: timeout)
      guard !Task.isCancelled else { return }
      self?.finish(with: .failure(ChatGPTAuthError.network))
    }
    defer { timeoutTask.cancel() }

    return try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        let immediate: Result<ChatGPTLoopbackResult, Error>? = state.withLock { st in
          if let done = st.finishedResult { return done }
          if st.closed { return .failure(ChatGPTAuthError.cancelled) }
          st.continuation = continuation
          return nil
        }
        if let immediate { continuation.resume(with: immediate) }
      }
    } onCancel: {
      self.finish(with: .failure(ChatGPTAuthError.cancelled))
    }
  }

  public func close() {
    finish(with: .failure(ChatGPTAuthError.cancelled))
  }

  private func finish(with result: Result<ChatGPTLoopbackResult, Error>) {
    let (listener, connections, continuation) = state.withLock {
      st -> (NWListener?, [NWConnection], CheckedContinuation<ChatGPTLoopbackResult, Error>?) in
      if st.finishedResult == nil { st.finishedResult = result }
      st.closed = true
      let l = st.listener
      st.listener = nil
      let conns = Array(st.connections.values)
      st.connections.removeAll()
      let cont = st.continuation
      st.continuation = nil
      return (l, conns, cont)
    }
    listener?.cancel()
    for conn in connections { conn.cancel() }
    continuation?.resume(with: result)
  }

  private func handleConnection(_ connection: NWConnection) {
    let id = ObjectIdentifier(connection)
    let accepted = state.withLock { st -> Bool in
      guard !st.closed else { return false }
      st.connections[id] = connection
      return true
    }
    guard accepted else {
      connection.cancel()
      return
    }
    let timer = Task { [weak self] in
      try? await Task.sleep(for: Self.connectionLifetime)
      guard !Task.isCancelled else { return }
      self?.dropConnection(connection)
    }
    connection.start(queue: queue)
    readHeader(connection: connection, buffer: Data(), timer: timer)
  }

  private func dropConnection(_ connection: NWConnection) {
    let id = ObjectIdentifier(connection)
    _ = state.withLock { $0.connections.removeValue(forKey: id) }
    connection.cancel()
  }

  private func readHeader(connection: NWConnection, buffer: Data, timer: Task<Void, Never>) {
    let remaining = Self.maxHeaderBytes - buffer.count
    guard remaining > 0 else {
      timer.cancel()
      sendResponse(connection: connection, status: "400 Bad Request", body: nil)
      return
    }
    connection.receive(minimumIncompleteLength: 1, maximumLength: remaining) {
      [weak self] data, _, isComplete, error in
      guard let self else {
        timer.cancel()
        connection.cancel()
        return
      }
      if error != nil {
        timer.cancel()
        self.dropConnection(connection)
        return
      }
      var next = buffer
      if let data { next.append(data) }
      if let headerEnd = next.range(of: Data("\r\n\r\n".utf8)) {
        timer.cancel()
        self.processHeader(next.subdata(in: 0..<headerEnd.lowerBound), on: connection)
        return
      }
      if next.count >= Self.maxHeaderBytes || isComplete {
        timer.cancel()
        self.sendResponse(connection: connection, status: "400 Bad Request", body: nil)
        return
      }
      self.readHeader(connection: connection, buffer: next, timer: timer)
    }
  }

  private func processHeader(_ headerData: Data, on connection: NWConnection) {
    guard let headerText = String(data: headerData, encoding: .utf8),
      let query = Self.validateRequest(
        headerText: headerText, expectedHost: expectedHost, expectedState: expectedState
      )
    else {
      sendResponse(connection: connection, status: "400 Bad Request", body: nil)
      return
    }

    let parsed: Result<ChatGPTLoopbackResult, Error>
    do {
      parsed = .success(try Self.parseCallback(query: query, requestedClientId: requestedClientId))
    } catch {
      parsed = .failure(error)
    }

    let listenerToStop = state.withLock { st -> NWListener? in
      guard st.finishedResult == nil else { return nil }
      st.finishedResult = parsed
      st.closed = true
      let l = st.listener
      st.listener = nil
      return l
    }
    listenerToStop?.cancel()
    sendResponse(connection: connection, status: "200 OK", body: Self.successHTML) { [weak self] in
      self?.finish(with: parsed)
    }
  }

  private func sendResponse(
    connection: NWConnection, status: String, body: String?, onSent: (@Sendable () -> Void)? = nil
  ) {
    let bodyData = body.map { Data($0.utf8) } ?? Data()
    var lines = [
      "HTTP/1.1 \(status)",
      "Cache-Control: no-store",
      "Content-Security-Policy: default-src 'none'",
      "Referrer-Policy: no-referrer",
      "Connection: close",
      "Content-Length: \(bodyData.count)",
    ]
    if body != nil { lines.append("Content-Type: text/html; charset=utf-8") }
    var response = Data((lines.joined(separator: "\r\n") + "\r\n\r\n").utf8)
    response.append(bodyData)
    connection.send(
      content: response,
      completion: .contentProcessed { [weak self] _ in
        self?.dropConnection(connection)
        onSent?()
      }
    )
  }

  internal static func validateRequest(
    headerText: String, expectedHost: String, expectedState: String
  ) -> [String: String]? {
    let lines = headerText.components(separatedBy: "\r\n")
    guard let requestLine = lines.first else { return nil }
    let parts = requestLine.split(separator: " ", omittingEmptySubsequences: false)
    guard parts.count == 3, parts[0] == "GET", parts[2].hasPrefix("HTTP/1.") else { return nil }

    let target = String(parts[1])
    guard target.hasPrefix("\(callbackPath)?"),
      let components = URLComponents(string: "http://\(expectedHost)\(target)"),
      components.path == callbackPath,
      let items = components.queryItems
    else { return nil }

    var hostValues: [String] = []
    for line in lines.dropFirst() {
      guard let colon = line.firstIndex(of: ":") else { return nil }
      let name = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
      let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
      if name == "host" { hostValues.append(value) }
    }
    guard hostValues.count == 1, hostValues[0] == expectedHost else { return nil }

    var query: [String: String] = [:]
    for item in items {
      if query[item.name] != nil { return nil }
      query[item.name] = item.value ?? ""
    }
    guard query["state"] == expectedState else { return nil }
    return query
  }

  private static func parseCallback(
    query: [String: String], requestedClientId: String?
  ) throws -> ChatGPTLoopbackResult {
    if let err = query["error"] {
      throw err == "access_denied" ? ChatGPTAuthError.consent : ChatGPTAuthError.auth
    }
    guard let code = query["code"], !code.isEmpty else { throw ChatGPTAuthError.auth }
    let issued = query["client_id"].flatMap { $0.isEmpty ? nil : $0 } ?? requestedClientId
    guard let issued, !issued.isEmpty, issued != ChatGPTOAuth.registrationClientId,
      requestedClientId == nil || issued == requestedClientId
    else { throw ChatGPTAuthError.auth }
    return ChatGPTLoopbackResult(code: code, clientId: issued)
  }
}
