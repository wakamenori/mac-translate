import Foundation

public actor ChatGPTAuthStore {
  public static let indexFileName = "chatgpt-native-accounts.json"
  private static let refreshMarginSeconds: TimeInterval = 60

  private let persistence: ChatGPTAuthPersistence
  private let oauth: ChatGPTOAuth
  private let now: @Sendable () -> Date

  private var loaded = false
  private var hostId: String?
  private var entries: [ChatGPTAccountEntry] = []
  private var inFlightRefreshes: [String: Task<String, Error>] = [:]
  private var inFlightSignOuts: [String: Task<ChatGPTRevocation, Error>] = [:]
  private var signOutEpochs: [String: UInt64] = [:]

  public init(
    directory: URL,
    secrets: any SecretStore = KeychainSecretStore(service: "local.yakusu.native"),
    oauth: ChatGPTOAuth = ChatGPTOAuth(),
    now: @escaping @Sendable () -> Date = { Date() }
  ) {
    self.persistence = ChatGPTAuthPersistence(
      indexURL: directory.appendingPathComponent(Self.indexFileName),
      secrets: secrets
    )
    self.oauth = oauth
    self.now = now
  }

  public static func secretAccountKey(for id: String) -> String {
    ChatGPTAuthPersistence.secretAccountKey(for: id)
  }

  public func load() throws {
    if !loaded {
      if let loadedState = try persistence.loadIndex() {
        hostId = loadedState.hostId
        entries = loadedState.entries
      }
      loaded = true
      return
    }
    reloadLockedEntries()
  }

  private func reloadLockedEntries() {
    for idx in entries.indices where entries[idx].registration == nil {
      if let reg = persistence.readSecret(id: entries[idx].id) {
        entries[idx].registration = reg
        entries[idx].label = reg.label
      }
    }
  }

  public func accounts() throws -> [ChatGPTAccount] {
    try load()
    return entries.enumerated().map { index, entry in
      guard let reg = entry.registration else {
        return ChatGPTAccount(
          id: entry.id, label: "読み込めないアカウント (\(index + 1))", status: .locked
        )
      }
      let status: ChatGPTAccountStatus =
        if entry.unsavedSignOut != nil {
          .signOutFailed
        } else if inFlightSignOuts[entry.id] != nil {
          .signedOut
        } else {
          connectionStatus(for: reg)
        }
      return ChatGPTAccount(id: entry.id, label: reg.label, status: status)
    }
  }

  public func validAccessToken(accountId: String) async throws -> String {
    try load()
    let usable = try usableSession(for: accountId)
    if isFresh(usable.session) { return usable.session.accessToken }

    let refreshTask: Task<String, Error>
    if let existing = inFlightRefreshes[accountId] {
      refreshTask = existing
    } else {
      let epoch = signOutEpochs[accountId, default: 0]
      let task = Task<String, Error> {
        defer { self.clearRefresh(accountId: accountId) }
        return try await self.performRefresh(accountId: accountId, expectedEpoch: epoch)
      }
      inFlightRefreshes[accountId] = task
      refreshTask = task
    }
    return try await ChatGPTAuthHelpers.awaitRespectingCallerCancellation(refreshTask)
  }

  public func signIn(
    accountId: String? = nil,
    timeout: Duration = .seconds(300),
    openURL: @escaping @Sendable (URL) async throws -> Void
  ) async throws -> ChatGPTAccount {
    try load()
    let target = try accountId.map { try requireUnlockedRegistration(id: $0) }
    let targetEpoch = target.map { signOutEpochs[$0.id, default: 0] }
    let resolvedHostId = try ensureHostId()
    _ = try await oauth.signingKeys()

    let (clientId, exchange, nonce) = try await requestGrant(
      hostId: resolvedHostId, target: target, requestedClientId: target?.clientId,
      timeout: timeout, openURL: openURL
    )
    let claims = try await oauth.verifyIDToken(
      exchange.idToken, clientId: clientId, expectedNonce: nonce
    )
    if let target, target.subject != claims.subject { throw ChatGPTAuthError.auth }

    do { try Task.checkCancellation() } catch { throw ChatGPTAuthError.cancelled }
    if let target {
      let exists = entries.contains(where: { $0.id == target.id })
      let epochMatches = signOutEpochs[target.id, default: 0] == targetEpoch
      guard exists, epochMatches else { throw ChatGPTAuthError.cancelled }
    }

    let id = target?.id ?? UUID().uuidString.lowercased()
    let reg = ChatGPTRegistrationSecret(
      id: id, clientId: clientId, subject: claims.subject,
      email: claims.email ?? target?.email,
      label: target?.label ?? makeLabel(preferred: claims.email),
      credentials: .active(idToken: exchange.idToken, session: exchange.session)
    )
    try persist(registration: reg)
    guard let account = try accounts().first(where: { $0.id == id }) else {
      throw ChatGPTAuthError.storage
    }
    return account
  }

  public func signOut(accountId: String) async throws -> ChatGPTRevocation {
    try load()
    if let running = inFlightSignOuts[accountId] { return try await running.value }
    signOutEpochs[accountId, default: 0] &+= 1
    let task = Task<ChatGPTRevocation, Error> {
      defer { self.clearSignOut(accountId: accountId) }
      return try await self.performSignOut(accountId: accountId)
    }
    inFlightSignOuts[accountId] = task
    return try await task.value
  }

  public func removeRegistration(accountId: String) throws {
    try load()
    signOutEpochs[accountId, default: 0] &+= 1
    guard let idx = entries.firstIndex(where: { $0.id == accountId }) else { return }
    let entry = entries[idx]
    if entry.unsavedSignOut != nil { throw ChatGPTAuthError.auth }
    if let reg = entry.registration, case .active(_, let session) = reg.credentials, session != nil
    {
      throw ChatGPTAuthError.auth
    }
    guard let hostId else { throw ChatGPTAuthError.storage }
    try persistence.deleteSecret(id: accountId)
    var updated = entries
    updated.remove(at: idx)
    try persistence.writeIndex(hostId: hostId, entries: updated)
    entries = updated
  }

  private func clearRefresh(accountId: String) { inFlightRefreshes.removeValue(forKey: accountId) }
  private func clearSignOut(accountId: String) { inFlightSignOuts.removeValue(forKey: accountId) }

  private func performRefresh(accountId: String, expectedEpoch: UInt64) async throws -> String {
    let usable = try usableSession(for: accountId)
    if isFresh(usable.session) { return usable.session.accessToken }

    let outcome: ChatGPTRefreshOutcome
    do {
      outcome = try await oauth.refresh(
        clientId: usable.registration.clientId, subject: usable.registration.subject,
        idToken: usable.idToken, session: usable.session
      )
    } catch ChatGPTAuthError.network where now() < usable.session.expiresAt {
      guard signOutEpochs[accountId, default: 0] == expectedEpoch else {
        throw ChatGPTAuthError.auth
      }
      return usable.session.accessToken
    }

    guard signOutEpochs[accountId, default: 0] == expectedEpoch,
      var next = entries.first(where: { $0.id == accountId })?.registration,
      case .active = next.credentials
    else { throw ChatGPTAuthError.auth }

    switch outcome {
    case .active(let newIdToken, let newSession):
      next.credentials = .active(idToken: newIdToken, session: newSession)
      try saveSecretAndUpdate(next, signOutFallback: nil)
      if newSession.pendingIdToken != nil || now() >= newSession.expiresAt {
        throw ChatGPTAuthError.network
      }
      return newSession.accessToken
    case .expired(let idToken):
      next.credentials = .active(idToken: idToken, session: nil)
      try saveSecretAndUpdate(next, signOutFallback: nil)
      throw ChatGPTAuthError.auth
    }
  }

  private func performSignOut(accountId: String) async throws -> ChatGPTRevocation {
    guard let idx = entries.firstIndex(where: { $0.id == accountId }) else { return .confirmed }
    guard var reg = entries[idx].registration else { throw ChatGPTAuthError.storage }
    let refreshToken: String? =
      if case .active(_, let session) = reg.credentials { session?.refreshToken } else { nil }
    let clientId = reg.clientId
    let existingUnsaved = entries[idx].unsavedSignOut
    reg.credentials = .signedOut
    try saveSecretAndUpdate(reg, signOutFallback: existingUnsaved ?? .unconfirmed)
    if let hostId { try persistence.writeIndex(hostId: hostId, entries: entries) }

    if let refreshToken, !refreshToken.isEmpty {
      return await oauth.revoke(clientId: clientId, refreshToken: refreshToken)
    }
    return existingUnsaved ?? .confirmed
  }

  private func requestGrant(
    hostId: String, target: ChatGPTRegistrationSecret?, requestedClientId: String?,
    timeout: Duration, openURL: @escaping @Sendable (URL) async throws -> Void
  ) async throws -> (clientId: String, exchange: ChatGPTExchangeResult, nonce: String) {
    var nextRequested = requestedClientId
    for attempt in 0..<2 {
      let state = ChatGPTAuthHelpers.randomBase64URL()
      let nonce = ChatGPTAuthHelpers.randomBase64URL()
      let verifier = ChatGPTAuthHelpers.randomBase64URL()
      let loopback = try await ChatGPTLoopbackServer.start(
        state: state, requestedClientId: nextRequested, timeout: timeout
      )
      let callback: ChatGPTLoopbackResult
      do {
        let idTokenHint: String? =
          if case .active(let token, _) = target?.credentials { token } else { nil }
        let url = ChatGPTOAuth.authorizeURL(
          registeredClientId: nextRequested, idTokenHint: idTokenHint, loginHint: target?.email,
          hostId: hostId, redirectURI: loopback.redirectURI, state: state, nonce: nonce,
          verifier: verifier,
          askConsent: target.map { connectionStatus(for: $0) == .consent } ?? false
        )
        try await openURL(url)
        callback = try await loopback.waitForCallback()
      } catch {
        loopback.close()
        throw (error as? ChatGPTAuthError) ?? .auth
      }
      if target == nil, entries.contains(where: { $0.registration?.clientId == callback.clientId })
      {
        throw ChatGPTAuthError.auth
      }
      if let exchange = try await oauth.exchange(
        clientId: callback.clientId, code: callback.code,
        verifier: verifier, redirectURI: loopback.redirectURI
      ) {
        return (callback.clientId, exchange, nonce)
      }
      if attempt == 0 { nextRequested = callback.clientId }
    }
    throw ChatGPTAuthError.auth
  }

  private func isFresh(_ session: ChatGPTSession) -> Bool {
    guard session.pendingIdToken == nil else { return false }
    let margin = session.refreshToken == nil ? 0 : Self.refreshMarginSeconds
    return now() < session.expiresAt.addingTimeInterval(-margin)
  }

  private func connectionStatus(for reg: ChatGPTRegistrationSecret) -> ChatGPTAccountStatus {
    guard case .active(_, let session?) = reg.credentials else { return .signedOut }
    return ChatGPTOAuth.planScopes.allSatisfy { session.scopes.contains($0) } ? .ready : .consent
  }

  private func usableSession(for id: String) throws -> (
    registration: ChatGPTRegistrationSecret, idToken: String, session: ChatGPTSession
  ) {
    let reg = try requireUnlockedRegistration(id: id)
    if inFlightSignOuts[id] != nil { throw ChatGPTAuthError.auth }
    guard case .active(let idToken, let session?) = reg.credentials else {
      throw ChatGPTAuthError.auth
    }
    guard ChatGPTOAuth.planScopes.allSatisfy({ session.scopes.contains($0) }) else {
      throw ChatGPTAuthError.consent
    }
    return (reg, idToken, session)
  }

  private func requireUnlockedRegistration(id: String) throws -> ChatGPTRegistrationSecret {
    guard let entry = entries.first(where: { $0.id == id }) else { throw ChatGPTAuthError.auth }
    guard let reg = entry.registration else { throw ChatGPTAuthError.storage }
    return reg
  }

  private func persist(registration: ChatGPTRegistrationSecret) throws {
    guard let hostId else { throw ChatGPTAuthError.storage }
    try persistence.saveSecret(registration)
    var updated = entries
    let entry = ChatGPTAccountEntry(
      id: registration.id, label: registration.label, registration: registration
    )
    if let idx = updated.firstIndex(where: { $0.id == registration.id }) {
      updated[idx] = entry
    } else {
      updated.append(entry)
    }
    try persistence.writeIndex(hostId: hostId, entries: updated)
    entries = updated
  }

  private func saveSecretAndUpdate(
    _ reg: ChatGPTRegistrationSecret, signOutFallback: ChatGPTRevocation?
  ) throws {
    let idx = entries.firstIndex(where: { $0.id == reg.id })
    do {
      try persistence.saveSecret(reg)
      if let idx {
        entries[idx].registration = reg
        entries[idx].unsavedSignOut = nil
      }
    } catch {
      if let idx {
        entries[idx].registration = reg
        if let signOutFallback { entries[idx].unsavedSignOut = signOutFallback }
      }
      throw ChatGPTAuthError.storage
    }
  }

  private func ensureHostId() throws -> String {
    if let hostId { return hostId }
    let fresh = "urn:uuid:\(UUID().uuidString.lowercased())"
    hostId = fresh
    try persistence.writeIndex(hostId: fresh, entries: entries)
    return fresh
  }

  private func makeLabel(preferred: String?) -> String {
    let base = preferred?.isEmpty == false ? preferred! : "ChatGPT"
    let used = Set(entries.map(\.label))
    if !used.contains(base) && !entries.contains(where: { $0.registration == nil }) { return base }
    var n = entries.count + 1
    while used.contains("\(base) (\(n))") { n += 1 }
    return "\(base) (\(n))"
  }
}
