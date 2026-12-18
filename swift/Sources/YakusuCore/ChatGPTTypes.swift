import CFNetwork
import Foundation

public enum ChatGPTAuthError: Error, Equatable, Sendable {
  case cancelled
  case auth
  case registration
  case consent
  case storage
  case network
}

public enum ChatGPTRevocation: String, Codable, Equatable, Sendable {
  case confirmed
  case unconfirmed
}

public enum ChatGPTAccountStatus: String, Codable, Equatable, Sendable {
  case ready
  case consent
  case signedOut
  case locked
  case signOutFailed
}

public struct ChatGPTAccount: Codable, Equatable, Sendable, Identifiable {
  public let id: String
  public let label: String
  public let status: ChatGPTAccountStatus

  public init(id: String, label: String, status: ChatGPTAccountStatus) {
    self.id = id
    self.label = label
    self.status = status
  }
}

public struct ChatGPTSelection: Equatable, Sendable {
  public let accountId: String
  public let model: String

  public init(accountId: String, model: String) {
    self.accountId = accountId
    self.model = model
  }
}

public struct ChatGPTSession: Codable, Equatable, Sendable {
  public var accessToken: String
  public var refreshToken: String?
  public var pendingIdToken: String?
  public var scopes: [String]
  public var expiresAt: Date

  public init(
    accessToken: String,
    refreshToken: String? = nil,
    pendingIdToken: String? = nil,
    scopes: [String],
    expiresAt: Date
  ) {
    self.accessToken = accessToken
    self.refreshToken = refreshToken
    self.pendingIdToken = pendingIdToken
    self.scopes = scopes
    self.expiresAt = expiresAt
  }
}

public struct ChatGPTExchangeResult: Equatable, Sendable {
  public let idToken: String
  public let session: ChatGPTSession
}

public enum ChatGPTRefreshOutcome: Equatable, Sendable {
  case active(idToken: String, session: ChatGPTSession)
  case expired(idToken: String)
}

public struct HTTPDataResponse: Sendable {
  public let statusCode: Int
  public let data: Data

  public init(statusCode: Int, data: Data) {
    self.statusCode = statusCode
    self.data = data
  }
}

public protocol HTTPDataTransport: Sendable {
  func send(_ request: URLRequest) async throws -> HTTPDataResponse
}

public struct ClosureHTTPDataTransport: HTTPDataTransport, Sendable {
  private let handler: @Sendable (URLRequest) async throws -> HTTPDataResponse

  public init(_ handler: @escaping @Sendable (URLRequest) async throws -> HTTPDataResponse) {
    self.handler = handler
  }

  public func send(_ request: URLRequest) async throws -> HTTPDataResponse {
    try await handler(request)
  }
}

private final class OAuthNoRedirectDelegate: NSObject, URLSessionTaskDelegate, Sendable {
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

public struct URLSessionDataTransport: HTTPDataTransport, Sendable {
  private let timeoutInterval: TimeInterval

  public init(timeoutInterval: TimeInterval = 15) {
    self.timeoutInterval = timeoutInterval
  }

  public func send(_ request: URLRequest) async throws -> HTTPDataResponse {
    if Task.isCancelled { throw ChatGPTAuthError.cancelled }
    var req = request
    req.timeoutInterval = timeoutInterval
    req.cachePolicy = .reloadIgnoringLocalAndRemoteCacheData
    req.httpShouldHandleCookies = false

    let config = URLSessionConfiguration.ephemeral
    config.timeoutIntervalForRequest = timeoutInterval
    config.timeoutIntervalForResource = timeoutInterval
    config.httpShouldSetCookies = false
    config.httpCookieAcceptPolicy = .never

    let session = URLSession(configuration: config)
    defer { session.finishTasksAndInvalidate() }
    do {
      let (data, response) = try await session.data(for: req, delegate: OAuthNoRedirectDelegate())
      guard let http = response as? HTTPURLResponse else { throw ChatGPTAuthError.network }
      return HTTPDataResponse(statusCode: http.statusCode, data: data)
    } catch {
      throw Task.isCancelled ? ChatGPTAuthError.cancelled : ChatGPTAuthError.network
    }
  }
}

public enum ProxyDetector {
  public static func isDirectRoute() -> Bool {
    guard let dict = CFNetworkCopySystemProxySettings()?.takeRetainedValue() as? [String: Any]
    else { return false }
    return isDirectRoute(settings: dict)
  }

  public static func isDirectRoute(settings: [String: Any]?) -> Bool {
    guard let settings else { return false }
    let keys: [String] = [
      kCFNetworkProxiesHTTPEnable as String,
      kCFNetworkProxiesHTTPSEnable as String,
      kCFNetworkProxiesSOCKSEnable as String,
      kCFNetworkProxiesProxyAutoConfigEnable as String,
      kCFNetworkProxiesProxyAutoDiscoveryEnable as String,
    ]
    for key in keys {
      if let num = settings[key] as? NSNumber, num.intValue != 0 {
        return false
      }
    }
    return true
  }
}
