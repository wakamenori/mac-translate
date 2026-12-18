import Foundation
import Synchronization
import YakusuCore

final class StreamTextBuffer: Sendable {
  private let text = Mutex("")

  func append(_ chunk: String) -> String {
    text.withLock { value in
      value += chunk
      return value
    }
  }

  func current() -> String {
    text.withLock { $0 }
  }
}

final class MainEventQueue: Sendable {
  private let continuation: AsyncStream<@MainActor @Sendable () -> Void>.Continuation
  private let consumer: Task<Void, Never>

  init() {
    let (stream, continuation) = AsyncStream<@MainActor @Sendable () -> Void>.makeStream()
    self.continuation = continuation
    self.consumer = Task { @MainActor in
      for await work in stream {
        work()
      }
    }
  }

  func enqueue(_ work: @escaping @MainActor @Sendable () -> Void) {
    continuation.yield(work)
  }

  func finishAndDrain() async {
    continuation.finish()
    await consumer.value
  }
}

extension AppModel {
  func triggerExternalCapture(
    mode: SessionMode,
    expectedPID: pid_t,
    expectedBundleID: String,
    activateWindow: @escaping @MainActor () -> Void
  ) {
    cancelAllTasks()
    lastEscapeTime = nil
    hoveredPhrase = nil

    let captureGeneration = session.generation + 1
    session = session.beginCapture(generation: captureGeneration, mode: mode)
    let captureService = selectionCapture

    captureTask = Task { @MainActor [weak self] in
      let result = await captureService.capture(
        expectedPID: expectedPID,
        expectedBundleID: expectedBundleID
      )
      guard let self else { return }
      self.captureTask = nil
      guard self.session.generation == captureGeneration,
        case .capturing = self.session.stage
      else { return }

      activateWindow()

      switch result {
      case .success(let text):
        self.translateText(text, mode: mode, reuseGeneration: captureGeneration)
      case .failure(let failure):
        self.session = self.session.reset(generation: captureGeneration)
        if failure == .noPermission {
          self.refreshPermissions()
        }
        if let message = failure.userMessage {
          self.showToast(message)
        }
      }
    }
  }

  func startTranslation(
    source: String,
    direction: TranslationDirection,
    truncated: Bool,
    mode: SessionMode,
    reuseGeneration: Int? = nil
  ) {
    cancelAllTasks()
    lastEscapeTime = nil
    hoveredPhrase = nil

    let generation = reuseGeneration ?? (session.generation + 1)
    session = session.beginInput(
      generation: generation,
      source: source,
      direction: direction,
      truncated: truncated,
      mode: mode
    )

    guard let content = session.content else { return }
    let taggedInput = DocumentSegmenter.taggedInput(content.document)
    let systemPrompt = Prompts.buildTranslationPrompt(input: source, direction: direction)
    let transport = resolveTranslationTransport()
    let eventQueue = MainEventQueue()

    let hooks = ProviderHooks(
      meta: { [weak self] meta in
        eventQueue.enqueue { [weak self] in
          guard let self else { return }
          self.session = self.session.applyMeta(meta, generation: generation)
        }
      },
      text: { [weak self] chunk in
        eventQueue.enqueue { [weak self] in
          guard let self else { return }
          self.session = self.session.appendText(chunk, generation: generation)
        }
      }
    )

    let request = TranslationInput(input: taggedInput, system: systemPrompt, hooks: hooks)
    translationTask = Task { [weak self] in
      do {
        try await transport.translate(request)
        await eventQueue.finishAndDrain()
        await MainActor.run { [weak self] in
          guard let self, self.session.generation == generation else { return }
          let finished = self.session.finish(generation: generation)
          if case .done = finished.stage {
            self.session = finished
            if finished.content?.mode == .read,
              finished.content?.activeInspectionId == nil,
              let first = finished.lines.flatMap(\.sentences).first
            {
              self.inspectSentence(first.id)
            }
          } else {
            self.session = self.session.fail(
              TranslationFailure(
                message: "翻訳結果を取得できませんでした。再試行してください。",
                action: .retry
              ),
              generation: generation
            )
          }
        }
      } catch {
        await eventQueue.finishAndDrain()
        await MainActor.run { [weak self] in
          guard let self, self.session.generation == generation else { return }
          if let providerError = error as? ProviderError {
            if providerError == .cancelled {
              self.session = self.session.abort(generation: generation)
              return
            }
            self.session = self.session.fail(
              Self.failureFromProviderError(providerError),
              generation: generation
            )
          } else if let authError = error as? ChatGPTAuthError {
            if authError == .cancelled {
              self.session = self.session.abort(generation: generation)
              return
            }
            self.refreshChatGPTAccounts()
            self.session = self.session.fail(
              Self.failureFromChatGPTAuthError(authError),
              generation: generation
            )
          } else if error is CancellationError || Task.isCancelled {
            self.session = self.session.abort(generation: generation)
          } else {
            self.session = self.session.fail(
              TranslationFailure(
                message: "ネットワークエラーが発生しました。接続を確認して再試行してください。",
                action: .retry
              ),
              generation: generation
            )
          }
        }
      }
    }
  }

  func cancelAllTasks() {
    captureTask?.cancel()
    captureTask = nil
    translationTask?.cancel()
    translationTask = nil
    for task in explanationTasks.values {
      task.cancel()
    }
    explanationTasks.removeAll()
  }

  nonisolated static func failureFromProviderError(_ error: ProviderError) -> TranslationFailure {
    switch error {
    case .keys:
      return TranslationFailure(
        message: "APIキーが設定されていません。設定から OpenAI または Groq のキーを登録してください。",
        action: .settings
      )
    case .keychainAccessDenied:
      return TranslationFailure(
        message: "キーチェーンへのアクセスに失敗しました。キーチェーンのロックを解除するか、アクセスを許可して再試行してください。",
        action: .retry
      )
    case .network:
      return TranslationFailure(
        message: "ネットワークエラーが発生しました。接続を確認して再試行してください。",
        action: .retry
      )
    case .truncated:
      return TranslationFailure(
        message: "応答が途中で途切れました。再試行してください。",
        action: .retry
      )
    case .refused:
      return TranslationFailure(
        message: "モデルがこのテキストの処理を辞退しました。",
        action: .none
      )
    case .api(let status):
      if status == 401 || status == 403 {
        return TranslationFailure(
          message: "APIキーが無効です（HTTP \(status)）。設定を確認してください。",
          action: .settings
        )
      }
      if status == 429 {
        return TranslationFailure(
          message: "リクエスト上限に達しました（HTTP 429）。少し待ってから再試行してください。",
          action: .retry
        )
      }
      return TranslationFailure(
        message: "APIエラーが発生しました（HTTP \(status)）。再試行してください。",
        action: .retry
      )
    case .cancelled:
      return TranslationFailure(message: "中断されました。", action: .none)
    }
  }

  nonisolated static func failureFromChatGPTAuthError(
    _ error: ChatGPTAuthError
  ) -> TranslationFailure {
    switch error {
    case .auth, .registration:
      return TranslationFailure(
        message: "ChatGPT のセッションが切れました。設定から再ログインしてください。",
        action: .settings
      )
    case .consent:
      return TranslationFailure(
        message: "ChatGPT プランの利用には再同意が必要です。設定から再ログインしてください。",
        action: .settings
      )
    case .storage:
      return TranslationFailure(
        message: "ChatGPT の認証情報を読み込めませんでした。設定を確認してください。",
        action: .settings
      )
    case .network:
      return TranslationFailure(
        message: "ChatGPT との通信に失敗しました。接続を確認して再試行してください。",
        action: .retry
      )
    case .cancelled:
      return TranslationFailure(message: "中断されました。", action: .none)
    }
  }
}
