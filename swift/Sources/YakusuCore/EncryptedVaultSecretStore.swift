import CryptoKit
import Foundation
import Synchronization

public final class EncryptedVaultSecretStore: SecretStore, Sendable {
  private static let supportedVersion = 1
  private static let keyByteCount = 32

  private struct VaultEnvelope: Codable {
    let version: Int
    let sealed: String
  }

  private struct State: Sendable {
    var masterKey: SymmetricKey?
  }

  private let vaultURL: URL
  private let keyStore: any SecretStore
  private let masterKeyAccount: String
  private let legacyStore: (any SecretStore)?
  private let state: Mutex<State>

  public init(
    vaultURL: URL,
    keyStore: any SecretStore = KeychainSecretStore(service: "local.yakusu.native"),
    masterKeyAccount: String = "master-key",
    legacyStore: (any SecretStore)? = nil
  ) {
    self.vaultURL = vaultURL
    self.keyStore = keyStore
    self.masterKeyAccount = masterKeyAccount
    self.legacyStore = legacyStore
    self.state = Mutex(State())
  }

  public func get(account: String) throws -> String? {
    try state.withLock { state in
      let key = try resolveMasterKey(state: &state)
      var secrets = try readVault(using: key) ?? [:]
      if let value = secrets[account] {
        return value
      }
      if let legacyStore, account != masterKeyAccount,
        let legacyValue = try legacyStore.get(account: account), !legacyValue.isEmpty
      {
        secrets[account] = legacyValue
        try writeVault(secrets, using: key)
        try? legacyStore.delete(account: account)
        return legacyValue
      }
      return nil
    }
  }

  public func set(_ secret: String, account: String) throws {
    try state.withLock { state in
      let key = try resolveMasterKey(state: &state)
      var secrets = try readVault(using: key) ?? [:]
      secrets[account] = secret
      try writeVault(secrets, using: key)
    }
  }

  public func delete(account: String) throws {
    try state.withLock { state in
      if FileManager.default.fileExists(atPath: vaultURL.path) {
        let key = try resolveMasterKey(state: &state)
        if var secrets = try readVault(using: key), secrets.removeValue(forKey: account) != nil {
          try writeVault(secrets, using: key)
        }
      }
      if let legacyStore, account != masterKeyAccount {
        try? legacyStore.delete(account: account)
      }
    }
  }

  // MARK: - Private Helpers

  private func resolveMasterKey(state: inout State) throws -> SymmetricKey {
    if let cached = state.masterKey {
      return cached
    }

    if let raw = try keyStore.get(account: masterKeyAccount) {
      let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      guard let keyData = Data(base64Encoded: trimmed), keyData.count == Self.keyByteCount else {
        throw KeychainError.invalidData
      }
      let key = SymmetricKey(data: keyData)
      state.masterKey = key
      return key
    }

    if FileManager.default.fileExists(atPath: vaultURL.path) {
      throw KeychainError.invalidData
    }

    let freshKey = SymmetricKey(size: .bits256)
    let encoded = freshKey.withUnsafeBytes { Data($0).base64EncodedString() }
    try keyStore.set(encoded, account: masterKeyAccount)
    state.masterKey = freshKey
    return freshKey
  }

  private func readVault(using key: SymmetricKey) throws -> [String: String]? {
    let data: Data
    do {
      data = try Data(contentsOf: vaultURL)
    } catch {
      if Self.isFileNotFound(error) { return nil }
      throw KeychainError.invalidData
    }

    let envelope: VaultEnvelope
    do {
      envelope = try JSONDecoder().decode(VaultEnvelope.self, from: data)
    } catch {
      throw KeychainError.invalidData
    }

    guard envelope.version == Self.supportedVersion,
      let combined = Data(base64Encoded: envelope.sealed)
    else {
      throw KeychainError.invalidData
    }

    do {
      let sealedBox = try AES.GCM.SealedBox(combined: combined)
      let plaintext = try AES.GCM.open(sealedBox, using: key)
      return try JSONDecoder().decode([String: String].self, from: plaintext)
    } catch {
      throw KeychainError.invalidData
    }
  }

  private func writeVault(_ secrets: [String: String], using key: SymmetricKey) throws {
    let plaintextEncoder = JSONEncoder()
    plaintextEncoder.outputFormatting = [.sortedKeys]
    let plaintext = try plaintextEncoder.encode(secrets)

    let sealedBox = try AES.GCM.seal(plaintext, using: key)
    guard let combined = sealedBox.combined else {
      throw KeychainError.invalidData
    }

    let envelope = VaultEnvelope(
      version: Self.supportedVersion,
      sealed: combined.base64EncodedString()
    )
    let envelopeEncoder = JSONEncoder()
    envelopeEncoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    let data = try envelopeEncoder.encode(envelope)
    try AtomicFileWriter.writePrivate(data, to: vaultURL)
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
