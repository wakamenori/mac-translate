import AppKit
import Foundation
import Observation
import YakusuCore

@MainActor
@Observable
final class AppModel {
  let settingsStore: SettingsStore
  let studyStore: StudyStore
  let chatGPTAuthStore: ChatGPTAuthStore
  let chatGPTSocketPool: ChatGPTSocketPool
  let apiTransport: any TranslationTransport
  let overrideTransport: (any TranslationTransport)?

  var session: TranslationSession = .initial
  var draftText: String = ""
  var settings: AppSettings
  var keyAvailability: [APIProvider: Bool]
  var studySummary: StudySummary
  var hoveredPhrase: String?
  var toastMessage: String?
  var settingsOpen = false
  var openAIKeyInput = ""
  var groqKeyInput = ""
  var hotKeyStatus: [HotKeyAction: Bool] = [:]
  var permissionsStatus: PermissionsStatus = SelectionCapture.permissions()
  var recordingShortcut: HotKeyAction?
  var chatGPTAccounts: [ChatGPTAccount] = []
  var chatGPTSigningIn = false
  var chatGPTStatusMessage: String?
  var selectedChatGPTModel: String = ChatGPTTransport.socketModel
  var chatGPTPanelSelected = false

  let selectionCapture = SelectionCapture()
  var captureTask: Task<Void, Never>?
  var translationTask: Task<Void, Never>?
  var explanationTasks: [String: Task<Void, Never>] = [:]
  var chatGPTSignInTask: Task<Void, Never>?
  var lastEscapeTime: Date?
  var onShortcutsChanged: ((ShortcutPreferences) -> Void)?
  var onSuspendHotKeys: (() -> Void)?
  var onResumeHotKeys: (() -> Void)?

  init(
    settingsStore: SettingsStore? = nil,
    studyStore: StudyStore? = nil,
    chatGPTAuthStore: ChatGPTAuthStore? = nil,
    chatGPTSocketPool: ChatGPTSocketPool = ChatGPTSocketPool(),
    translationTransport: (any TranslationTransport)? = nil
  ) {
    let appSupportDir = Self.defaultAppSupportDir()
    let sharedSecretStore: (any SecretStore)? =
      (settingsStore == nil || chatGPTAuthStore == nil)
      ? Self.makeDefaultSecretStore(directory: appSupportDir)
      : nil
    let store =
      settingsStore
      ?? Self.makeDefaultSettingsStore(
        directory: appSupportDir,
        secretStore: sharedSecretStore
      )
    let resolvedStudyStore =
      studyStore ?? StudyStore(baseDir: appSupportDir.appendingPathComponent("study"))
    self.settingsStore = store
    self.studyStore = resolvedStudyStore
    self.chatGPTAuthStore =
      chatGPTAuthStore
      ?? ChatGPTAuthStore(
        directory: appSupportDir,
        secrets: sharedSecretStore ?? Self.makeDefaultSecretStore(directory: appSupportDir)
      )
    self.chatGPTSocketPool = chatGPTSocketPool
    self.apiTransport = ProviderService(keyLookup: { provider in store.apiKeyLookup(for: provider) }
    )
    self.overrideTransport = translationTransport
    self.settings = store.settings
    self.keyAvailability = store.keyAvailability()
    if case .chatgpt(_, let model) = store.settings.translation {
      self.selectedChatGPTModel = model
      self.chatGPTPanelSelected = true
    }
    self.studySummary =
      (try? resolvedStudyStore.summary())
      ?? StudySummary(
        learningCount: 0,
        masteredCount: 0,
        revisitHints: [],
        logPath: resolvedStudyStore.logURL.path
      )
  }

  // MARK: - Derived State

  var isIdle: Bool { session.content == nil }
  var hasAnyAPIKey: Bool { keyAvailability.values.contains(true) }
  var hasAccessibilityPermission: Bool { permissionsStatus.allGranted }
  var activeMode: SessionMode { session.content?.mode ?? .translate }
  var activeDirection: TranslationDirection {
    session.content?.direction ?? Prompts.directionFromText(draftText)
  }
  var isBusy: Bool { session.canAbort }
  var activeExplanationCard: ExplanationCard? {
    guard let content = session.content, let activeId = content.activeInspectionId else {
      return nil
    }
    return content.explanations.first { $0.id == activeId }
  }
  var selectedSentenceID: String? { activeExplanationCard?.sentenceId }
  var currentFailure: TranslationFailure? {
    if case .error(_, let failure, _) = session.stage { return failure }
    return nil
  }
  var isAborted: Bool {
    if case .aborted = session.stage { return true }
    return false
  }
  var fullTranslationText: String {
    DocumentSegmenter.joinLines(session.lines, text: \.target)
  }

  func sentencePair(id: String) -> SentencePair? {
    for line in session.lines {
      if let pair = line.sentences.first(where: { $0.id == id }) {
        return pair
      }
    }
    return nil
  }

  // MARK: - Actions

  func showToast(_ message: String) {
    toastMessage = message
    Task { @MainActor [weak self] in
      try? await Task.sleep(for: .seconds(1.6))
      if self?.toastMessage == message {
        self?.toastMessage = nil
      }
    }
  }

  func submitDraft(mode: SessionMode) {
    translateText(draftText, mode: mode)
  }

  func translateText(_ raw: String, mode: SessionMode, reuseGeneration: Int? = nil) {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }

    let limited = DocumentSegmenter.limitDocument(trimmed)
    let truncated = trimmed.count > DocumentSegmenter.characterLimit
    let direction = Prompts.directionFromText(limited)
    let resolvedMode: SessionMode = (mode == .read && direction != .enToJa) ? .translate : mode

    startTranslation(
      source: limited,
      direction: direction,
      truncated: truncated,
      mode: resolvedMode,
      reuseGeneration: reuseGeneration
    )
  }

  func retryTranslation() {
    guard let content = session.content else { return }
    startTranslation(
      source: content.source,
      direction: content.direction,
      truncated: content.truncated,
      mode: content.mode
    )
  }

  func startNewDraft() {
    cancelAllTasks()
    let nextGen = session.generation + 1
    session = session.reset(generation: nextGen)
    draftText = ""
    hoveredPhrase = nil
    lastEscapeTime = nil
  }

  func toggleMode() {
    guard let content = session.content else { return }
    if content.direction != .enToJa {
      showToast("リーディングモードは英語の原文で利用できます")
      return
    }
    let nextMode: SessionMode = content.mode == .read ? .translate : .read
    session = session.setMode(nextMode, generation: session.generation)
    hoveredPhrase = nil

    if nextMode == .read, content.activeInspectionId == nil,
      let firstSentence = session.lines.flatMap(\.sentences).first
    {
      inspectSentence(firstSentence.id)
    }
  }

  func copyAllTranslations() {
    let text = fullTranslationText
    guard !text.isEmpty else {
      showToast("コピーする訳文がありません")
      return
    }
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(text, forType: .string)
    showToast("訳文をコピーしました")
  }

  func handleEscapeKey() -> Bool {
    if recordingShortcut != nil {
      cancelShortcutRecording()
      return true
    }
    if settingsOpen {
      closeSettings()
      return true
    }
    guard session.canAbort else { return false }

    let now = Date()
    if let last = lastEscapeTime, now.timeIntervalSince(last) <= 0.5 {
      lastEscapeTime = nil
      abortActiveRequests()
      showToast("リクエストを中断しました")
      return true
    }
    lastEscapeTime = now
    showToast("もう一度 Esc で中断")
    return true
  }

  func abortActiveRequests() {
    cancelAllTasks()
    session = session.abort(generation: session.generation)
  }

  // MARK: - Settings Persistence

  func updateAppearance(_ pref: AppearancePreference) {
    var updated = settings
    updated.appearance = pref
    persistSettings(updated)
  }

  func updateSendKey(_ pref: SendKeyPreference) {
    var updated = settings
    updated.sendKey = pref
    persistSettings(updated)
  }

  func updateTranslation(_ pref: TranslationPreference) {
    var updated = settings
    updated.translation = pref
    persistSettings(updated)
  }

  func saveAPIKey(for provider: APIProvider) {
    let raw = provider == .openai ? openAIKeyInput : groqKeyInput
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    do {
      try settingsStore.setAPIKey(trimmed, for: provider)
      if provider == .openai {
        openAIKeyInput = ""
      } else {
        groqKeyInput = ""
      }
      keyAvailability = settingsStore.keyAvailability()
      let label = provider == .openai ? "OpenAI" : "Groq"
      showToast("\(label) APIキーを保存しました")
    } catch {
      showToast("APIキーの保存に失敗しました")
    }
  }

  func clearAPIKey(for provider: APIProvider) {
    do {
      try settingsStore.setAPIKey(nil, for: provider)
      if provider == .openai {
        openAIKeyInput = ""
      } else {
        groqKeyInput = ""
      }
      keyAvailability = settingsStore.keyAvailability()
      let label = provider == .openai ? "OpenAI" : "Groq"
      showToast("\(label) APIキーを削除しました")
    } catch {
      showToast("APIキーの削除に失敗しました")
    }
  }

  func persistSettings(_ updated: AppSettings) {
    settings = updated
    do {
      try settingsStore.save(updated)
    } catch {
      showToast("設定の保存に失敗しました")
    }
  }
}
