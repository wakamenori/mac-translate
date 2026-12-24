import Foundation

public enum APIProvider: String, Codable, Equatable, Sendable, CaseIterable {
  case openai
  case groq
}

public enum ProviderError: Error, Equatable, Sendable {
  case keys, keychainAccessDenied, network, truncated, refused, cancelled
  case api(status: Int)
}

public struct ProviderMeta: Equatable, Sendable {
  public let model: String
  public let fallback: Bool

  public init(model: String, fallback: Bool) {
    self.model = model
    self.fallback = fallback
  }
}

public enum ProviderMarkEvent: String, Equatable, Sendable {
  case requestSent, responseHeaders, firstToken
}

public struct ProviderHooks: Sendable {
  public let meta: @Sendable (ProviderMeta) -> Void
  public let text: @Sendable (String) -> Void
  public let mark: @Sendable (ProviderMarkEvent, String) -> Void

  public init(
    meta: @escaping @Sendable (ProviderMeta) -> Void,
    text: @escaping @Sendable (String) -> Void,
    mark: @escaping @Sendable (ProviderMarkEvent, String) -> Void = { _, _ in }
  ) {
    self.meta = meta
    self.text = text
    self.mark = mark
  }
}

public final class ProviderService: TranslationTransport, Sendable {
  private struct ProviderConfig: Sendable {
    let url: URL
    let model: String
    let reasoningEffort: String
    let includeReasoning: Bool?
  }

  private static let configs: [APIProvider: ProviderConfig] = [
    .openai: ProviderConfig(
      url: URL(string: "https://api.openai.com/v1/chat/completions")!,
      model: "gpt-6-luna",
      reasoningEffort: "none",
      includeReasoning: nil
    ),
    .groq: ProviderConfig(
      url: URL(string: "https://api.groq.com/openai/v1/chat/completions")!,
      model: "openai/gpt-oss-120b",
      reasoningEffort: "low",
      includeReasoning: false
    ),
  ]

  private static let preferred: APIProvider = .openai
  private static let backup: APIProvider = .groq
  private static let maxCompletionTokens = 65_536

  private let keyLookup: @Sendable (APIProvider) -> SecretLookupResult
  private let transport: any HTTPStreamTransport

  public init(
    keyLookup: @escaping @Sendable (APIProvider) -> SecretLookupResult,
    transport: any HTTPStreamTransport = URLSessionStreamTransport()
  ) {
    self.keyLookup = keyLookup
    self.transport = transport
  }

  public convenience init(
    keyProvider: @escaping @Sendable (APIProvider) -> String?,
    transport: any HTTPStreamTransport = URLSessionStreamTransport()
  ) {
    self.init(
      keyLookup: { provider in
        if let value = keyProvider(provider)?.trimmingCharacters(in: .whitespacesAndNewlines),
          !value.isEmpty
        {
          return .found(value)
        }
        return .missing
      },
      transport: transport
    )
  }

  public func translate(_ request: TranslationInput) async throws {
    try await translate(input: request.input, system: request.system, hooks: request.hooks)
  }

  public func translate(input: String, system: String, hooks: ProviderHooks) async throws {
    let preferredLookup = lookupKey(for: Self.preferred)
    let first: APIProvider
    let firstKey: String
    switch preferredLookup {
    case .found(let key):
      first = Self.preferred
      firstKey = key
    case .locked, .error:
      throw ProviderError.keychainAccessDenied
    case .missing:
      switch lookupKey(for: Self.backup) {
      case .found(let key):
        first = Self.backup
        firstKey = key
      case .locked, .error:
        throw ProviderError.keychainAccessDenied
      case .missing:
        throw ProviderError.keys
      }
    }

    var emitted = false
    do {
      try await run(
        provider: first, key: firstKey, fallback: first == Self.backup, input: input,
        system: system, hooks: hooks, emitted: &emitted
      )
    } catch {
      let mapped = mapError(error)
      if mapped == .cancelled || Task.isCancelled { throw ProviderError.cancelled }
      guard first == Self.preferred, !emitted, isFallbackEligible(mapped) else { throw mapped }
      switch lookupKey(for: Self.backup) {
      case .found(let backupKey):
        try await run(
          provider: Self.backup, key: backupKey, fallback: true, input: input, system: system,
          hooks: hooks, emitted: &emitted
        )
      case .locked, .error:
        throw ProviderError.keychainAccessDenied
      case .missing:
        throw mapped
      }
    }
  }

  private func lookupKey(for provider: APIProvider) -> SecretLookupResult {
    switch keyLookup(provider) {
    case .found(let raw):
      let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      return trimmed.isEmpty ? .missing : .found(trimmed)
    case .missing:
      return .missing
    case .locked(let status):
      return .locked(status)
    case .error(let err):
      return .error(err)
    }
  }

  private func isFallbackEligible(_ error: ProviderError) -> Bool {
    switch error {
    case .cancelled, .refused, .keys, .keychainAccessDenied: false
    case .api(let status): !((400..<500).contains(status) && status != 429)
    case .network, .truncated: true
    }
  }

  private func mapError(_ error: Error) -> ProviderError {
    if Task.isCancelled || error is CancellationError { return .cancelled }
    return (error as? ProviderError) ?? .network
  }

  private func run(
    provider: APIProvider,
    key: String,
    fallback: Bool,
    input: String,
    system: String,
    hooks: ProviderHooks,
    emitted: inout Bool
  ) async throws {
    if Task.isCancelled { throw ProviderError.cancelled }
    guard let config = Self.configs[provider] else {
      throw ProviderError.keys
    }

    hooks.meta(ProviderMeta(model: config.model, fallback: fallback))
    let request = try buildRequest(config: config, key: key, system: system, input: input)
    hooks.mark(.requestSent, config.model)

    let (statusCode, stream): (Int, AsyncThrowingStream<Data, Error>)
    do {
      (statusCode, stream) = try await transport.send(request)
    } catch {
      throw mapError(error)
    }

    hooks.mark(.responseHeaders, config.model)
    guard (200..<300).contains(statusCode) else { throw ProviderError.api(status: statusCode) }

    var decoder = SSEByteDecoder()
    var done = false

    do {
      for try await chunk in stream {
        if Task.isCancelled { throw ProviderError.cancelled }
        let messages = try decoder.feed(chunk)
        if try processMessages(messages, model: config.model, hooks: hooks, emitted: &emitted) {
          done = true
          break
        }
      }
    } catch {
      throw mapError(error)
    }

    if Task.isCancelled { throw ProviderError.cancelled }
    if !done || !emitted { throw ProviderError.truncated }
  }

  private func processMessages(
    _ messages: [String],
    model: String,
    hooks: ProviderHooks,
    emitted: inout Bool
  ) throws -> Bool {
    for data in messages {
      if data == "[DONE]" { return true }
      guard let payload = data.data(using: .utf8),
        let chunk = try? JSONDecoder().decode(SSEChunkPayload.self, from: payload)
      else { throw ProviderError.network }

      if chunk.hasError { throw ProviderError.api(status: 0) }
      for choice in chunk.choices ?? [] {
        if let refusal = choice.delta?.refusal, !refusal.isEmpty { throw ProviderError.refused }
        if choice.finishReason == "content_filter" { throw ProviderError.refused }
        if choice.finishReason == "length" { throw ProviderError.truncated }
        if let content = choice.delta?.content, !content.isEmpty {
          if !emitted {
            hooks.mark(.firstToken, model)
            emitted = true
          }
          hooks.text(content)
        }
      }
    }
    return false
  }

  private func buildRequest(
    config: ProviderConfig,
    key: String,
    system: String,
    input: String
  ) throws -> URLRequest {
    var request = URLRequest(url: config.url)
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization")

    var body: [String: Any] = [
      "model": config.model,
      "messages": [
        ["role": "system", "content": system],
        ["role": "user", "content": input],
      ],
      "stream": true,
      "max_completion_tokens": Self.maxCompletionTokens,
      "reasoning_effort": config.reasoningEffort,
    ]
    if let includeReasoning = config.includeReasoning {
      body["include_reasoning"] = includeReasoning
    }
    request.httpBody = try JSONSerialization.data(withJSONObject: body)
    return request
  }
}

private struct SSEChunkPayload: Decodable {
  struct Choice: Decodable {
    struct Delta: Decodable { let content, refusal: String? }
    let delta: Delta?
    let finishReason: String?
    enum CodingKeys: String, CodingKey {
      case delta
      case finishReason = "finish_reason"
    }
  }

  let choices: [Choice]?
  let hasError: Bool
  enum CodingKeys: String, CodingKey { case choices, error }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    choices = try c.decodeIfPresent([Choice].self, forKey: .choices)
    hasError = c.contains(.error) && !((try? c.decodeNil(forKey: .error)) ?? false)
  }
}
