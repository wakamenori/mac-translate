import Foundation

public struct TranslationInput: Sendable {
  public let input: String
  public let system: String
  public let hooks: ProviderHooks

  public init(input: String, system: String, hooks: ProviderHooks) {
    self.input = input
    self.system = system
    self.hooks = hooks
  }
}

public protocol TranslationTransport: Sendable {
  func translate(_ request: TranslationInput) async throws
}

public protocol HTTPStreamTransport: Sendable {
  func send(
    _ request: URLRequest
  ) async throws -> (statusCode: Int, stream: AsyncThrowingStream<Data, Error>)
}

private final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate, Sendable {
  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest
  ) async -> URLRequest? {
    task.cancel()
    return nil
  }
}

public struct URLSessionStreamTransport: HTTPStreamTransport, Sendable {
  private let timeoutInterval: TimeInterval

  public init(timeoutInterval: TimeInterval = 45) {
    self.timeoutInterval = timeoutInterval
  }

  public func send(
    _ request: URLRequest
  ) async throws -> (statusCode: Int, stream: AsyncThrowingStream<Data, Error>) {
    if Task.isCancelled { throw ProviderError.cancelled }
    var req = request
    req.timeoutInterval = timeoutInterval

    let config = URLSessionConfiguration.ephemeral
    config.timeoutIntervalForRequest = timeoutInterval
    config.timeoutIntervalForResource = timeoutInterval

    let session = URLSession(configuration: config)
    let (bytes, response): (URLSession.AsyncBytes, URLResponse)
    do {
      (bytes, response) = try await session.bytes(for: req, delegate: NoRedirectDelegate())
    } catch {
      session.invalidateAndCancel()
      throw Task.isCancelled ? ProviderError.cancelled : ProviderError.network
    }

    guard let http = response as? HTTPURLResponse else {
      session.invalidateAndCancel()
      throw ProviderError.network
    }

    let stream = AsyncThrowingStream<Data, Error> { continuation in
      let task = Task {
        defer { session.finishTasksAndInvalidate() }
        do {
          var buf: [UInt8] = []
          buf.reserveCapacity(1024)
          for try await byte in bytes {
            buf.append(byte)
            if byte == 0x0A || byte == 0x0D || buf.count >= 1024 {
              continuation.yield(Data(buf))
              buf.removeAll(keepingCapacity: true)
            }
          }
          if !buf.isEmpty { continuation.yield(Data(buf)) }
          continuation.finish()
        } catch {
          continuation.finish(
            throwing: Task.isCancelled ? ProviderError.cancelled : ProviderError.network
          )
        }
      }
      continuation.onTermination = { _ in
        task.cancel()
        session.invalidateAndCancel()
      }
    }
    return (http.statusCode, stream)
  }
}
