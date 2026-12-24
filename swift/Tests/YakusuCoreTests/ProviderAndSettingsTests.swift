import Foundation
import Security
import Testing

@testable import YakusuCore

// MARK: - Test Helpers

private final class LockedBox<Value>: @unchecked Sendable {
  private let lock = NSLock()
  private var value: Value

  init(_ value: Value) {
    self.value = value
  }

  func withLock<T>(_ body: (inout Value) -> T) -> T {
    lock.lock()
    defer { lock.unlock() }
    return body(&value)
  }

  var current: Value {
    lock.lock()
    defer { lock.unlock() }
    return value
  }
}

private struct MockTransport: HTTPStreamTransport {
  let handler:
    @Sendable (URLRequest) async throws -> (
      statusCode: Int, stream: AsyncThrowingStream<Data, Error>
    )

  func send(
    _ request: URLRequest
  ) async throws -> (statusCode: Int, stream: AsyncThrowingStream<Data, Error>) {
    try await handler(request)
  }
}

private func makeStream(_ chunks: [Data], errorAfter: Error? = nil) -> AsyncThrowingStream<
  Data, Error
> {
  AsyncThrowingStream { continuation in
    for chunk in chunks {
      continuation.yield(chunk)
    }
    if let errorAfter {
      continuation.finish(throwing: errorAfter)
    } else {
      continuation.finish()
    }
  }
}

private func sseData(_ payload: String) -> Data {
  Data("data: \(payload)\n\n".utf8)
}

private func sseContent(_ content: String) -> Data {
  let encoded = try! JSONSerialization.data(withJSONObject: [
    "choices": [["delta": ["content": content]]]
  ])
  let json = String(decoding: encoded, as: UTF8.self)
  return sseData(json)
}

// MARK: - ProviderService Tests

@Suite("ProviderService")
struct ProviderServiceTests {
  @Test("Streams OpenAI response with correct payload and handles split UTF-8 chunks")
  func streamsOpenAIAndSplitUTF8() async throws {
    let capturedRequests = LockedBox<[URLRequest]>([])
    let transport = MockTransport { request in
      capturedRequests.withLock { $0.append(request) }
      // Split a multi-byte Japanese UTF-8 sequence across two Data chunks.
      let fullChunk = sseContent("こんにちは世界")
      let splitAt = fullChunk.count - 5
      let part1 = Data(fullChunk[..<splitAt])
      let part2 = Data(fullChunk[splitAt...])
      return (200, makeStream([part1, part2, sseData("[DONE]")]))
    }

    let service = ProviderService(
      keyProvider: { provider in provider == .openai ? "sk-test-openai" : "gsk-test-groq" },
      transport: transport
    )

    let metas = LockedBox<[ProviderMeta]>([])
    let texts = LockedBox<[String]>([])
    let marks = LockedBox<[ProviderMarkEvent]>([])

    try await service.translate(
      input: "[s1] Hello world",
      system: "Translate",
      hooks: ProviderHooks(
        meta: { meta in metas.withLock { $0.append(meta) } },
        text: { text in texts.withLock { $0.append(text) } },
        mark: { event, _ in marks.withLock { $0.append(event) } }
      )
    )

    #expect(metas.current == [ProviderMeta(model: "gpt-6-luna", fallback: false)])
    #expect(texts.current.joined() == "こんにちは世界")
    #expect(marks.current == [.requestSent, .responseHeaders, .firstToken])

    let req = try #require(capturedRequests.current.first)
    #expect(req.url?.absoluteString == "https://api.openai.com/v1/chat/completions")
    #expect(req.value(forHTTPHeaderField: "Authorization") == "Bearer sk-test-openai")
    let httpBody = try #require(req.httpBody)
    let body = try #require(
      try JSONSerialization.jsonObject(with: httpBody) as? [String: Any]
    )
    #expect(body["model"] as? String == "gpt-6-luna")
    #expect(body["reasoning_effort"] as? String == "none")
    #expect(body["stream"] as? Bool == true)
    #expect(body["max_completion_tokens"] as? Int == 65_536)
  }

  @Test("Falls back from OpenAI 429 to Groq before any token is emitted")
  func fallsBackOnOpenAI429() async throws {
    let urls = LockedBox<[String]>([])
    let groqBodyBox = LockedBox<[String: Any]?>(nil)

    let transport = MockTransport { request in
      let urlString = request.url?.absoluteString ?? ""
      urls.withLock { $0.append(urlString) }
      if urlString.contains("api.openai.com") {
        return (429, makeStream([]))
      }
      if let body = request.httpBody,
        let json = try? JSONSerialization.jsonObject(with: body) as? [String: Any]
      {
        groqBodyBox.withLock { $0 = json }
      }
      return (200, makeStream([sseContent("[s1] フォールバック成功"), sseData("[DONE]")]))
    }

    let service = ProviderService(
      keyProvider: { provider in provider == .openai ? "sk-openai" : "gsk-groq" },
      transport: transport
    )

    let metas = LockedBox<[ProviderMeta]>([])
    let texts = LockedBox<[String]>([])

    try await service.translate(
      input: "[s1] Fallback test",
      system: "Translate",
      hooks: ProviderHooks(
        meta: { meta in metas.withLock { $0.append(meta) } },
        text: { text in texts.withLock { $0.append(text) } }
      )
    )

    #expect(urls.current.count == 2)
    #expect(urls.current[0] == "https://api.openai.com/v1/chat/completions")
    #expect(urls.current[1] == "https://api.groq.com/openai/v1/chat/completions")
    #expect(
      metas.current == [
        ProviderMeta(model: "gpt-6-luna", fallback: false),
        ProviderMeta(model: "openai/gpt-oss-120b", fallback: true),
      ]
    )
    #expect(texts.current.joined() == "[s1] フォールバック成功")

    let groqBody = try #require(groqBodyBox.current)
    #expect(groqBody["model"] as? String == "openai/gpt-oss-120b")
    #expect(groqBody["reasoning_effort"] as? String == "low")
    #expect(groqBody["include_reasoning"] as? Bool == false)
  }

  @Test("Does NOT fall back after the first token has been emitted")
  func noFallbackAfterFirstToken() async {
    let requestCount = LockedBox(0)
    let transport = MockTransport { _ in
      requestCount.withLock { $0 += 1 }
      return (
        200,
        makeStream(
          [sseContent("partial token")],
          errorAfter: URLError(.networkConnectionLost)
        )
      )
    }

    let service = ProviderService(
      keyProvider: { _ in "key" },
      transport: transport
    )

    let texts = LockedBox<[String]>([])
    await #expect(throws: ProviderError.network) {
      try await service.translate(
        input: "hello",
        system: "sys",
        hooks: ProviderHooks(
          meta: { _ in },
          text: { t in texts.withLock { $0.append(t) } }
        )
      )
    }

    #expect(requestCount.current == 1)
    #expect(texts.current == ["partial token"])
  }

  @Test("Does NOT fall back on 401 unauthorized")
  func noFallbackOn401() async {
    let requestCount = LockedBox(0)
    let transport = MockTransport { _ in
      requestCount.withLock { $0 += 1 }
      return (401, makeStream([]))
    }

    let service = ProviderService(
      keyProvider: { _ in "key" },
      transport: transport
    )

    await #expect(throws: ProviderError.api(status: 401)) {
      try await service.translate(
        input: "hello",
        system: "sys",
        hooks: ProviderHooks(meta: { _ in }, text: { _ in })
      )
    }
    #expect(requestCount.current == 1)
  }

  @Test("Detects refusal and truncation without falling back on refusal")
  func detectsRefusalAndTruncation() async {
    let refusalRequests = LockedBox(0)
    let refusalTransport = MockTransport { _ in
      refusalRequests.withLock { $0 += 1 }
      let chunk = sseData(#"{"choices":[{"delta":{"refusal":"Cannot assist"}}]}"#)
      return (200, makeStream([chunk, sseData("[DONE]")]))
    }

    let refusalService = ProviderService(keyProvider: { _ in "key" }, transport: refusalTransport)
    await #expect(throws: ProviderError.refused) {
      try await refusalService.translate(
        input: "x",
        system: "s",
        hooks: ProviderHooks(meta: { _ in }, text: { _ in })
      )
    }
    #expect(refusalRequests.current == 1)

    let truncatedTransport = MockTransport { _ in
      let chunk1 = sseContent("partial")
      let chunk2 = sseData(#"{"choices":[{"delta":{},"finish_reason":"length"}]}"#)
      return (200, makeStream([chunk1, chunk2, sseData("[DONE]")]))
    }

    let truncatedService = ProviderService(
      keyProvider: { _ in "key" },
      transport: truncatedTransport
    )
    await #expect(throws: ProviderError.truncated) {
      try await truncatedService.translate(
        input: "x",
        system: "s",
        hooks: ProviderHooks(meta: { _ in }, text: { _ in })
      )
    }
  }

  @Test("Cancelling translation task throws cancelled and does not fallback")
  func handlesTaskCancellation() async {
    let requestCount = LockedBox(0)
    let (firstTokenStream, firstTokenSignal) = AsyncStream<Void>.makeStream()
    let transport = MockTransport { _ in
      requestCount.withLock { $0 += 1 }
      let stream = AsyncThrowingStream<Data, Error> { continuation in
        continuation.yield(sseContent("first"))
        // Keep stream open until cancelled
      }
      return (200, stream)
    }

    let service = ProviderService(keyProvider: { _ in "key" }, transport: transport)
    let task = Task<ProviderError?, Never> {
      do {
        try await service.translate(
          input: "hello",
          system: "sys",
          hooks: ProviderHooks(
            meta: { _ in },
            text: { _ in
              firstTokenSignal.yield(())
              firstTokenSignal.finish()
            }
          )
        )
        return nil
      } catch let err as ProviderError {
        return err
      } catch {
        return .network
      }
    }

    for await _ in firstTokenStream {
      break
    }
    task.cancel()
    let result = await task.value

    #expect(result == .cancelled)
    #expect(requestCount.current == 1)
  }

  @Test("Streams CRLF and split CR/LF SSE frames, and enforces UTF-8 and buffer limits")
  func handlesCRLFAndDecoderLimits() async throws {
    let part1 = Data("data: {\"choices\":[{\"delta\":{\"content\":\"Hello \"}}]}\r".utf8)
    let part2 = Data("\n\r".utf8)
    let part3 = Data("\ndata: {\"choices\":[{\"delta\":{\"content\":\"CRLF\"}}]}\r\n\r\n".utf8)
    let part4 = Data("data: [DONE]\r\r".utf8)

    let transport = MockTransport { _ in
      (200, makeStream([part1, part2, part3, part4]))
    }

    let service = ProviderService(keyProvider: { _ in "sk-test" }, transport: transport)
    let texts = LockedBox<[String]>([])
    try await service.translate(
      input: "hi",
      system: "sys",
      hooks: ProviderHooks(
        meta: { _ in },
        text: { t in texts.withLock { $0.append(t) } }
      )
    )
    #expect(texts.current.joined() == "Hello CRLF")

    var invalidUTF8Decoder = SSEByteDecoder()
    #expect(throws: SSEDecoderError.invalidUTF8) {
      _ = try invalidUTF8Decoder.feed(Data([0x64, 0x61, 0x74, 0x61, 0x3A, 0xFF, 0xFE, 0x0A]))
    }

    var boundedDecoder = SSEByteDecoder(maxBufferBytes: 16)
    #expect(throws: SSEDecoderError.bufferLimitExceeded) {
      _ = try boundedDecoder.feed(Data("data: 01234567890123456789\n\n".utf8))
    }
  }

  @Test("Locked Keychain error fails explicitly and does NOT silently fall back to Groq")
  func lockedKeychainDoesNotFallbackToGroq() async {
    let requestCount = LockedBox(0)
    let transport = MockTransport { _ in
      requestCount.withLock { $0 += 1 }
      return (200, makeStream([sseContent("should-not-run"), sseData("[DONE]")]))
    }

    let service = ProviderService(
      keyLookup: { provider in
        switch provider {
        case .openai: .locked(errSecInteractionNotAllowed)
        case .groq: .found("gsk-groq")
        }
      },
      transport: transport
    )

    await #expect(throws: ProviderError.keychainAccessDenied) {
      try await service.translate(
        input: "hello",
        system: "sys",
        hooks: ProviderHooks(meta: { _ in }, text: { _ in })
      )
    }
    #expect(requestCount.current == 0)

    // Contrast: when OpenAI is genuinely missing, Groq IS used
    let fallbackTransport = MockTransport { _ in
      requestCount.withLock { $0 += 1 }
      return (200, makeStream([sseContent("groq-ok"), sseData("[DONE]")]))
    }
    let missingOpenAIService = ProviderService(
      keyLookup: { provider in
        switch provider {
        case .openai: .missing
        case .groq: .found("gsk-groq")
        }
      },
      transport: fallbackTransport
    )
    let texts = LockedBox<[String]>([])
    try? await missingOpenAIService.translate(
      input: "hello",
      system: "sys",
      hooks: ProviderHooks(meta: { _ in }, text: { t in texts.withLock { $0.append(t) } })
    )
    #expect(requestCount.current == 1)
    #expect(texts.current.joined() == "groq-ok")
  }

  @Test("Conforms to TranslationTransport protocol via TranslationInput")
  func conformsToTranslationTransport() async throws {
    let transport: any TranslationTransport = ProviderService(
      keyProvider: { _ in "sk-test" },
      transport: MockTransport { _ in
        (200, makeStream([sseContent("[s1] テスト"), sseData("[DONE]")]))
      }
    )
    let texts = LockedBox<[String]>([])
    try await transport.translate(
      TranslationInput(
        input: "[s1] Test",
        system: "Translate",
        hooks: ProviderHooks(meta: { _ in }, text: { t in texts.withLock { $0.append(t) } })
      )
    )
    #expect(texts.current.joined() == "[s1] テスト")
  }
}

// MARK: - SettingsStore & EnvLoader Tests

@Suite("SettingsStore and EnvLoader")
struct SettingsStoreTests {
  @Test("Preserves legacy encryptedKeys when saving settings and writes with 0600 permissions")
  func preservesEncryptedKeysAndPermissions() throws {
    let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent(
      "yakusu-settings-test-\(UUID().uuidString)"
    )
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let snapshotURL = tempDir.appendingPathComponent(SettingsStore.snapshotFileName)
    let legacyJSON = """
      {
        "version": 1,
        "settings": {
          "translation": { "kind": "api" },
          "shortcuts": { "quick": "Command+U", "read": "Command+Shift+U", "open": "Command+Control+J" },
          "sendKey": "mod-enter",
          "launchAtLogin": false,
          "appearance": "system"
        },
        "encryptedKeys": {
          "openai": "bGVnYWN5LWVuY3J5cHRlZC1vcGVuYWk=",
          "groq": "bGVnYWN5LWVuY3J5cHRlZC1ncm9x"
        }
      }
      """
    try legacyJSON.write(to: snapshotURL, atomically: true, encoding: .utf8)

    let secretStore = InMemorySecretStore()
    let store = SettingsStore(
      directoryURL: tempDir,
      secretStore: secretStore,
      envKeys: [.openai: "env-openai", .groq: "env-groq"]
    )

    #expect(store.settings.appearance == .system)
    #expect(store.apiKey(for: .openai) == "env-openai")

    // SecretStore takes precedence over envKeys
    try store.setAPIKey("keychain-openai", for: .openai)
    #expect(store.apiKey(for: .openai) == "keychain-openai")
    #expect(store.apiKey(for: .groq) == "env-groq")

    var updated = store.settings
    updated.appearance = .dark
    updated.launchAtLogin = true
    try store.save(updated)

    let rawData = try Data(contentsOf: snapshotURL)
    let root = try #require(JSONSerialization.jsonObject(with: rawData) as? [String: Any])
    #expect(root["version"] as? Int == 1)

    let encryptedKeys = try #require(root["encryptedKeys"] as? [String: String])
    #expect(encryptedKeys["openai"] == "bGVnYWN5LWVuY3J5cHRlZC1vcGVuYWk=")
    #expect(encryptedKeys["groq"] == "bGVnYWN5LWVuY3J5cHRlZC1ncm9x")

    let attrs = try FileManager.default.attributesOfItem(atPath: snapshotURL.path)
    let perms = try #require(attrs[.posixPermissions] as? Int)
    #expect((perms & 0o777) == 0o600)

    let reloaded = SettingsStore(directoryURL: tempDir, secretStore: secretStore)
    #expect(reloaded.settings.appearance == .dark)
    #expect(reloaded.settings.launchAtLogin == true)
  }

  @Test("Decodes partial legacy snapshot missing translation and shortcuts.read")
  func decodesPartialLegacySnapshot() throws {
    let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent(
      "yakusu-legacy-test-\(UUID().uuidString)"
    )
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let snapshotURL = tempDir.appendingPathComponent(SettingsStore.snapshotFileName)
    let partialLegacy = """
      {
        "version": 1,
        "settings": {
          "shortcuts": { "quick": "Command+K", "open": "Command+Control+O" },
          "sendKey": "enter",
          "launchAtLogin": true,
          "appearance": "light"
        },
        "encryptedKeys": { "openai": "legacy-blob" }
      }
      """
    try partialLegacy.write(to: snapshotURL, atomically: true, encoding: .utf8)

    let store = SettingsStore(directoryURL: tempDir, secretStore: InMemorySecretStore())
    #expect(store.loadError == nil)
    #expect(store.settings.translation == .api)
    #expect(store.settings.shortcuts.quick == "Command+K")
    #expect(store.settings.shortcuts.read == "Command+Shift+U")
    #expect(store.settings.shortcuts.open == "Command+Control+O")
    #expect(store.settings.sendKey == .enter)
    #expect(store.settings.launchAtLogin == true)
    #expect(store.settings.appearance == .light)
  }

  @Test("Preserves corrupted or unsupported snapshot and refuses to overwrite it")
  func preservesCorruptedSnapshotWithoutOverwriting() throws {
    let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent(
      "yakusu-corrupt-test-\(UUID().uuidString)"
    )
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let snapshotURL = tempDir.appendingPathComponent(SettingsStore.snapshotFileName)
    let corruptedContent = "{ not valid json"
    try corruptedContent.write(to: snapshotURL, atomically: true, encoding: .utf8)

    let store = SettingsStore(directoryURL: tempDir, secretStore: InMemorySecretStore())
    #expect(store.loadError == .invalidSnapshotFormat)

    #expect(throws: SettingsStoreError.invalidSnapshotFormat) {
      try store.reload()
    }
    #expect(throws: SettingsStoreError.invalidSnapshotFormat) {
      try store.save(.default)
    }

    let preserved = try String(contentsOf: snapshotURL, encoding: .utf8)
    #expect(preserved == corruptedContent)
  }

  @Test("Distinguishes locked Keychain error from missing item in SettingsStore")
  func distinguishesLockedKeychainFromMissing() {
    struct LockedSecretStore: SecretStore {
      func get(account: String) throws -> String? {
        if account == "openai" {
          throw KeychainError.unhandledStatus(errSecInteractionNotAllowed)
        }
        return nil
      }
      func set(_ secret: String, account: String) throws {}
      func delete(account: String) throws {}
    }

    let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent(
      "yakusu-keychain-test-\(UUID().uuidString)"
    )
    let store = SettingsStore(
      directoryURL: tempDir,
      secretStore: LockedSecretStore(),
      envKeys: [.openai: "env-openai", .groq: "env-groq"]
    )
    #expect(store.apiKeyLookup(for: .openai) == .locked(errSecInteractionNotAllowed))
    #expect(store.apiKeyLookup(for: .groq) == .found("env-groq"))
  }

  @Test("Parses .env files with quotes, comments, and export prefix")
  func parsesEnvFiles() {
    let envContent = """
      # Comment line
      OPENAI_API_KEY="sk-double-quoted"
      export GROQ_API_KEY='gsk-single-quoted'
      INLINE_COMMENT=plain-value # trailing comment
      EMPTY_VALUE=
      """
    let parsed = EnvLoader.parse(envContent)
    #expect(parsed["OPENAI_API_KEY"] == "sk-double-quoted")
    #expect(parsed["GROQ_API_KEY"] == "gsk-single-quoted")
    #expect(parsed["INLINE_COMMENT"] == "plain-value")
    #expect(parsed["EMPTY_VALUE"] == nil)

    let keys = EnvLoader.loadKeys(from: envContent)
    #expect(keys[.openai] == "sk-double-quoted")
    #expect(keys[.groq] == "gsk-single-quoted")
  }
}

// MARK: - ExplanationParser Tests

@Suite("ExplanationParser")
struct ExplanationParserTests {
  @Test("Parses sentence-scope explanation with deduplicated vocab items and syntax note")
  func parsesSentenceExplanation() throws {
    let raw = """
      [canonical] cut corners
      [category] idiom
      [item] cutting corners | イディオム | 手を抜く | 必要な手順を省くニュアンス。
      [item] CUTTING   CORNERS | 重複 | 重複テスト | 無視されるべき
      [item] vigilance | 名詞 | 警戒心 | セキュリティ文脈でよく使われる。
      [syntax] requiresの目的語がconstant vigilanceです。
      """
    let parsed = try #require(
      ExplanationParser.parse(
        raw: raw,
        scope: .sentence,
        selection: "Cutting corners requires constant vigilance.",
        sentenceTranslation: "手を抜くには絶え間ない警戒心が必要だ。"
      )
    )

    #expect(parsed.meaning == "手を抜くには絶え間ない警戒心が必要だ。")
    #expect(parsed.canonical == "cut corners")
    #expect(parsed.category == .idiom)
    if case .sentence(let vocab, let syntaxNote) = parsed.detail {
      #expect(vocab.count == 2)
      #expect(vocab[0].term == "cutting corners")
      #expect(vocab[0].pos == "イディオム")
      #expect(vocab[1].term == "vigilance")
      #expect(syntaxNote == "requiresの目的語がconstant vigilanceです。")
    } else {
      Issue.record("Expected sentence explanation detail")
    }
  }

  @Test("Parses phrase-scope explanation with pattern and examples, and rejects refusal")
  func parsesPhraseExplanationAndRefusal() throws {
    let raw = """
      [meaning] 時間をかけて、次第に
      [canonical] over time
      [category] idiom
      [pos] イディオム・副詞句
      [nuance] 一瞬ではなく継続的な変化を表す。
      [pattern] 変化動詞 + over time
      [example_en] Habits compound over time.
      [example_ja] 習慣は時間をかけて積み重なる。
      """
    let parsed = try #require(
      ExplanationParser.parse(raw: raw, scope: .phrase, selection: "over time")
    )

    #expect(parsed.meaning == "時間をかけて、次第に")
    #expect(parsed.canonical == "over time")
    #expect(parsed.category == .idiom)
    #expect(parsed.explanation.contains("型: 変化動詞 + over time"))
    #expect(parsed.explanation.contains("例: Habits compound over time. (習慣は時間をかけて積み重なる。)"))

    if case .phrase(let pos, let nuance, let pattern, let exampleEn, let exampleJa) = parsed.detail
    {
      #expect(pos == "イディオム・副詞句")
      #expect(nuance == "一瞬ではなく継続的な変化を表す。")
      #expect(pattern == "変化動詞 + over time")
      #expect(exampleEn == "Habits compound over time.")
      #expect(exampleJa == "習慣は時間をかけて積み重なる。")
    } else {
      Issue.record("Expected phrase explanation detail")
    }

    #expect(ExplanationParser.parse(raw: "<<refused>>", scope: .phrase, selection: "x") == nil)
  }
}

// MARK: - SessionState Tests

@Suite("SessionState")
struct SessionStateTests {
  @Test("Enforces generation gating across translation and explanation lifecycle")
  func enforcesGenerationGating() {
    var session = TranslationSession.initial

    // Start capture at generation 1 in read mode
    session = session.beginCapture(generation: 1, mode: .read)
    #expect(session.generation == 1)
    #expect(session.isBusy)

    // Stale generation 0 input is ignored
    let ignored = session.beginInput(
      generation: 0,
      source: "Old",
      direction: .enToJa
    )
    #expect(ignored == session)

    // Same generation transitions from capturing -> requesting, preserving read mode
    session = session.beginInput(
      generation: 1,
      source: "Hello world.",
      direction: .enToJa
    )
    #expect(session.content?.mode == .read)
    #expect(session.isBusy)

    // Stale meta/text from generation 0 is ignored
    let afterStaleText = session.appendText("[s1] 無視", generation: 0)
    #expect(afterStaleText == session)

    // Apply meta, stream text, finish
    session = session.applyMeta(ProviderMeta(model: "gpt-6-luna", fallback: false), generation: 1)
    session = session.appendText("[s1] こんにちは世界。", generation: 1)
    session = session.finish(generation: 1)

    #expect(!session.isBusy)
    #expect(session.lines.first?.sentences.first?.target == "こんにちは世界。")

    // Explanation card lifecycle
    let card = ExplanationCard(
      id: "card-1",
      sentenceId: "s1",
      selection: "Hello",
      scope: .phrase,
      status: .loading(partial: nil)
    )
    session = session.startExplanation(card, generation: 1)
    #expect(session.canAbort)
    #expect(session.content?.activeInspectionId == "card-1")

    // Stale generation explanation update ignored
    let partial = ParsedExplanation(
      meaning: "こんにちは",
      canonical: "hello",
      category: .vocabulary,
      explanation: "挨拶",
      detail: .phrase(pos: "感動詞", nuance: "挨拶", pattern: "", exampleEn: "", exampleJa: "")
    )
    #expect(session.updateExplanation(id: "card-1", partial: partial, generation: 99) == session)

    session = session.updateExplanation(id: "card-1", partial: partial, generation: 1)
    session = session.finishExplanation(
      id: "card-1",
      studyItemId: "study-1",
      explanation: partial,
      generation: 1
    )
    #expect(!session.canAbort)
    if case .ready(let studyItemId, let explanation) = session.content?.explanations.first?.status {
      #expect(studyItemId == "study-1")
      #expect(explanation.meaning == "こんにちは")
    } else {
      Issue.record("Expected ready explanation card")
    }

    // Mode switch
    session = session.setMode(.translate, generation: 1)
    #expect(session.content?.mode == .translate)
  }

  @Test("Abort prunes loading explanation cards on settled sessions")
  func abortPrunesLoadingExplanations() {
    var session = TranslationSession.initial
      .beginInput(generation: 1, source: "Test.", direction: .enToJa)
      .appendText("[s1] テスト。", generation: 1)
      .finish(generation: 1)

    let loadingCard = ExplanationCard(
      id: "loading-1",
      sentenceId: "s1",
      selection: "Test",
      scope: .phrase,
      status: .loading(partial: nil)
    )
    session = session.startExplanation(loadingCard, generation: 1)
    #expect(session.canAbort)

    session = session.abort(generation: 1)
    #expect(!session.canAbort)
    #expect(session.content?.explanations.isEmpty == true)
    #expect(session.content?.activeInspectionId == nil)
  }
}
