import Foundation
import Synchronization

public final class ChatGPTTransport: TranslationTransport, Sendable {
  public static let socketModel = "gpt-6-luna"
  public static let responsesEndpoint = URL(string: "https://api.openai.com/v1/responses")!

  private let selectionProvider: @Sendable () -> ChatGPTSelection
  private let tokenProvider: @Sendable (_ accountId: String) async throws -> String
  private let httpTransport: any HTTPStreamTransport
  private let socketPool: ChatGPTSocketPool
  private let isDirectRoute: @Sendable () -> Bool

  public init(
    selection: @escaping @Sendable () -> ChatGPTSelection,
    tokenProvider: @escaping @Sendable (_ accountId: String) async throws -> String,
    httpTransport: any HTTPStreamTransport = URLSessionStreamTransport(),
    socketPool: ChatGPTSocketPool = ChatGPTSocketPool(),
    isDirectRoute: @escaping @Sendable () -> Bool = { ProxyDetector.isDirectRoute() }
  ) {
    self.selectionProvider = selection
    self.tokenProvider = tokenProvider
    self.httpTransport = httpTransport
    self.socketPool = socketPool
    self.isDirectRoute = isDirectRoute
  }

  public convenience init(
    selection: ChatGPTSelection,
    authStore: ChatGPTAuthStore,
    httpTransport: any HTTPStreamTransport = URLSessionStreamTransport(),
    socketPool: ChatGPTSocketPool = ChatGPTSocketPool(),
    isDirectRoute: @escaping @Sendable () -> Bool = { ProxyDetector.isDirectRoute() }
  ) {
    self.init(
      selection: { selection },
      tokenProvider: { try await authStore.validAccessToken(accountId: $0) },
      httpTransport: httpTransport,
      socketPool: socketPool,
      isDirectRoute: isDirectRoute
    )
  }

  public func warm() async throws {
    let selection = selectionProvider()
    guard selection.model == Self.socketModel else { return }
    guard isDirectRoute() else {
      await socketPool.retire()
      return
    }
    let token = try await tokenProvider(selection.accountId)
    await socketPool.warm(accountId: selection.accountId, token: token)
  }

  public func retireSockets() async { await socketPool.retire() }
  public func closeSockets() async { await socketPool.closeAll() }

  public func translate(_ request: TranslationInput) async throws {
    if Task.isCancelled { throw ProviderError.cancelled }
    let selection = selectionProvider()
    let token: String
    do {
      token = try await tokenProvider(selection.accountId)
    } catch {
      if Task.isCancelled || error is CancellationError { throw ProviderError.cancelled }
      if let authError = error as? ChatGPTAuthError, authError == .cancelled {
        throw ProviderError.cancelled
      }
      throw error
    }
    if Task.isCancelled { throw ProviderError.cancelled }

    let isLuna = selection.model == Self.socketModel
    let useSocket: Bool
    if isLuna {
      if isDirectRoute() {
        useSocket = true
      } else {
        await socketPool.retire()
        useSocket = false
      }
    } else {
      useSocket = false
    }

    request.hooks.meta(ProviderMeta(model: selection.model, fallback: false))
    request.hooks.mark(.requestSent, selection.model)

    let handler = ResponsesEventHandler(model: selection.model, hooks: request.hooks)
    if useSocket {
      let socketPayload = try buildPayloadString(
        model: selection.model, system: request.system, input: request.input,
        isLuna: isLuna, forWebSocket: true
      )
      do {
        let outcome = try await socketPool.run(
          accountId: selection.accountId, token: token, payload: socketPayload,
          onMessage: { try handler.handle(eventJSON: $0, httpStatus: nil) }
        )
        if outcome == .completed { return }
      } catch ChatGPTSocketError.committedFailure(let error) {
        throw error
      } catch ChatGPTSocketError.cancelled {
        throw ProviderError.cancelled
      }
      if Task.isCancelled { throw ProviderError.cancelled }
    }

    try await translateOverHTTP(
      selection: selection, token: token, request: request, isLuna: isLuna, handler: handler
    )
  }

  private func translateOverHTTP(
    selection: ChatGPTSelection, token: String, request: TranslationInput,
    isLuna: Bool, handler: ResponsesEventHandler
  ) async throws {
    var urlRequest = URLRequest(url: Self.responsesEndpoint)
    urlRequest.httpMethod = "POST"
    urlRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
    urlRequest.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    urlRequest.httpBody = Data(
      try buildPayloadString(
        model: selection.model, system: request.system, input: request.input,
        isLuna: isLuna, forWebSocket: false
      ).utf8
    )

    let (statusCode, stream): (Int, AsyncThrowingStream<Data, Error>)
    do { (statusCode, stream) = try await httpTransport.send(urlRequest) } catch {
      throw mapError(error)
    }

    request.hooks.mark(.responseHeaders, selection.model)
    guard (200..<300).contains(statusCode) else { throw ProviderError.api(status: statusCode) }

    var decoder = SSEByteDecoder()
    do {
      for try await chunk in stream {
        if Task.isCancelled { throw ProviderError.cancelled }
        for message in try decoder.feed(chunk) {
          if message == "[DONE]" {
            if handler.hasEmitted { return }
            throw ProviderError.truncated
          }
          if try handler.handle(eventJSON: message, httpStatus: statusCode) { return }
        }
      }
    } catch {
      throw mapError(error)
    }
    if Task.isCancelled { throw ProviderError.cancelled }
    throw ProviderError.truncated
  }

  private func buildPayloadString(
    model: String, system: String, input: String, isLuna: Bool, forWebSocket: Bool
  ) throws -> String {
    var body: [String: Any] = [
      "model": model, "instructions": system,
      "input": [["role": "user", "content": input]], "store": false,
    ]
    if isLuna { body["reasoning"] = ["effort": "none"] }
    if forWebSocket { body["type"] = "response.create" } else { body["stream"] = true }
    let data = try JSONSerialization.data(withJSONObject: body)
    guard let json = String(data: data, encoding: .utf8) else { throw ProviderError.api(status: 0) }
    return json
  }

  private func mapError(_ error: Error) -> ProviderError {
    if Task.isCancelled || error is CancellationError { return .cancelled }
    return (error as? ProviderError) ?? .network
  }
}

private final class ResponsesEventHandler: Sendable {
  private let model: String
  private let hooks: ProviderHooks
  private let emitted = Mutex<Bool>(false)

  init(model: String, hooks: ProviderHooks) {
    self.model = model
    self.hooks = hooks
  }

  var hasEmitted: Bool { emitted.withLock { $0 } }

  func handle(eventJSON: String, httpStatus: Int?) throws -> Bool {
    if Task.isCancelled { throw ProviderError.cancelled }
    guard let data = eventJSON.data(using: .utf8),
      let event = try? JSONDecoder().decode(ResponsesStreamEvent.self, from: data)
    else { throw ProviderError.api(status: httpStatus ?? 0) }

    switch event.type {
    case "response.output_text.delta":
      guard let delta = event.delta else { throw ProviderError.api(status: httpStatus ?? 0) }
      if !delta.isEmpty {
        let isFirst = emitted.withLock { flag -> Bool in
          let f = !flag
          flag = true
          return f
        }
        if isFirst { hooks.mark(.firstToken, model) }
        hooks.text(delta)
      }
      return false

    case "response.completed":
      let status = event.response?.status
      guard hasEmitted, status == nil || status == "completed" else {
        throw ProviderError.truncated
      }
      return true

    case "response.refusal.delta", "response.refusal.done":
      throw ProviderError.refused

    case "response.incomplete":
      if event.response?.incompleteDetails?.reason == "content_filter" {
        throw ProviderError.refused
      }
      throw ProviderError.truncated

    case "response.failed", "error":
      let status = httpStatus ?? event.status ?? 0
      let code = event.response?.error?.code ?? event.error?.code ?? event.code
      if status == 429 || status >= 500 || code == "subscription_sharing_usage_unavailable" {
        throw ProviderError.network
      }
      throw ProviderError.api(status: status)

    default:
      return false
    }
  }
}

private struct ResponsesStreamEvent: Decodable {
  struct ErrorInfo: Decodable { let code: String? }
  struct IncompleteDetails: Decodable { let reason: String? }
  struct ResponseInfo: Decodable {
    let status: String?
    let error: ErrorInfo?
    let incompleteDetails: IncompleteDetails?
    enum CodingKeys: String, CodingKey {
      case status, error
      case incompleteDetails = "incomplete_details"
    }
  }
  let type: String
  let status: Int?
  let delta: String?
  let code: String?
  let error: ErrorInfo?
  let response: ResponseInfo?
}
