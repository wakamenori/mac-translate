import CFNetwork
import Foundation
import Network
import Security
import Synchronization
import Testing

@testable import YakusuCore

@Suite("ChatGPT OAuth, AuthStore, SocketPool, and Responses Transport")
struct ChatGPTTransportTests {

  // MARK: - Loopback Server Tests

  @Test(
    "Loopback rejects bad path, duplicate query, wrong state/host without aborting, then accepts valid callback"
  )
  func loopbackValidationAndAcceptance() async throws {
    let server = try await ChatGPTLoopbackServer.start(
      state: "expected-state-123",
      requestedClientId: nil,
      timeout: .seconds(10)
    )
    defer { server.close() }

    let waitTask = Task { try await server.waitForCallback() }

    // 1. Bad path -> 400
    let badPath = try await sendRawHTTP(
      port: server.port,
      request:
        "GET /other?state=expected-state-123&code=c1&client_id=cid-1 HTTP/1.1\r\nHost: 127.0.0.1:\(server.port)\r\n\r\n"
    )
    #expect(badPath.hasPrefix("HTTP/1.1 400"))

    // 2. Wrong Host header -> 400
    let badHost = try await sendRawHTTP(
      port: server.port,
      request:
        "GET /auth/callback?state=expected-state-123&code=c1&client_id=cid-1 HTTP/1.1\r\nHost: evil.example:1234\r\n\r\n"
    )
    #expect(badHost.hasPrefix("HTTP/1.1 400"))

    // 3. Duplicate query parameter -> 400
    let dupQuery = try await sendRawHTTP(
      port: server.port,
      request:
        "GET /auth/callback?state=expected-state-123&code=c1&code=c2&client_id=cid-1 HTTP/1.1\r\nHost: 127.0.0.1:\(server.port)\r\n\r\n"
    )
    #expect(dupQuery.hasPrefix("HTTP/1.1 400"))

    // 4. Wrong state -> 400
    let badState = try await sendRawHTTP(
      port: server.port,
      request:
        "GET /auth/callback?state=wrong-state&code=c1&client_id=cid-1 HTTP/1.1\r\nHost: 127.0.0.1:\(server.port)\r\n\r\n"
    )
    #expect(badState.hasPrefix("HTTP/1.1 400"))

    // 5. Valid callback -> 200 and resolves waitForCallback()
    let valid = try await sendRawHTTP(
      port: server.port,
      request:
        "GET /auth/callback?state=expected-state-123&code=good-code&client_id=client-xyz HTTP/1.1\r\nHost: 127.0.0.1:\(server.port)\r\n\r\n"
    )
    #expect(valid.hasPrefix("HTTP/1.1 200"))

    let result = try await waitTask.value
    #expect(result == ChatGPTLoopbackResult(code: "good-code", clientId: "client-xyz"))
  }

  // MARK: - AuthStore Concurrent Refresh & Sign-Out Non-Resurrection

  @Test("AuthStore deduplicates concurrent refreshes into a single network call")
  func authStoreConcurrentRefreshDedup() async throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    let secrets = InMemorySecretStore()
    let refreshCount = Mutex<Int>(0)
    let gate = AsyncGate()

    let transport = ClosureHTTPDataTransport { req in
      if req.url?.absoluteString == ChatGPTOAuth.tokenEndpoint {
        refreshCount.withLock { $0 += 1 }
        await gate.wait()
        let json = """
          {"access_token":"fresh-token","refresh_token":"r2","token_type":"Bearer","expires_in":3600}
          """
        return HTTPDataResponse(statusCode: 200, data: Data(json.utf8))
      }
      return HTTPDataResponse(statusCode: 404, data: Data())
    }

    let now = Date(timeIntervalSince1970: 1_800_000_000)
    try seedExpiringAccount(dir: dir, secrets: secrets, id: "acc-1", now: now)

    let oauth = ChatGPTOAuth(transport: transport, now: { now }, revocationDelays: [.zero])
    let store = ChatGPTAuthStore(directory: dir, secrets: secrets, oauth: oauth, now: { now })

    async let t1 = store.validAccessToken(accountId: "acc-1")
    async let t2 = store.validAccessToken(accountId: "acc-1")

    // Give both tasks a moment to coalesce on the single in-flight refresh task
    try await Task.sleep(for: .milliseconds(50))
    await gate.open()

    let (token1, token2) = try await (t1, t2)
    #expect(token1 == "fresh-token")
    #expect(token2 == "fresh-token")
    #expect(refreshCount.withLock { $0 } == 1)

    // Verify native index file exists and legacy file was never touched
    #expect(
      FileManager.default.fileExists(
        atPath: dir.appendingPathComponent("chatgpt-native-accounts.json").path
      )
    )
    #expect(
      !FileManager.default.fileExists(
        atPath: dir.appendingPathComponent("chatgpt-accounts.json").path
      )
    )
  }

  @Test("AuthStore sign-out during in-flight refresh prevents token resurrection")
  func authStoreSignOutPreventsResurrection() async throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    let secrets = InMemorySecretStore()
    let refreshStarted = AsyncGate()
    let allowRefreshFinish = AsyncGate()

    let transport = ClosureHTTPDataTransport { req in
      switch req.url?.absoluteString {
      case ChatGPTOAuth.tokenEndpoint:
        await refreshStarted.open()
        await allowRefreshFinish.wait()
        let json = """
          {"access_token":"zombie-token","refresh_token":"r-zombie","token_type":"Bearer","expires_in":3600}
          """
        return HTTPDataResponse(statusCode: 200, data: Data(json.utf8))
      case ChatGPTOAuth.metadataEndpoint:
        let json = """
          {"issuer":"https://auth.openai.com","jwks_uri":"https://auth.openai.com/jwks","revocation_endpoint":"https://auth.openai.com/revoke"}
          """
        return HTTPDataResponse(statusCode: 200, data: Data(json.utf8))
      case "https://auth.openai.com/revoke":
        return HTTPDataResponse(statusCode: 200, data: Data())
      default:
        return HTTPDataResponse(statusCode: 404, data: Data())
      }
    }

    let now = Date(timeIntervalSince1970: 1_800_000_000)
    try seedExpiringAccount(dir: dir, secrets: secrets, id: "acc-1", now: now)

    let oauth = ChatGPTOAuth(transport: transport, now: { now }, revocationDelays: [.zero])
    let store = ChatGPTAuthStore(directory: dir, secrets: secrets, oauth: oauth, now: { now })

    let refreshTask = Task { try await store.validAccessToken(accountId: "acc-1") }
    await refreshStarted.wait()

    let revocation = try await store.signOut(accountId: "acc-1")
    #expect(revocation == .confirmed)

    await allowRefreshFinish.open()

    await #expect(throws: ChatGPTAuthError.auth) {
      _ = try await refreshTask.value
    }

    let accounts = try await store.accounts()
    #expect(accounts.first?.status == .signedOut)

    await #expect(throws: ChatGPTAuthError.auth) {
      _ = try await store.validAccessToken(accountId: "acc-1")
    }
  }

  @Test("AuthStore sign-out persists signed-out state BEFORE remote revocation finishes")
  func authStoreSignOutPersistsBeforeRevocation() async throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    let secrets = InMemorySecretStore()
    let revokeStarted = AsyncGate()
    let allowRevokeFinish = AsyncGate()

    let transport = ClosureHTTPDataTransport { req in
      switch req.url?.absoluteString {
      case ChatGPTOAuth.metadataEndpoint:
        let json = """
          {"issuer":"https://auth.openai.com","jwks_uri":"https://auth.openai.com/jwks","revocation_endpoint":"https://auth.openai.com/revoke"}
          """
        return HTTPDataResponse(statusCode: 200, data: Data(json.utf8))
      case "https://auth.openai.com/revoke":
        await revokeStarted.open()
        await allowRevokeFinish.wait()
        return HTTPDataResponse(statusCode: 500, data: Data())
      default:
        return HTTPDataResponse(statusCode: 404, data: Data())
      }
    }

    let now = Date(timeIntervalSince1970: 1_800_000_000)
    try seedExpiringAccount(dir: dir, secrets: secrets, id: "acc-1", now: now)

    let oauth = ChatGPTOAuth(transport: transport, now: { now }, revocationDelays: [.zero])
    let store = ChatGPTAuthStore(directory: dir, secrets: secrets, oauth: oauth, now: { now })

    let signOutTask = Task { try await store.signOut(accountId: "acc-1") }
    await revokeStarted.wait()

    // While remote revocation is still suspended, SecretStore & index must already reflect .signedOut
    guard
      case .found(let raw) = secrets.lookup(
        account: ChatGPTAuthStore.secretAccountKey(for: "acc-1"))
    else {
      Issue.record("Expected persisted secret for acc-1")
      return
    }
    let persisted = try JSONDecoder().decode(ChatGPTRegistrationSecret.self, from: Data(raw.utf8))
    if case .signedOut = persisted.credentials {
      // Expected
    } else {
      Issue.record("Expected .signedOut credentials persisted before remote revocation finishes")
    }

    // A fresh store reading from disk/Keychain must also see .signedOut immediately
    let reopened = ChatGPTAuthStore(directory: dir, secrets: secrets, oauth: oauth, now: { now })
    #expect(try await reopened.accounts().first?.status == .signedOut)

    await allowRevokeFinish.open()
    let revocation = try await signOutTask.value
    #expect(revocation == .unconfirmed)
  }

  @Test("AuthStore deleting an account during in-flight re-auth does NOT resurrect it")
  func authStoreDeleteDuringReauthDoesNotResurrect() async throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    let secrets = InMemorySecretStore()
    let now = Date(timeIntervalSince1970: 1_800_000_000)

    // Seed a signed-out account so removeRegistration can delete it while re-auth is in-flight
    let index = ChatGPTAccountIndex(
      version: 1,
      hostId: "urn:uuid:test-host",
      accounts: [ChatGPTAccountIndex.Item(id: "acc-1", label: "user@example.com")]
    )
    try AtomicFileWriter.writePrivate(
      try JSONEncoder().encode(index),
      to: dir.appendingPathComponent(ChatGPTAuthStore.indexFileName)
    )
    let reg = ChatGPTRegistrationSecret(
      id: "acc-1",
      clientId: "client-1",
      subject: "sub-1",
      email: "user@example.com",
      label: "user@example.com",
      credentials: .signedOut
    )
    try secrets.set(
      String(decoding: try JSONEncoder().encode(reg), as: UTF8.self),
      account: ChatGPTAuthStore.secretAccountKey(for: "acc-1")
    )

    let signer = try makeTestRSASigner(kid: "reauth-k1")
    let jwksJSON = """
      {"keys":[{"kty":"RSA","kid":"\(signer.kid)","alg":"RS256","use":"sig","n":"\(signer.n)","e":"\(signer.e)"}]}
      """
    let jwksData = Data(jwksJSON.utf8)
    let capturedNonce = Mutex<String>("")

    let transport = ClosureHTTPDataTransport { req in
      switch req.url?.absoluteString {
      case ChatGPTOAuth.metadataEndpoint:
        let json = """
          {"issuer":"https://auth.openai.com","jwks_uri":"https://auth.openai.com/jwks","revocation_endpoint":"https://auth.openai.com/revoke"}
          """
        return HTTPDataResponse(statusCode: 200, data: Data(json.utf8))
      case "https://auth.openai.com/jwks":
        return HTTPDataResponse(statusCode: 200, data: jwksData)
      case ChatGPTOAuth.tokenEndpoint:
        let nonce = capturedNonce.withLock { $0 }
        let idToken = try signer.signJWT(
          subject: "sub-1",
          audience: "client-1",
          nonce: nonce,
          now: now
        )
        let json = """
          {"access_token":"new-tok","refresh_token":"new-ref","id_token":"\(idToken)","token_type":"Bearer","scope":"openid profile email offline_access api.connectors.read","expires_in":3600}
          """
        return HTTPDataResponse(statusCode: 200, data: Data(json.utf8))
      default:
        return HTTPDataResponse(statusCode: 404, data: Data())
      }
    }

    let oauth = ChatGPTOAuth(transport: transport, now: { now }, revocationDelays: [.zero])
    let store = ChatGPTAuthStore(directory: dir, secrets: secrets, oauth: oauth, now: { now })

    await #expect(throws: ChatGPTAuthError.cancelled) {
      _ = try await store.signIn(accountId: "acc-1", timeout: .seconds(10)) { authURL in
        let components = try #require(URLComponents(url: authURL, resolvingAgainstBaseURL: false))
        let items = components.queryItems ?? []
        let state = try #require(items.first(where: { $0.name == "state" })?.value)
        let nonce = try #require(items.first(where: { $0.name == "nonce" })?.value)
        let redirect = try #require(items.first(where: { $0.name == "redirect_uri" })?.value)
        let port = try #require(URLComponents(string: redirect)?.port)
        capturedNonce.withLock { $0 = nonce }

        // Delete the account while browser re-auth is in-flight
        try await store.removeRegistration(accountId: "acc-1")

        let callbackResp = try await sendRawHTTP(
          port: UInt16(port),
          request:
            "GET /auth/callback?state=\(state)&code=reauth-code&client_id=client-1 HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\n\r\n"
        )
        #expect(callbackResp.hasPrefix("HTTP/1.1 200"))
      }
    }

    #expect(try await store.accounts().isEmpty)
    #expect(secrets.lookup(account: ChatGPTAuthStore.secretAccountKey(for: "acc-1")) == .missing)
  }

  // MARK: - Responses API SSE & Error Handling Tests

  @Test("ChatGPTTransport streams Responses API SSE deltas and marks hooks")
  func transportSSEStreaming() async throws {
    let sseBody =
      [
        #"data: {"type":"response.output_text.delta","delta":"こんにちは"}"#,
        "",
        #"data: {"type":"response.output_text.delta","delta":"世界"}"#,
        "",
        #"data: {"type":"response.completed","response":{"status":"completed"}}"#,
        "",
        "",
      ].joined(separator: "\n")

    let http = MockStreamTransport(statusCode: 200, chunks: [Data(sseBody.utf8)])
    let transport = ChatGPTTransport(
      selection: { ChatGPTSelection(accountId: "acc-1", model: "gpt-5.4-mini") },
      tokenProvider: { _ in "tok-1" },
      httpTransport: http,
      isDirectRoute: { false }
    )

    let collectedText = Mutex<String>("")
    let marks = Mutex<[ProviderMarkEvent]>([])
    let hooks = ProviderHooks(
      meta: { _ in },
      text: { delta in collectedText.withLock { $0 += delta } },
      mark: { event, _ in marks.withLock { $0.append(event) } }
    )

    try await transport.translate(
      TranslationInput(input: "Hello world", system: "Translate", hooks: hooks)
    )

    #expect(collectedText.withLock { $0 } == "こんにちは世界")
    #expect(marks.withLock { $0 } == [.requestSent, .responseHeaders, .firstToken])
    #expect(http.callCount == 1)
  }

  @Test("ChatGPTTransport maps refusal and failed stream events to ProviderError")
  func transportRefusalAndFailedErrors() async throws {
    let refusalSSE = "data: {\"type\":\"response.refusal.delta\"}\n\n"
    let refusalTransport = ChatGPTTransport(
      selection: { ChatGPTSelection(accountId: "acc-1", model: "gpt-5.4-mini") },
      tokenProvider: { _ in "tok-1" },
      httpTransport: MockStreamTransport(statusCode: 200, chunks: [Data(refusalSSE.utf8)]),
      isDirectRoute: { false }
    )
    let noopHooks = ProviderHooks(meta: { _ in }, text: { _ in })

    await #expect(throws: ProviderError.refused) {
      try await refusalTransport.translate(
        TranslationInput(input: "hi", system: "sys", hooks: noopHooks)
      )
    }

    let failedSSE =
      "data: {\"type\":\"response.failed\",\"response\":{\"error\":{\"code\":\"server_err\"}}}\n\n"
    let failedTransport = ChatGPTTransport(
      selection: { ChatGPTSelection(accountId: "acc-1", model: "gpt-5.4-mini") },
      tokenProvider: { _ in "tok-1" },
      httpTransport: MockStreamTransport(statusCode: 200, chunks: [Data(failedSSE.utf8)]),
      isDirectRoute: { false }
    )

    await #expect(throws: ProviderError.api(status: 200)) {
      try await failedTransport.translate(
        TranslationInput(input: "hi", system: "sys", hooks: noopHooks)
      )
    }
  }

  // MARK: - WebSocket Pre-Send vs Post-Send Commit Boundary

  @Test("Pre-send WebSocket handshake failure falls back to HTTP/SSE")
  func socketPreSendFallbackToHTTP() async throws {
    let pool = ChatGPTSocketPool(factory: { _, _ in
      throw ProviderError.network
    })
    let sseBody =
      [
        #"data: {"type":"response.output_text.delta","delta":"OK"}"#,
        "",
        #"data: {"type":"response.completed","response":{"status":"completed"}}"#,
        "",
        "",
      ].joined(separator: "\n")
    let http = MockStreamTransport(statusCode: 200, chunks: [Data(sseBody.utf8)])

    let transport = ChatGPTTransport(
      selection: { ChatGPTSelection(accountId: "acc-1", model: ChatGPTTransport.socketModel) },
      tokenProvider: { _ in "tok-1" },
      httpTransport: http,
      socketPool: pool,
      isDirectRoute: { true }
    )

    let text = Mutex<String>("")
    let hooks = ProviderHooks(meta: { _ in }, text: { delta in text.withLock { $0 += delta } })
    try await transport.translate(TranslationInput(input: "hi", system: "sys", hooks: hooks))

    #expect(text.withLock { $0 } == "OK")
    #expect(http.callCount == 1)
  }

  @Test("Post-send WebSocket failure NEVER falls back to HTTP (zero duplicate billable retries)")
  func socketPostSendNeverFallsBack() async throws {
    let fakeSocket = FakeWebSocketConnection(
      sendBehavior: .succeed,
      receiveBehavior: .fail(ProviderError.network)
    )
    let pool = ChatGPTSocketPool(factory: { _, _ in fakeSocket })
    let http = MockStreamTransport(statusCode: 200, chunks: [])

    let transport = ChatGPTTransport(
      selection: { ChatGPTSelection(accountId: "acc-1", model: ChatGPTTransport.socketModel) },
      tokenProvider: { _ in "tok-1" },
      httpTransport: http,
      socketPool: pool,
      isDirectRoute: { true }
    )

    let noopHooks = ProviderHooks(meta: { _ in }, text: { _ in })
    await #expect(throws: ProviderError.network) {
      try await transport.translate(TranslationInput(input: "hi", system: "sys", hooks: noopHooks))
    }

    #expect(fakeSocket.sendCount == 1)
    #expect(fakeSocket.closedCount == 1)
    #expect(http.callCount == 0)
  }

  @Test("ProxyDetector conservatively detects direct vs proxied routes")
  func proxyDetectorChecksAllProxyFlags() {
    #expect(ProxyDetector.isDirectRoute(settings: nil) == false)
    #expect(ProxyDetector.isDirectRoute(settings: [:]) == true)
    #expect(
      ProxyDetector.isDirectRoute(settings: [kCFNetworkProxiesHTTPEnable as String: 1]) == false
    )
    #expect(
      ProxyDetector.isDirectRoute(settings: [kCFNetworkProxiesHTTPSEnable as String: 1]) == false
    )
    #expect(
      ProxyDetector.isDirectRoute(settings: [kCFNetworkProxiesSOCKSEnable as String: 1]) == false
    )
    #expect(
      ProxyDetector.isDirectRoute(settings: [kCFNetworkProxiesProxyAutoConfigEnable as String: 1])
        == false
    )
    #expect(
      ProxyDetector.isDirectRoute(settings: [kCFNetworkProxiesHTTPEnable as String: 0]) == true
    )
  }
}

// MARK: - Test Helpers

private actor AsyncGate {
  private var isOpen = false
  private var waiters: [CheckedContinuation<Void, Never>] = []

  func wait() async {
    if isOpen { return }
    await withCheckedContinuation { waiters.append($0) }
  }

  func open() {
    isOpen = true
    let pending = waiters
    waiters.removeAll()
    for waiter in pending { waiter.resume() }
  }
}

private final class MockStreamTransport: HTTPStreamTransport, Sendable {
  private let statusCode: Int
  private let chunks: [Data]
  private let calls = Mutex<Int>(0)

  init(statusCode: Int, chunks: [Data]) {
    self.statusCode = statusCode
    self.chunks = chunks
  }

  var callCount: Int { calls.withLock { $0 } }

  func send(
    _ request: URLRequest
  ) async throws -> (statusCode: Int, stream: AsyncThrowingStream<Data, Error>) {
    calls.withLock { $0 += 1 }
    let chunks = self.chunks
    let stream = AsyncThrowingStream<Data, Error> { continuation in
      for chunk in chunks { continuation.yield(chunk) }
      continuation.finish()
    }
    return (statusCode, stream)
  }
}

private final class FakeWebSocketConnection: WebSocketConnection, Sendable {
  enum SendBehavior: Sendable {
    case succeed
    case fail(Error)
  }
  enum ReceiveBehavior: Sendable {
    case messages([String])
    case fail(Error)
  }

  private let sendBehavior: SendBehavior
  private let receiveBehavior: ReceiveBehavior
  private let state = Mutex<(sends: Int, receives: Int, closes: Int)>((0, 0, 0))

  init(sendBehavior: SendBehavior, receiveBehavior: ReceiveBehavior) {
    self.sendBehavior = sendBehavior
    self.receiveBehavior = receiveBehavior
  }

  var sendCount: Int { state.withLock { $0.sends } }
  var closedCount: Int { state.withLock { $0.closes } }

  func sendText(_ text: String) async throws {
    state.withLock { $0.sends += 1 }
    if case .fail(let err) = sendBehavior { throw err }
  }

  func receiveText() async throws -> String {
    let idx = state.withLock { st -> Int in
      let current = st.receives
      st.receives += 1
      return current
    }
    switch receiveBehavior {
    case .fail(let err): throw err
    case .messages(let list):
      guard idx < list.count else { throw ProviderError.network }
      return list[idx]
    }
  }

  func sendPing() async throws {}

  func close() {
    state.withLock { $0.closes += 1 }
  }
}

private func makeTempDir() throws -> URL {
  let dir = FileManager.default.temporaryDirectory
    .appendingPathComponent("yakusu-chatgpt-tests-\(UUID().uuidString)")
  try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
  return dir
}

private func seedExpiringAccount(
  dir: URL,
  secrets: InMemorySecretStore,
  id: String,
  now: Date
) throws {
  let index = ChatGPTAccountIndex(
    version: 1,
    hostId: "urn:uuid:test-host",
    accounts: [ChatGPTAccountIndex.Item(id: id, label: "user@example.com")]
  )
  try AtomicFileWriter.writePrivate(
    try JSONEncoder().encode(index),
    to: dir.appendingPathComponent(ChatGPTAuthStore.indexFileName)
  )
  let session = ChatGPTSession(
    accessToken: "stale-token",
    refreshToken: "r1",
    scopes: ChatGPTOAuth.planScopes,
    expiresAt: now.addingTimeInterval(30)  // inside 60s refresh margin
  )
  let reg = ChatGPTRegistrationSecret(
    id: id,
    clientId: "client-1",
    subject: "sub-1",
    email: "user@example.com",
    label: "user@example.com",
    credentials: .active(idToken: "id-1", session: session)
  )
  let raw = String(decoding: try JSONEncoder().encode(reg), as: UTF8.self)
  try secrets.set(raw, account: ChatGPTAuthStore.secretAccountKey(for: id))
}

private func sendRawHTTP(port: UInt16, request: String) async throws -> String {
  let conn = NWConnection(
    host: .ipv4(.loopback),
    port: NWEndpoint.Port(rawValue: port)!,
    using: .tcp
  )
  let queue = DispatchQueue(label: "test.loopback.client")
  return try await withCheckedThrowingContinuation { continuation in
    let box = Mutex<CheckedContinuation<String, Error>?>(continuation)
    let finish: @Sendable (Result<String, Error>) -> Void = { result in
      let cont = box.withLock { c -> CheckedContinuation<String, Error>? in
        let cur = c
        c = nil
        return cur
      }
      conn.cancel()
      cont?.resume(with: result)
    }

    conn.stateUpdateHandler = { state in
      switch state {
      case .ready:
        conn.send(
          content: Data(request.utf8),
          completion: .contentProcessed { err in
            if let err {
              finish(.failure(err))
              return
            }
            conn.receive(minimumIncompleteLength: 1, maximumLength: 4096) { data, _, _, recvErr in
              if let recvErr {
                finish(.failure(recvErr))
              } else {
                finish(.success(String(decoding: data ?? Data(), as: UTF8.self)))
              }
            }
          }
        )
      case .failed(let err):
        finish(.failure(err))
      default:
        break
      }
    }
    conn.start(queue: queue)
  }
}

private struct TestRSASigner: Sendable {
  let kid: String
  let n: String
  let e: String
  private let privateKeyDER: Data

  init(kid: String, n: String, e: String, privateKeyDER: Data) {
    self.kid = kid
    self.n = n
    self.e = e
    self.privateKeyDER = privateKeyDER
  }

  func signJWT(subject: String, audience: String, nonce: String, now: Date) throws -> String {
    let attrs: [CFString: Any] = [
      kSecAttrKeyType: kSecAttrKeyTypeRSA,
      kSecAttrKeyClass: kSecAttrKeyClassPrivate,
    ]
    var error: Unmanaged<CFError>?
    guard
      let key = SecKeyCreateWithData(privateKeyDER as CFData, attrs as CFDictionary, &error)
    else {
      throw ChatGPTAuthError.auth
    }
    let header = #"{"alg":"RS256","kid":"\#(kid)","typ":"JWT"}"#
    let iat = Int(now.timeIntervalSince1970) - 10
    let exp = Int(now.timeIntervalSince1970) + 3600
    let payload =
      #"{"sub":"\#(subject)","iss":"https://auth.openai.com","aud":"\#(audience)","azp":"\#(audience)","email":"user@example.com","iat":\#(iat),"exp":\#(exp),"nonce":"\#(nonce)"}"#
    let signingInput =
      "\(JWKSVerifier.base64URLEncode(Data(header.utf8))).\(JWKSVerifier.base64URLEncode(Data(payload.utf8)))"
    guard
      let sig = SecKeyCreateSignature(
        key,
        .rsaSignatureMessagePKCS1v15SHA256,
        Data(signingInput.utf8) as CFData,
        &error
      ) as Data?
    else {
      throw ChatGPTAuthError.auth
    }
    return "\(signingInput).\(JWKSVerifier.base64URLEncode(sig))"
  }
}

private func makeTestRSASigner(kid: String) throws -> TestRSASigner {
  let attrs: [CFString: Any] = [
    kSecAttrKeyType: kSecAttrKeyTypeRSA,
    kSecAttrKeySizeInBits: 2048,
  ]
  var error: Unmanaged<CFError>?
  let privateKey = try #require(SecKeyCreateRandomKey(attrs as CFDictionary, &error))
  let privDER = try #require(SecKeyCopyExternalRepresentation(privateKey, &error) as Data?)
  let publicKey = try #require(SecKeyCopyPublicKey(privateKey))
  let pubDER = try #require(SecKeyCopyExternalRepresentation(publicKey, &error) as Data?)

  var idx = pubDER.startIndex
  func readLen() -> Int {
    let first = pubDER[idx]
    idx += 1
    if first < 0x80 { return Int(first) }
    let count = Int(first & 0x7f)
    var len = 0
    for _ in 0..<count {
      len = (len << 8) | Int(pubDER[idx])
      idx += 1
    }
    return len
  }
  func readInt() -> Data {
    idx += 1  // skip 0x02 tag
    let len = readLen()
    let slice = pubDER[idx..<(idx + len)]
    idx += len
    return Data(slice.drop(while: { $0 == 0 }))
  }
  idx += 1  // skip 0x30 tag
  _ = readLen()
  let n = readInt()
  let e = readInt()
  return TestRSASigner(
    kid: kid,
    n: JWKSVerifier.base64URLEncode(n),
    e: JWKSVerifier.base64URLEncode(e),
    privateKeyDER: privDER
  )
}
