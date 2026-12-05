import Foundation

struct Request: Decodable, Sendable {
  enum Operation: Sendable {
    case permissions
    case frontmost
    case copySelection
    case detectLanguage(String)
    case unknown
  }

  let id: Int
  let operation: Operation

  private enum CodingKeys: String, CodingKey {
    case id, op, text
  }

  init(from decoder: any Decoder) throws {
    let values = try decoder.container(keyedBy: CodingKeys.self)
    id = try values.decode(Int.self, forKey: .id)
    switch try values.decode(String.self, forKey: .op) {
    case "permissions": operation = .permissions
    case "frontmost": operation = .frontmost
    case "copySelection": operation = .copySelection
    case "detectLanguage":
      operation = .detectLanguage(try values.decodeIfPresent(String.self, forKey: .text) ?? "")
    default: operation = .unknown
    }
  }
}

struct Response<Result: Encodable>: Encodable {
  let id: Int
  let result: Result
}

struct Permissions: Encodable {
  let accessibility: Bool
  let postEvent: Bool
}

struct Frontmost: Encodable {
  let bundleId: String
}

struct Language: Encodable, Sendable {
  let language: String?
  let confidence: Double

  func encode(to encoder: any Encoder) throws {
    var values = encoder.container(keyedBy: CodingKeys.self)
    try values.encode(language, forKey: .language)
    try values.encode(confidence, forKey: .confidence)
  }

  private enum CodingKeys: String, CodingKey {
    case language, confidence
  }
}

struct UnknownOperation: Encodable {
  let error = "unknown-operation"
}

enum CaptureFailure: String, Error {
  case busy
  case noPermission = "no-permission"
  case passwordManager = "password-manager"
  case modifiersHeld = "modifiers-held"
  case unreadableClipboard = "unreadable-clipboard"
  case changedBeforeCopy = "changed-before-copy"
  case eventFailed = "event-failed"
  case notChanged = "not-changed"
  case concealed
  case noText = "no-text"
  case changedWhileReading = "changed-while-reading"
}

enum CaptureResult: Encodable {
  case success(String)
  case failure(CaptureFailure)

  func encode(to encoder: any Encoder) throws {
    var values = encoder.container(keyedBy: CodingKeys.self)
    switch self {
    case .success(let text):
      try values.encode(true, forKey: .ok)
      try values.encode(text, forKey: .text)
    case .failure(let reason):
      try values.encode(false, forKey: .ok)
      try values.encode(reason.rawValue, forKey: .reason)
    }
  }

  private enum CodingKeys: String, CodingKey {
    case ok, text, reason
  }
}
