import Foundation

public enum EnvLoader {
  public static func parse(_ content: String) -> [String: String] {
    var result: [String: String] = [:]
    for rawLine in content.replacingOccurrences(of: "\r\n", with: "\n")
      .split(separator: "\n", omittingEmptySubsequences: false)
    {
      var line = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
      if line.isEmpty || line.hasPrefix("#") { continue }
      if line.hasPrefix("export ") {
        line = String(line.dropFirst(7)).trimmingCharacters(in: .whitespaces)
      }
      guard let eq = line.firstIndex(of: "=") else { continue }
      let key = line[..<eq].trimmingCharacters(in: .whitespaces)
      guard !key.isEmpty else { continue }
      let rawVal = String(line[line.index(after: eq)...]).trimmingCharacters(in: .whitespaces)
      let value = parseValue(rawVal)
      if !value.isEmpty { result[key] = value }
    }
    return result
  }

  public static func loadKeys(
    from content: String,
    environment: [String: String] = [:]
  ) -> [APIProvider: String] {
    extractKeys(from: parse(content), fallbackEnvironment: environment)
  }

  public static func loadKeys(
    fromFileAt url: URL,
    environment: [String: String] = ProcessInfo.processInfo.environment
  ) -> [APIProvider: String] {
    let parsed = (try? String(contentsOf: url, encoding: .utf8)).map(parse) ?? [:]
    return extractKeys(from: parsed, fallbackEnvironment: environment)
  }

  private static func extractKeys(
    from parsed: [String: String],
    fallbackEnvironment env: [String: String]
  ) -> [APIProvider: String] {
    var keys: [APIProvider: String] = [:]
    if let openai = nonEmpty(env["OPENAI_API_KEY"]) ?? nonEmpty(parsed["OPENAI_API_KEY"]) {
      keys[.openai] = openai
    }
    if let groq = nonEmpty(env["GROQ_API_KEY"]) ?? nonEmpty(parsed["GROQ_API_KEY"]) {
      keys[.groq] = groq
    }
    return keys
  }

  private static func nonEmpty(_ value: String?) -> String? {
    guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty
    else { return nil }
    return trimmed
  }

  private static func parseValue(_ raw: String) -> String {
    guard !raw.isEmpty else { return "" }
    if raw.hasPrefix("\"") {
      var out = ""
      var escaped = false
      for ch in raw.dropFirst() {
        if escaped {
          switch ch {
          case "n": out.append("\n")
          case "r": out.append("\r")
          case "t": out.append("\t")
          case "\"", "\\": out.append(ch)
          default: out.append("\\\(ch)")
          }
          escaped = false
        } else if ch == "\\" {
          escaped = true
        } else if ch == "\"" {
          return out
        } else {
          out.append(ch)
        }
      }
      return out
    }
    if raw.hasPrefix("'") {
      return String(raw.dropFirst().prefix(while: { $0 != "'" }))
    }
    if let hash = raw.range(of: #"\s+#"#, options: .regularExpression) {
      return String(raw[..<hash.lowerBound]).trimmingCharacters(in: .whitespaces)
    }
    return raw.trimmingCharacters(in: .whitespaces)
  }
}

public enum SettingsStoreError: Error, Equatable, Sendable {
  case invalidSnapshotFormat
  case unsupportedVersion(Int)
  case unreadableSnapshot
  case writeFailed(Int32)
}

public final class SettingsStore: @unchecked Sendable {
  public static let snapshotFileName = "settings.snapshot.json"
  private static let supportedVersion = 1

  private let lock = NSLock()
  private let directoryURL: URL
  private let snapshotURL: URL
  private let secretStore: any SecretStore
  private let envKeys: [APIProvider: String]
  private var cachedSettings: AppSettings
  private var lastLoadError: SettingsStoreError?

  public init(
    directoryURL: URL,
    secretStore: any SecretStore = KeychainSecretStore(),
    envKeys: [APIProvider: String] = [:]
  ) {
    self.directoryURL = directoryURL
    self.snapshotURL = directoryURL.appendingPathComponent(Self.snapshotFileName)
    self.secretStore = secretStore
    self.envKeys = envKeys
    do {
      if let (_, loaded) = try Self.readSnapshot(from: snapshotURL) {
        self.cachedSettings = loaded
      } else {
        self.cachedSettings = .default
      }
      self.lastLoadError = nil
    } catch let err as SettingsStoreError {
      self.cachedSettings = .default
      self.lastLoadError = err
    } catch {
      self.cachedSettings = .default
      self.lastLoadError = .unreadableSnapshot
    }
  }

  public var settings: AppSettings { lock.withLock { cachedSettings } }
  public var loadError: SettingsStoreError? { lock.withLock { lastLoadError } }

  public func reload() throws {
    try lock.withLock {
      do {
        if let (_, loaded) = try Self.readSnapshot(from: snapshotURL) {
          cachedSettings = loaded
        } else {
          cachedSettings = .default
        }
        lastLoadError = nil
      } catch let err as SettingsStoreError {
        lastLoadError = err
        throw err
      }
    }
  }

  public func save(_ settings: AppSettings) throws {
    try lock.withLock {
      var rootObject: [String: Any]
      if let (existing, _) = try Self.readSnapshot(from: snapshotURL) {
        rootObject = existing
      } else {
        rootObject = [:]
      }

      let settingsData = try JSONEncoder().encode(settings)
      guard
        let settingsObject = try JSONSerialization.jsonObject(with: settingsData) as? [String: Any]
      else { throw SettingsStoreError.invalidSnapshotFormat }

      rootObject["version"] = Self.supportedVersion
      rootObject["settings"] = settingsObject
      if rootObject["encryptedKeys"] == nil { rootObject["encryptedKeys"] = [String: String]() }

      let outputData = try JSONSerialization.data(
        withJSONObject: rootObject,
        options: [.prettyPrinted, .sortedKeys]
      )
      do {
        try AtomicFileWriter.writePrivate(outputData, to: snapshotURL)
      } catch let err as AtomicFileWriterError {
        switch err {
        case .openFailed(let code), .writeFailed(let code), .syncFailed(let code),
          .closeFailed(let code), .renameFailed(let code):
          throw SettingsStoreError.writeFailed(code)
        }
      }
      cachedSettings = settings
      lastLoadError = nil
    }
  }

  public func apiKeyLookup(for provider: APIProvider) -> SecretLookupResult {
    switch secretStore.lookup(account: provider.rawValue) {
    case .found(let secret):
      return .found(secret)
    case .missing:
      if let envKey = envKeys[provider]?.trimmingCharacters(in: .whitespacesAndNewlines),
        !envKey.isEmpty
      {
        return .found(envKey)
      }
      return .missing
    case .locked(let status):
      return .locked(status)
    case .error(let err):
      return .error(err)
    }
  }

  public func apiKey(for provider: APIProvider) -> String? {
    apiKeyLookup(for: provider).secretValue
  }

  public func setAPIKey(_ key: String?, for provider: APIProvider) throws {
    let trimmed = key?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if trimmed.isEmpty {
      try secretStore.delete(account: provider.rawValue)
    } else {
      try secretStore.set(trimmed, account: provider.rawValue)
    }
  }

  public func keyAvailability() -> [APIProvider: Bool] {
    Dictionary(uniqueKeysWithValues: APIProvider.allCases.map { ($0, apiKey(for: $0) != nil) })
  }

  private static func readSnapshot(from url: URL) throws -> ([String: Any], AppSettings)? {
    let data: Data
    do {
      data = try Data(contentsOf: url)
    } catch {
      if isFileNotFound(error) { return nil }
      throw SettingsStoreError.unreadableSnapshot
    }

    guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw SettingsStoreError.invalidSnapshotFormat
    }
    guard let version = root["version"] as? Int else {
      throw SettingsStoreError.invalidSnapshotFormat
    }
    guard version == supportedVersion else {
      throw SettingsStoreError.unsupportedVersion(version)
    }
    guard let settingsDict = root["settings"],
      let settingsData = try? JSONSerialization.data(withJSONObject: settingsDict),
      let decoded = try? JSONDecoder().decode(AppSettings.self, from: settingsData)
    else {
      throw SettingsStoreError.invalidSnapshotFormat
    }
    return (root, decoded)
  }

  private static func isFileNotFound(_ error: Error) -> Bool {
    let nsError = error as NSError
    if nsError.domain == NSCocoaErrorDomain && nsError.code == NSFileReadNoSuchFileError {
      return true
    }
    if nsError.domain == NSPOSIXErrorDomain && nsError.code == Int(ENOENT) {
      return true
    }
    if let underlying = nsError.userInfo[NSUnderlyingErrorKey] as? Error {
      return isFileNotFound(underlying)
    }
    return false
  }
}
