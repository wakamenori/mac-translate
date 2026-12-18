import AppKit
import Foundation
import YakusuCore

struct RoutingTranslationTransport: TranslationTransport {
  let preference: TranslationPreference
  let apiTransport: any TranslationTransport
  let authStore: ChatGPTAuthStore
  let socketPool: ChatGPTSocketPool

  func translate(_ request: TranslationInput) async throws {
    switch preference {
    case .api: try await apiTransport.translate(request)
    case .chatgpt(let accountId, let model):
      let selection = ChatGPTSelection(accountId: accountId, model: model)
      try await ChatGPTTransport(selection: selection, authStore: authStore, socketPool: socketPool)
        .translate(request)
    }
  }
}

extension AppModel {
  static let chatGPTModels = [ChatGPTTransport.socketModel, "gpt-5.4-mini", "gpt-5.4"]
  static let chatGPTUsageURL = URL(string: "https://chatgpt.com/settings/usage")!

  var activeChatGPTAccountId: String? {
    if case .chatgpt(let id, _) = settings.translation { id } else { nil }
  }
  var isChatGPTModeActive: Bool {
    if case .chatgpt = settings.translation { true } else { false }
  }

  func resolveTranslationTransport() -> any TranslationTransport {
    overrideTransport
      ?? RoutingTranslationTransport(
        preference: settings.translation, apiTransport: apiTransport,
        authStore: chatGPTAuthStore, socketPool: chatGPTSocketPool
      )
  }

  func openSettings() {
    settingsOpen = true
    chatGPTPanelSelected = isChatGPTModeActive
    refreshChatGPTAccounts()
  }

  func switchSettingsTranslationTab(toChatGPT: Bool) {
    chatGPTPanelSelected = toChatGPT
    chatGPTStatusMessage = nil
    if toChatGPT {
      refreshChatGPTAccounts()
      if !isChatGPTModeActive, let ready = chatGPTAccounts.first(where: { $0.status == .ready }) {
        selectChatGPTAccount(ready.id, model: selectedChatGPTModel)
      }
    } else {
      updateTranslation(.api)
      retireChatGPTSockets()
    }
  }

  func refreshChatGPTAccounts() {
    let authStore = chatGPTAuthStore
    Task { @MainActor [weak self] in
      guard let self else { return }
      do {
        self.chatGPTAccounts = try await authStore.accounts()
        if case .chatgpt(_, let model) = self.settings.translation {
          self.selectedChatGPTModel = model
        }
      } catch {
        self.chatGPTStatusMessage = "ChatGPT アカウント一覧の読み込みに失敗しました。"
      }
    }
  }

  func signInChatGPT(accountId: String? = nil) {
    guard !chatGPTSigningIn else { return }
    chatGPTSigningIn = true
    chatGPTStatusMessage = "ブラウザで ChatGPT にサインインしてください..."
    let authStore = chatGPTAuthStore

    chatGPTSignInTask = Task { @MainActor [weak self] in
      guard let self else { return }
      defer {
        self.chatGPTSigningIn = false
        self.chatGPTSignInTask = nil
      }
      do {
        let account = try await authStore.signIn(accountId: accountId) { url in
          await MainActor.run { _ = NSWorkspace.shared.open(url) }
        }
        self.chatGPTStatusMessage = nil
        self.chatGPTAccounts = (try? await authStore.accounts()) ?? [account]
        if self.isChatGPTModeActive || self.chatGPTPanelSelected || !self.hasAnyAPIKey {
          let model =
            Self.chatGPTModels.contains(self.selectedChatGPTModel)
            ? self.selectedChatGPTModel : ChatGPTTransport.socketModel
          self.selectChatGPTAccount(account.id, model: model)
        } else {
          self.warmChatGPTSocketIfNeeded()
        }
        self.showToast("\(account.label) でサインインしました")
      } catch {
        if Task.isCancelled || (error as? ChatGPTAuthError) == .cancelled {
          self.chatGPTStatusMessage = nil
          self.showToast("サインインをキャンセルしました")
          return
        }
        let message = Self.signInErrorMessage(error as? ChatGPTAuthError)
        self.chatGPTStatusMessage = message
        self.showToast(message)
      }
    }
  }

  func cancelChatGPTSignIn() {
    chatGPTSignInTask?.cancel()
    chatGPTSignInTask = nil
    chatGPTSigningIn = false
    chatGPTStatusMessage = nil
  }

  func signOutChatGPT(accountId: String) {
    let (authStore, socketPool) = (chatGPTAuthStore, chatGPTSocketPool)
    let wasActive = activeChatGPTAccountId == accountId
    Task { @MainActor [weak self] in
      guard let self else { return }
      do {
        let revocation = try await authStore.signOut(accountId: accountId)
        if wasActive { await socketPool.closeAll() }
        self.chatGPTAccounts = (try? await authStore.accounts()) ?? self.chatGPTAccounts
        self.chatGPTStatusMessage = nil
        self.showToast(
          revocation == .confirmed
            ? "サインアウトしました" : "サインアウトしました（サーバー側の失効確認は未完了）"
        )
      } catch {
        self.refreshChatGPTAccounts()
        self.chatGPTStatusMessage = "サインアウトに失敗しました。"
        self.showToast("サインアウトに失敗しました")
      }
    }
  }

  func removeChatGPTAccount(accountId: String) {
    let (authStore, socketPool) = (chatGPTAuthStore, chatGPTSocketPool)
    let wasActive = activeChatGPTAccountId == accountId
    let status = chatGPTAccounts.first(where: { $0.id == accountId })?.status
    Task { @MainActor [weak self] in
      guard let self else { return }
      do {
        if status == .ready || status == .consent {
          _ = try await authStore.signOut(accountId: accountId)
        }
        try await authStore.removeRegistration(accountId: accountId)
        if wasActive { await socketPool.closeAll() }
        let updated = (try? await authStore.accounts()) ?? []
        self.chatGPTAccounts = updated
        if wasActive {
          if let fallback = updated.first(where: { $0.status == .ready }) {
            self.selectChatGPTAccount(fallback.id, model: self.selectedChatGPTModel)
          } else {
            self.updateTranslation(.api)
          }
        }
        self.chatGPTStatusMessage = nil
        self.showToast("アカウント登録を削除しました")
      } catch {
        self.refreshChatGPTAccounts()
        self.chatGPTStatusMessage = "アカウントの削除に失敗しました。"
        self.showToast("アカウントの削除に失敗しました")
      }
    }
  }

  func selectChatGPTAccount(_ accountId: String, model: String? = nil) {
    let resolved = model ?? selectedChatGPTModel
    selectedChatGPTModel = resolved
    chatGPTPanelSelected = true
    updateTranslation(.chatgpt(accountId: accountId, model: resolved))
    if resolved == ChatGPTTransport.socketModel {
      warmChatGPTSocketIfNeeded()
    } else {
      retireChatGPTSockets()
    }
  }

  func selectChatGPTModel(_ model: String) {
    selectedChatGPTModel = model
    if case .chatgpt(let id, _) = settings.translation { selectChatGPTAccount(id, model: model) }
  }

  func warmChatGPTSocketIfNeeded() {
    guard case .chatgpt(let accountId, let model) = settings.translation,
      model == ChatGPTTransport.socketModel
    else { return }
    let (authStore, socketPool) = (chatGPTAuthStore, chatGPTSocketPool)
    Task {
      let selection = ChatGPTSelection(accountId: accountId, model: model)
      try? await ChatGPTTransport(
        selection: selection, authStore: authStore, socketPool: socketPool
      ).warm()
    }
  }

  func retireChatGPTSockets() { Task { [chatGPTSocketPool] in await chatGPTSocketPool.retire() } }
  func openChatGPTUsage() { _ = NSWorkspace.shared.open(Self.chatGPTUsageURL) }

  nonisolated static func signInErrorMessage(_ error: ChatGPTAuthError?) -> String {
    switch error {
    case .consent: return "必要な権限への同意が完了しませんでした。"
    case .storage: return "キーチェーンへの保存に失敗しました。"
    case .network: return "ネットワークエラーによりサインインに失敗しました。"
    case .auth, .registration, nil: return "ChatGPT のサインインに失敗しました。"
    case .cancelled: return "サインインをキャンセルしました。"
    }
  }
}
