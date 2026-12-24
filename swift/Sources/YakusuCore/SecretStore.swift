import Foundation
import Security

public protocol SecretStore: Sendable {
  func get(account: String) throws -> String?
  func set(_ secret: String, account: String) throws
  func delete(account: String) throws
}

public enum KeychainError: Error, Equatable, Sendable {
  case unhandledStatus(OSStatus)
  case invalidData
}

public enum SecretLookupResult: Equatable, Sendable {
  case found(String)
  case missing
  case locked(OSStatus)
  case error(KeychainError)

  public var secretValue: String? {
    if case .found(let value) = self { return value }
    return nil
  }

  public var isAccessFailure: Bool {
    switch self {
    case .locked, .error: true
    case .found, .missing: false
    }
  }
}

extension SecretStore {
  public func lookup(account: String) -> SecretLookupResult {
    do {
      if let value = try get(account: account)?.trimmingCharacters(in: .whitespacesAndNewlines),
        !value.isEmpty
      {
        return .found(value)
      }
      return .missing
    } catch let err as KeychainError {
      if case .unhandledStatus(let status) = err,
        status == errSecInteractionNotAllowed || status == errSecAuthFailed
      {
        return .locked(status)
      }
      return .error(err)
    } catch {
      return .error(.invalidData)
    }
  }
}

public struct KeychainSecretStore: SecretStore, Sendable {
  public let service: String

  public init(service: String = "local.yakusu.native") {
    self.service = service
  }

  public func get(account: String) throws -> String? {
    var query = baseQuery(account: account)
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    query[kSecReturnData as String] = true

    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess else { throw KeychainError.unhandledStatus(status) }
    guard let data = item as? Data, let secret = String(data: data, encoding: .utf8) else {
      throw KeychainError.invalidData
    }
    return secret
  }

  public func set(_ secret: String, account: String) throws {
    let data = Data(secret.utf8)
    var addQuery = baseQuery(account: account)
    addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
    addQuery[kSecValueData as String] = data

    let addStatus = SecItemAdd(addQuery as CFDictionary, nil)
    if addStatus == errSecSuccess { return }
    if addStatus == errSecDuplicateItem {
      let attrs: [String: Any] = [
        kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlock,
        kSecValueData as String: data,
      ]
      let updateStatus = SecItemUpdate(
        baseQuery(account: account) as CFDictionary,
        attrs as CFDictionary
      )
      guard updateStatus == errSecSuccess else { throw KeychainError.unhandledStatus(updateStatus) }
      return
    }
    throw KeychainError.unhandledStatus(addStatus)
  }

  public func delete(account: String) throws {
    let status = SecItemDelete(baseQuery(account: account) as CFDictionary)
    if status != errSecSuccess && status != errSecItemNotFound {
      throw KeychainError.unhandledStatus(status)
    }
  }

  private func baseQuery(account: String) -> [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: account,
    ]
  }
}

public final class InMemorySecretStore: SecretStore, @unchecked Sendable {
  private let lock = NSLock()
  private var storage: [String: String]

  public init(initial: [String: String] = [:]) {
    self.storage = initial
  }

  public func get(account: String) throws -> String? {
    lock.withLock { storage[account] }
  }

  public func set(_ secret: String, account: String) throws {
    lock.withLock { storage[account] = secret }
  }

  public func delete(account: String) throws {
    lock.withLock { _ = storage.removeValue(forKey: account) }
  }
}
