import Foundation
import Security
import Synchronization

internal enum ChatGPTAuthHelpers {
  static func randomBase64URL() -> String {
    var bytes = [UInt8](repeating: 0, count: 32)
    _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
    return JWKSVerifier.base64URLEncode(Data(bytes))
  }

  static func awaitRespectingCallerCancellation(
    _ sharedTask: Task<String, Error>
  ) async throws -> String {
    if Task.isCancelled { throw ChatGPTAuthError.cancelled }
    let box = Mutex<CheckedContinuation<String, Error>?>(nil)
    return try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        box.withLock { $0 = continuation }
        Task {
          let result = await sharedTask.result
          box.withLock { c -> CheckedContinuation<String, Error>? in
            let cur = c
            c = nil
            return cur
          }?.resume(with: result)
        }
      }
    } onCancel: {
      box.withLock { c -> CheckedContinuation<String, Error>? in
        let cur = c
        c = nil
        return cur
      }?.resume(throwing: ChatGPTAuthError.cancelled)
    }
  }
}

internal struct ChatGPTAccountIndex: Codable {
  struct Item: Codable {
    let id: String
    var label: String
  }
  let version: Int
  var hostId: String
  var accounts: [Item]
}

internal enum ChatGPTCredentialsState: Codable {
  case signedOut
  case active(idToken: String, session: ChatGPTSession?)
}

internal struct ChatGPTRegistrationSecret: Codable {
  let id: String
  let clientId: String
  let subject: String
  var email: String?
  var label: String
  var credentials: ChatGPTCredentialsState
}

internal struct ChatGPTAccountEntry {
  let id: String
  var label: String
  var registration: ChatGPTRegistrationSecret?
  var unsavedSignOut: ChatGPTRevocation?
}

internal struct ChatGPTAuthPersistence: Sendable {
  let indexURL: URL
  let secrets: any SecretStore

  static func secretAccountKey(for id: String) -> String {
    "chatgpt.account.\(id)"
  }

  func loadIndex() throws -> (hostId: String, entries: [ChatGPTAccountEntry])? {
    guard FileManager.default.fileExists(atPath: indexURL.path) else { return nil }
    let data: Data
    do { data = try Data(contentsOf: indexURL) } catch { throw ChatGPTAuthError.storage }
    guard let index = try? JSONDecoder().decode(ChatGPTAccountIndex.self, from: data),
      index.version == 1, !index.hostId.isEmpty,
      Set(index.accounts.map(\.id)).count == index.accounts.count
    else { throw ChatGPTAuthError.storage }

    let entries = index.accounts.map { item in
      let reg = readSecret(id: item.id)
      return ChatGPTAccountEntry(id: item.id, label: reg?.label ?? item.label, registration: reg)
    }
    return (index.hostId, entries)
  }

  func readSecret(id: String) -> ChatGPTRegistrationSecret? {
    guard case .found(let raw) = secrets.lookup(account: Self.secretAccountKey(for: id)),
      let data = raw.data(using: .utf8),
      let reg = try? JSONDecoder().decode(ChatGPTRegistrationSecret.self, from: data),
      reg.id == id
    else { return nil }
    return reg
  }

  func saveSecret(_ registration: ChatGPTRegistrationSecret) throws {
    guard let data = try? JSONEncoder().encode(registration),
      let encoded = String(data: data, encoding: .utf8)
    else { throw ChatGPTAuthError.storage }
    do {
      try secrets.set(encoded, account: Self.secretAccountKey(for: registration.id))
    } catch {
      throw ChatGPTAuthError.storage
    }
  }

  func deleteSecret(id: String) throws {
    do {
      try secrets.delete(account: Self.secretAccountKey(for: id))
    } catch {
      throw ChatGPTAuthError.storage
    }
  }

  func writeIndex(hostId: String, entries: [ChatGPTAccountEntry]) throws {
    let index = ChatGPTAccountIndex(
      version: 1,
      hostId: hostId,
      accounts: entries.map { ChatGPTAccountIndex.Item(id: $0.id, label: $0.label) }
    )
    do {
      try AtomicFileWriter.writePrivate(try JSONEncoder().encode(index), to: indexURL)
    } catch {
      throw ChatGPTAuthError.storage
    }
  }
}
