import Foundation
import Synchronization
import Testing

@testable import YakusuCore

private final class CountingSecretStore: SecretStore, Sendable {
  private struct State: Sendable {
    var storage: [String: String]
    var getCounts: [String: Int] = [:]
    var setCounts: [String: Int] = [:]
    var deleteCounts: [String: Int] = [:]
  }

  private let state: Mutex<State>

  init(initial: [String: String] = [:]) {
    self.state = Mutex(State(storage: initial))
  }

  func get(account: String) throws -> String? {
    state.withLock { state in
      state.getCounts[account, default: 0] += 1
      return state.storage[account]
    }
  }

  func set(_ secret: String, account: String) throws {
    state.withLock { state in
      state.setCounts[account, default: 0] += 1
      state.storage[account] = secret
    }
  }

  func delete(account: String) throws {
    state.withLock { state in
      state.deleteCounts[account, default: 0] += 1
      _ = state.storage.removeValue(forKey: account)
    }
  }

  func getCount(for account: String) -> Int {
    state.withLock { $0.getCounts[account, default: 0] }
  }

  func setCount(for account: String) -> Int {
    state.withLock { $0.setCounts[account, default: 0] }
  }

  func deleteCount(for account: String) -> Int {
    state.withLock { $0.deleteCounts[account, default: 0] }
  }

  func rawValue(for account: String) -> String? {
    state.withLock { $0.storage[account] }
  }
}

private func makeTempVaultURL() throws -> (dir: URL, vaultURL: URL) {
  let dir = FileManager.default.temporaryDirectory
    .appendingPathComponent("yakusu-vault-tests-\(UUID().uuidString)", isDirectory: true)
  try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
  return (dir, dir.appendingPathComponent("secrets.vault.json"))
}

@Suite("EncryptedVaultSecretStore")
struct EncryptedVaultTests {
  @Test("Round-trips secrets with 0600 permissions and ciphertext-only vault file")
  func roundTripPermissionsAndCiphertext() throws {
    let (dir, vaultURL) = try makeTempVaultURL()
    defer { try? FileManager.default.removeItem(at: dir) }

    let keyStore = CountingSecretStore()
    let vault = EncryptedVaultSecretStore(vaultURL: vaultURL, keyStore: keyStore)

    let openAIKey = "sk-test-super-secret-openai-998877"
    let groqKey = "gsk-test-super-secret-groq-112233"

    try vault.set(openAIKey, account: "openai")
    try vault.set(groqKey, account: "groq")

    #expect(try vault.get(account: "openai") == openAIKey)
    #expect(try vault.get(account: "groq") == groqKey)
    #expect(try vault.get(account: "missing") == nil)

    // Verify 0600 file permissions
    let attrs = try FileManager.default.attributesOfItem(atPath: vaultURL.path)
    let perms = (attrs[.posixPermissions] as? NSNumber)?.intValue
    #expect(perms == 0o600)

    // Verify raw vault JSON has version 1 and does not contain plaintext secrets
    let rawData = try Data(contentsOf: vaultURL)
    let rawText = String(decoding: rawData, as: UTF8.self)
    #expect(!rawText.contains(openAIKey))
    #expect(!rawText.contains(groqKey))
    #expect(!rawText.contains("openai"))
    #expect(!rawText.contains("groq"))

    let json = try #require(
      try JSONSerialization.jsonObject(with: rawData) as? [String: Any]
    )
    #expect(json["version"] as? Int == 1)
    #expect((json["sealed"] as? String)?.isEmpty == false)

    // Reopen a fresh instance with the same keyStore and verify persistence
    let reopened = EncryptedVaultSecretStore(vaultURL: vaultURL, keyStore: keyStore)
    #expect(try reopened.get(account: "openai") == openAIKey)
    #expect(try reopened.get(account: "groq") == groqKey)

    // Delete one secret and verify the other remains
    try reopened.delete(account: "openai")
    #expect(try reopened.get(account: "openai") == nil)
    #expect(try reopened.get(account: "groq") == groqKey)
  }

  @Test("Caches master key in memory so keyStore is read at most once per instance")
  func cachesMasterKeyInMemory() throws {
    let (dir, vaultURL) = try makeTempVaultURL()
    defer { try? FileManager.default.removeItem(at: dir) }

    let keyStore = CountingSecretStore()
    let first = EncryptedVaultSecretStore(vaultURL: vaultURL, keyStore: keyStore)

    try first.set("secret-a", account: "a")
    try first.set("secret-b", account: "b")
    #expect(try first.get(account: "a") == "secret-a")
    #expect(try first.get(account: "b") == "secret-b")
    try first.delete(account: "a")

    #expect(keyStore.getCount(for: "master-key") == 1)
    #expect(keyStore.setCount(for: "master-key") == 1)

    // Fresh instance loads existing master-key from keyStore exactly once
    let second = EncryptedVaultSecretStore(vaultURL: vaultURL, keyStore: keyStore)
    #expect(try second.get(account: "b") == "secret-b")
    try second.set("secret-c", account: "c")
    #expect(try second.get(account: "c") == "secret-c")

    #expect(keyStore.getCount(for: "master-key") == 2)
    #expect(keyStore.setCount(for: "master-key") == 1)
  }

  @Test("Migrates legacy secrets one time and removes them from legacyStore")
  func migratesLegacySecretsOnce() throws {
    let (dir, vaultURL) = try makeTempVaultURL()
    defer { try? FileManager.default.removeItem(at: dir) }

    let keyStore = CountingSecretStore()
    let legacyStore = CountingSecretStore(initial: [
      "openai": "sk-legacy-migrated-key",
      "groq": "gsk-legacy-to-delete",
    ])
    let vault = EncryptedVaultSecretStore(
      vaultURL: vaultURL,
      keyStore: keyStore,
      legacyStore: legacyStore
    )

    // First get migrates openai into the vault and removes it from legacyStore
    #expect(try vault.get(account: "openai") == "sk-legacy-migrated-key")
    #expect(legacyStore.rawValue(for: "openai") == nil)
    #expect(legacyStore.getCount(for: "openai") == 1)
    #expect(legacyStore.deleteCount(for: "openai") == 1)

    // Subsequent get reads from vault without touching legacyStore again
    #expect(try vault.get(account: "openai") == "sk-legacy-migrated-key")
    #expect(legacyStore.getCount(for: "openai") == 1)

    // Deleting an unmigrated key also cleans up legacyStore
    try vault.delete(account: "groq")
    #expect(legacyStore.rawValue(for: "groq") == nil)
    #expect(try vault.get(account: "groq") == nil)
  }

  @Test("Fails closed on corrupted vault file without overwriting it")
  func failsClosedOnCorruptedVault() throws {
    let (dir, vaultURL) = try makeTempVaultURL()
    defer { try? FileManager.default.removeItem(at: dir) }

    let keyStore = CountingSecretStore()
    let initial = EncryptedVaultSecretStore(vaultURL: vaultURL, keyStore: keyStore)
    try initial.set("important-secret", account: "openai")

    // Case 1: Malformed JSON
    let malformedData = Data("not-valid-json{{{".utf8)
    try malformedData.write(to: vaultURL, options: .atomic)

    let vault1 = EncryptedVaultSecretStore(vaultURL: vaultURL, keyStore: keyStore)
    #expect(throws: KeychainError.invalidData) { _ = try vault1.get(account: "openai") }
    #expect(throws: KeychainError.invalidData) { try vault1.set("new-val", account: "openai") }
    #expect(throws: KeychainError.invalidData) { try vault1.delete(account: "openai") }
    #expect(try Data(contentsOf: vaultURL) == malformedData)

    // Case 2: Unsupported version
    let wrongVersionData = Data(#"{"version": 99, "sealed": "AAAA"}"#.utf8)
    try wrongVersionData.write(to: vaultURL, options: .atomic)

    let vault2 = EncryptedVaultSecretStore(vaultURL: vaultURL, keyStore: keyStore)
    #expect(throws: KeychainError.invalidData) { _ = try vault2.get(account: "openai") }
    #expect(throws: KeychainError.invalidData) { try vault2.set("new-val", account: "openai") }
    #expect(try Data(contentsOf: vaultURL) == wrongVersionData)
  }

  @Test("Fails closed when master key is missing for an existing vault without overwriting")
  func failsClosedWhenMasterKeyMissing() throws {
    let (dir, vaultURL) = try makeTempVaultURL()
    defer { try? FileManager.default.removeItem(at: dir) }

    let keyStore = CountingSecretStore()
    let vault = EncryptedVaultSecretStore(vaultURL: vaultURL, keyStore: keyStore)
    try vault.set("precious-secret", account: "openai")

    let originalVaultData = try Data(contentsOf: vaultURL)

    // Simulate master-key deletion from Keychain
    try keyStore.delete(account: "master-key")

    let reopened = EncryptedVaultSecretStore(vaultURL: vaultURL, keyStore: keyStore)
    #expect(throws: KeychainError.invalidData) { _ = try reopened.get(account: "openai") }
    #expect(throws: KeychainError.invalidData) { try reopened.set("overwrite", account: "openai") }
    #expect(throws: KeychainError.invalidData) { try reopened.delete(account: "openai") }

    // Vault file must remain untouched and no new master-key should be generated
    #expect(try Data(contentsOf: vaultURL) == originalVaultData)
    #expect(keyStore.rawValue(for: "master-key") == nil)
  }
}
