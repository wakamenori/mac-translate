import Foundation
import YakusuCore

extension AppModel {
  func inspectSentence(_ sentenceId: String, forceRetry: Bool = false) {
    guard let content = session.content else { return }
    hoveredPhrase = nil

    if !forceRetry,
      let existing = content.explanations.first(where: {
        $0.scope == .sentence && $0.sentenceId == sentenceId && !isErrorCard($0)
      })
    {
      session = session.selectInspection(existing.id, generation: session.generation)
      return
    }

    guard let pair = sentencePair(id: sentenceId) else { return }
    startExplanation(scope: .sentence, sentenceId: sentenceId, selection: pair.source)
  }

  func inspectPhrase(_ phrase: String, in sentenceId: String, forceRetry: Bool = false) {
    let trimmed = phrase.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, let content = session.content else { return }
    hoveredPhrase = nil

    let lower = trimmed.lowercased()
    if !forceRetry,
      let existing = content.explanations.first(where: {
        $0.scope == .phrase && $0.sentenceId == sentenceId
          && $0.selection.lowercased() == lower && !isErrorCard($0)
      })
    {
      session = session.selectInspection(existing.id, generation: session.generation)
      return
    }

    startExplanation(scope: .phrase, sentenceId: sentenceId, selection: trimmed)
  }

  func backToSentenceExplanation(for sentenceId: String) {
    inspectSentence(sentenceId)
  }

  private func startExplanation(scope: ExplanationScope, sentenceId: String, selection: String) {
    guard let content = session.content else { return }
    let allSentences = session.lines.flatMap(\.sentences)
    guard let idx = allSentences.firstIndex(where: { $0.id == sentenceId }) else { return }
    let pair = allSentences[idx]

    let beforeStart = max(0, idx - 2)
    let before = allSentences[beforeStart..<idx].map(\.source)
    let afterEnd = min(allSentences.count, idx + 3)
    let after = idx + 1 < afterEnd ? allSentences[(idx + 1)..<afterEnd].map(\.source) : []

    let generation = session.generation
    let cardId = UUID().uuidString
    let card = ExplanationCard(
      id: cardId,
      sentenceId: sentenceId,
      selection: selection,
      scope: scope,
      status: .loading(partial: nil)
    )
    session = session.startExplanation(card, generation: generation)

    let prompt = Prompts.buildExplainPrompt(
      direction: content.direction,
      scope: scope,
      selection: selection,
      sentence: pair.source,
      sentenceTranslation: pair.target,
      before: before,
      after: after
    )
    let transport = resolveTranslationTransport()
    let buffer = StreamTextBuffer()
    let eventQueue = MainEventQueue()
    let sentenceTranslation = pair.target

    let hooks = ProviderHooks(
      meta: { _ in },
      text: { [weak self] chunk in
        let raw = buffer.append(chunk)
        if let partial = ExplanationParser.parse(
          raw: raw,
          scope: scope,
          selection: selection,
          sentenceTranslation: sentenceTranslation
        ) {
          eventQueue.enqueue { [weak self] in
            guard let self else { return }
            self.session = self.session.updateExplanation(
              id: cardId,
              partial: partial,
              generation: generation
            )
          }
        }
      }
    )

    let request = TranslationInput(input: prompt.input, system: prompt.system, hooks: hooks)
    explanationTasks[cardId]?.cancel()
    explanationTasks[cardId] = Task { [weak self] in
      do {
        try await transport.translate(request)
        await eventQueue.finishAndDrain()
        let finalRaw = buffer.current()
        let parsed = ExplanationParser.parse(
          raw: finalRaw,
          scope: scope,
          selection: selection,
          sentenceTranslation: sentenceTranslation
        )
        await MainActor.run { [weak self] in
          guard let self else { return }
          self.explanationTasks.removeValue(forKey: cardId)
          guard self.session.generation == generation else { return }
          if let parsed {
            let savedId = self.recordStudyCapture(
              selection: selection,
              sentence: pair.source,
              sentenceTranslation: sentenceTranslation,
              contextBefore: before.joined(separator: " "),
              contextAfter: after.joined(separator: " "),
              explanation: parsed
            )
            self.session = self.session.finishExplanation(
              id: cardId,
              studyItemId: savedId,
              explanation: parsed,
              generation: generation
            )
          } else {
            self.session = self.session.failExplanation(
              id: cardId,
              message: "解説の解析に失敗しました。",
              generation: generation
            )
          }
        }
      } catch {
        await eventQueue.finishAndDrain()
        await MainActor.run { [weak self] in
          guard let self else { return }
          self.explanationTasks.removeValue(forKey: cardId)
          guard self.session.generation == generation else { return }
          if let providerError = error as? ProviderError {
            if providerError == .cancelled { return }
            let failure = Self.failureFromProviderError(providerError)
            self.session = self.session.failExplanation(
              id: cardId,
              message: failure.message,
              generation: generation
            )
          } else if let authError = error as? ChatGPTAuthError {
            if authError == .cancelled { return }
            self.refreshChatGPTAccounts()
            let failure = Self.failureFromChatGPTAuthError(authError)
            self.session = self.session.failExplanation(
              id: cardId,
              message: failure.message,
              generation: generation
            )
          } else if error is CancellationError || Task.isCancelled {
            return
          } else {
            self.session = self.session.failExplanation(
              id: cardId,
              message: "解説の取得に失敗しました。",
              generation: generation
            )
          }
        }
      }
    }
  }

  private func isErrorCard(_ card: ExplanationCard) -> Bool {
    if case .error = card.status { return true }
    return false
  }
}
