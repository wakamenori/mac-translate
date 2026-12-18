import Foundation

public enum AppearancePreference: String, Codable, Equatable, Sendable, CaseIterable {
  case system
  case light
  case dark
}

public enum SendKeyPreference: String, Codable, Equatable, Sendable, CaseIterable {
  case enter
  case modEnter = "mod-enter"

  public var badge: String {
    switch self {
    case .enter: return "Enter"
    case .modEnter: return "⌘↵"
    }
  }
}

public enum TranslationPreference: Codable, Equatable, Sendable {
  case api
  case chatgpt(accountId: String, model: String)

  private enum CodingKeys: String, CodingKey {
    case kind
    case accountId
    case model
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    let kind = try container.decode(String.self, forKey: .kind)
    switch kind {
    case "api":
      self = .api
    case "chatgpt":
      let accountId = try container.decode(String.self, forKey: .accountId)
      let model = try container.decode(String.self, forKey: .model)
      self = .chatgpt(accountId: accountId, model: model)
    default:
      throw DecodingError.dataCorruptedError(
        forKey: .kind,
        in: container,
        debugDescription: "Unknown translation kind: \(kind)"
      )
    }
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    switch self {
    case .api:
      try container.encode("api", forKey: .kind)
    case .chatgpt(let accountId, let model):
      try container.encode("chatgpt", forKey: .kind)
      try container.encode(accountId, forKey: .accountId)
      try container.encode(model, forKey: .model)
    }
  }
}

public struct ShortcutPreferences: Codable, Equatable, Sendable {
  public var quick: String
  public var read: String
  public var open: String

  private enum CodingKeys: String, CodingKey {
    case quick
    case read
    case open
  }

  public init(
    quick: String = "Command+U",
    read: String = "Command+Shift+U",
    open: String = "Command+Control+J"
  ) {
    self.quick = quick
    self.read = read
    self.open = open
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    let defaults = ShortcutPreferences()
    self.quick = try container.decodeIfPresent(String.self, forKey: .quick) ?? defaults.quick
    self.read = try container.decodeIfPresent(String.self, forKey: .read) ?? defaults.read
    self.open = try container.decodeIfPresent(String.self, forKey: .open) ?? defaults.open
  }
}

public struct AppSettings: Codable, Equatable, Sendable {
  public var translation: TranslationPreference
  public var shortcuts: ShortcutPreferences
  public var sendKey: SendKeyPreference
  public var launchAtLogin: Bool
  public var appearance: AppearancePreference

  private enum CodingKeys: String, CodingKey {
    case translation
    case shortcuts
    case sendKey
    case launchAtLogin
    case appearance
  }

  public init(
    translation: TranslationPreference = .api,
    shortcuts: ShortcutPreferences = ShortcutPreferences(),
    sendKey: SendKeyPreference = .modEnter,
    launchAtLogin: Bool = false,
    appearance: AppearancePreference = .system
  ) {
    self.translation = translation
    self.shortcuts = shortcuts
    self.sendKey = sendKey
    self.launchAtLogin = launchAtLogin
    self.appearance = appearance
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    let defaults = AppSettings.default
    self.translation =
      try container.decodeIfPresent(TranslationPreference.self, forKey: .translation)
      ?? defaults.translation
    self.shortcuts =
      try container.decodeIfPresent(ShortcutPreferences.self, forKey: .shortcuts)
      ?? defaults.shortcuts
    self.sendKey =
      try container.decodeIfPresent(SendKeyPreference.self, forKey: .sendKey)
      ?? defaults.sendKey
    self.launchAtLogin =
      try container.decodeIfPresent(Bool.self, forKey: .launchAtLogin)
      ?? defaults.launchAtLogin
    self.appearance =
      try container.decodeIfPresent(AppearancePreference.self, forKey: .appearance)
      ?? defaults.appearance
  }

  public static let `default` = AppSettings()
}
