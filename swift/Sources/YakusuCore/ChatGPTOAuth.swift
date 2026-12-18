import CryptoKit
import Foundation

public actor ChatGPTOAuth {
  public static let issuer = "https://auth.openai.com"
  public static let authorizeEndpoint = "\(issuer)/api/accounts/authorize"
  public static let tokenEndpoint = "\(issuer)/api/accounts/oauth/token"
  public static let metadataEndpoint = "\(issuer)/.well-known/openid-configuration"
  public static let resource = "https://api.openai.com/v1"
  public static let registrationClientId = "dynamic_agent_client"
  public static let planScopes = ["resource.invoke", "chatgpt.tokens.use.direct"]
  public static let requestedScopes =
    "openid profile email offline_access " + planScopes.joined(separator: " ")

  private static let unusableRefreshErrors: Set<String> = [
    "invalid_grant", "invalid_refresh_token", "token_expired",
    "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused",
  ]

  private struct OIDCMetadata: Decodable {
    let issuer, jwksURI, revocationEndpoint: String
    enum CodingKeys: String, CodingKey {
      case issuer
      case jwksURI = "jwks_uri"
      case revocationEndpoint = "revocation_endpoint"
    }
  }

  private struct TokenPayload: Decodable {
    let accessToken, tokenType: String
    let refreshToken, idToken, scope: String?
    let expiresIn: Double
    enum CodingKeys: String, CodingKey {
      case accessToken = "access_token"
      case tokenType = "token_type"
      case refreshToken = "refresh_token"
      case idToken = "id_token"
      case scope
      case expiresIn = "expires_in"
    }
  }

  private struct RefusalPayload: Decodable {
    let error: String?
    private struct Nested: Decodable { let code: String }
    enum CodingKeys: String, CodingKey { case error }
    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      error =
        (try? c.decode(String.self, forKey: .error))
        ?? (try? c.decode(Nested.self, forKey: .error).code)
    }
  }

  private enum TokenRequestResult {
    case tokens(TokenPayload)
    case refused(String?)
  }

  private let transport: any HTTPDataTransport
  private let now: @Sendable () -> Date
  private let revocationDelays: [Duration]
  private var cachedMetadata: OIDCMetadata?
  private var cachedJWKS: JWKSet?

  public init(
    transport: any HTTPDataTransport = URLSessionDataTransport(),
    now: @escaping @Sendable () -> Date = { Date() },
    revocationDelays: [Duration] = [.zero, .milliseconds(500), .milliseconds(1500)]
  ) {
    self.transport = transport
    self.now = now
    self.revocationDelays = revocationDelays
  }

  public static func pkceChallenge(for verifier: String) -> String {
    JWKSVerifier.base64URLEncode(Data(SHA256.hash(data: Data(verifier.utf8))))
  }

  public static func authorizeURL(
    registeredClientId: String? = nil,
    idTokenHint: String? = nil,
    loginHint: String? = nil,
    hostId: String,
    redirectURI: String,
    state: String,
    nonce: String,
    verifier: String,
    askConsent: Bool = false
  ) -> URL {
    var items: [URLQueryItem] = []
    if let clientId = registeredClientId {
      items.append(URLQueryItem(name: "client_id", value: clientId))
      if let idTokenHint { items.append(URLQueryItem(name: "id_token_hint", value: idTokenHint)) }
      if let loginHint { items.append(URLQueryItem(name: "login_hint", value: loginHint)) }
    } else {
      items.append(URLQueryItem(name: "client_id", value: registrationClientId))
      items.append(URLQueryItem(name: "agent_name_hint", value: "Yakusu"))
    }
    if askConsent { items.append(URLQueryItem(name: "prompt", value: "consent")) }
    items.append(contentsOf: [
      URLQueryItem(name: "ext_agent_host_id", value: hostId),
      URLQueryItem(name: "response_type", value: "code"),
      URLQueryItem(name: "redirect_uri", value: redirectURI),
      URLQueryItem(name: "scope", value: requestedScopes),
      URLQueryItem(name: "resource", value: resource),
      URLQueryItem(name: "state", value: state),
      URLQueryItem(name: "nonce", value: nonce),
      URLQueryItem(name: "code_challenge_method", value: "S256"),
      URLQueryItem(name: "code_challenge", value: pkceChallenge(for: verifier)),
    ])
    var components = URLComponents(string: authorizeEndpoint)!
    components.queryItems = items
    return components.url!
  }

  public func signingKeys(forceReload: Bool = false) async throws -> JWKSet {
    if !forceReload, let cachedJWKS { return cachedJWKS }
    let data = try await getJSON(urlString: try await discover().jwksURI)
    guard let jwks = try? JSONDecoder().decode(JWKSet.self, from: data), !jwks.keys.isEmpty else {
      throw ChatGPTAuthError.network
    }
    cachedJWKS = jwks
    return jwks
  }

  public func verifyIDToken(
    _ idToken: String,
    clientId: String,
    expectedNonce: String? = nil,
    expectedSubject: String? = nil
  ) async throws -> VerifiedClaims {
    let policy = VerificationPolicy(
      issuer: Self.issuer, audience: clientId, allowedAlgorithms: ["RS256"],
      requireIssuedAt: true, expectedNonce: expectedNonce, expectedSubject: expectedSubject,
      clockLeewaySeconds: 30, now: now()
    )
    do {
      return try JWKSVerifier.verify(jwt: idToken, jwks: try await signingKeys(), policy: policy)
    } catch JWKSVerifierError.keyNotFound {
      let fresh = try await signingKeys(forceReload: true)
      do { return try JWKSVerifier.verify(jwt: idToken, jwks: fresh, policy: policy) } catch {
        throw ChatGPTAuthError.auth
      }
    } catch {
      throw ChatGPTAuthError.auth
    }
  }

  public func exchange(
    clientId: String, code: String, verifier: String, redirectURI: String
  ) async throws -> ChatGPTExchangeResult? {
    let requestedAt = now()
    switch try await requestTokens(form: [
      "grant_type": "authorization_code", "client_id": clientId,
      "code": code, "code_verifier": verifier, "redirect_uri": redirectURI,
    ]) {
    case .refused(let code):
      if code == "invalid_grant" { return nil }
      throw ChatGPTAuthError.auth
    case .tokens(let payload):
      guard let idToken = payload.idToken, !idToken.isEmpty else { throw ChatGPTAuthError.auth }
      return ChatGPTExchangeResult(
        idToken: idToken,
        session: makeSession(from: payload, requestedAt: requestedAt, previous: nil)
      )
    }
  }

  public func refresh(
    clientId: String, subject: String, idToken: String, session: ChatGPTSession
  ) async throws -> ChatGPTRefreshOutcome {
    if session.pendingIdToken != nil {
      return await verifyRenewal(
        clientId: clientId, subject: subject, idToken: idToken, next: session
      )
    }
    guard let refreshToken = session.refreshToken, !refreshToken.isEmpty else {
      return .expired(idToken: idToken)
    }
    let requestedAt = now()
    switch try await requestTokens(form: [
      "grant_type": "refresh_token", "client_id": clientId, "refresh_token": refreshToken,
    ]) {
    case .refused(let code):
      if let code, Self.unusableRefreshErrors.contains(code) { return .expired(idToken: idToken) }
      throw code == "invalid_client" ? ChatGPTAuthError.registration : ChatGPTAuthError.network
    case .tokens(let payload):
      var next = makeSession(from: payload, requestedAt: requestedAt, previous: session)
      next.pendingIdToken = payload.idToken
      return await verifyRenewal(clientId: clientId, subject: subject, idToken: idToken, next: next)
    }
  }

  public func revoke(clientId: String, refreshToken: String) async -> ChatGPTRevocation {
    for delay in revocationDelays {
      if delay > .zero { try? await Task.sleep(for: delay) }
      do {
        let endpoint = try await discover().revocationEndpoint
        let resp = try await postForm(
          urlString: endpoint,
          form: ["token": refreshToken, "token_type_hint": "refresh_token", "client_id": clientId]
        )
        if resp.statusCode == 200 { return .confirmed }
        if !Self.isTransient(resp.statusCode) { return .unconfirmed }
      } catch { continue }
    }
    return .unconfirmed
  }

  private func verifyRenewal(
    clientId: String, subject: String, idToken: String, next: ChatGPTSession
  ) async -> ChatGPTRefreshOutcome {
    var cleaned = next
    let pending = cleaned.pendingIdToken
    cleaned.pendingIdToken = nil
    guard let pending, !pending.isEmpty else { return .active(idToken: idToken, session: cleaned) }
    do {
      _ = try await verifyIDToken(pending, clientId: clientId, expectedSubject: subject)
      return .active(idToken: pending, session: cleaned)
    } catch ChatGPTAuthError.network {
      return .active(idToken: idToken, session: next)
    } catch {
      return .expired(idToken: idToken)
    }
  }

  private func discover() async throws -> OIDCMetadata {
    if let cachedMetadata { return cachedMetadata }
    let data = try await getJSON(urlString: Self.metadataEndpoint)
    guard let parsed = try? JSONDecoder().decode(OIDCMetadata.self, from: data),
      parsed.issuer == Self.issuer,
      Self.isValidOpenAIEndpoint(parsed.jwksURI),
      Self.isValidOpenAIEndpoint(parsed.revocationEndpoint)
    else { throw ChatGPTAuthError.network }
    cachedMetadata = parsed
    return parsed
  }

  private func requestTokens(form: [String: String]) async throws -> TokenRequestResult {
    var payload = form
    payload["resource"] = Self.resource
    let resp = try await postForm(urlString: Self.tokenEndpoint, form: payload)
    if resp.statusCode == 200 {
      guard let tokens = try? JSONDecoder().decode(TokenPayload.self, from: resp.data),
        !tokens.accessToken.isEmpty, tokens.tokenType.lowercased() == "bearer",
        tokens.expiresIn > 0
      else { throw ChatGPTAuthError.network }
      return .tokens(tokens)
    }
    if Self.isTransient(resp.statusCode) { throw ChatGPTAuthError.network }
    return .refused((try? JSONDecoder().decode(RefusalPayload.self, from: resp.data))?.error)
  }

  private func getJSON(urlString: String) async throws -> Data {
    guard let url = URL(string: urlString) else { throw ChatGPTAuthError.network }
    var req = URLRequest(url: url)
    req.httpMethod = "GET"
    req.setValue("application/json", forHTTPHeaderField: "Accept")
    let resp = try await send(req)
    guard resp.statusCode == 200 else { throw ChatGPTAuthError.network }
    return resp.data
  }

  private func postForm(urlString: String, form: [String: String]) async throws -> HTTPDataResponse
  {
    guard let url = URL(string: urlString) else { throw ChatGPTAuthError.network }
    var req = URLRequest(url: url)
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Accept")
    req.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
    req.httpBody = Data(Self.encodeForm(form).utf8)
    return try await send(req)
  }

  private func send(_ request: URLRequest) async throws -> HTTPDataResponse {
    if Task.isCancelled { throw ChatGPTAuthError.cancelled }
    do { return try await transport.send(request) } catch let error as ChatGPTAuthError {
      throw error
    } catch { throw Task.isCancelled ? ChatGPTAuthError.cancelled : ChatGPTAuthError.network }
  }

  private func makeSession(
    from tokens: TokenPayload, requestedAt: Date, previous: ChatGPTSession?
  ) -> ChatGPTSession {
    let scopes =
      tokens.scope?.split(whereSeparator: { $0.isWhitespace }).map(String.init)
      ?? previous?.scopes ?? []
    return ChatGPTSession(
      accessToken: tokens.accessToken, refreshToken: tokens.refreshToken,
      scopes: scopes, expiresAt: requestedAt.addingTimeInterval(tokens.expiresIn)
    )
  }

  private static func isTransient(_ status: Int) -> Bool {
    status == 408 || status == 429 || status >= 500
  }

  private static func isValidOpenAIEndpoint(_ raw: String) -> Bool {
    guard let url = URL(string: raw),
      url.scheme == "https", url.host == "auth.openai.com",
      url.port == nil, url.user == nil, url.password == nil
    else { return false }
    return true
  }

  private static func encodeForm(_ form: [String: String]) -> String {
    var allowed = CharacterSet.alphanumerics
    allowed.insert(charactersIn: "-._~")
    return form.keys.sorted().map { key in
      let k = key.addingPercentEncoding(withAllowedCharacters: allowed) ?? key
      let v = (form[key] ?? "").addingPercentEncoding(withAllowedCharacters: allowed) ?? ""
      return "\(k)=\(v)"
    }.joined(separator: "&")
  }
}
