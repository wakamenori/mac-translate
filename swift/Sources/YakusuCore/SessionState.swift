import Foundation

public struct TranslationSession: Equatable, Sendable {
  public enum Stage: Equatable, Sendable {
    case idle
    case capturing(mode: SessionMode)
    case captureAborted(mode: SessionMode)
    case requesting(SessionContent)
    case streaming(SessionContent)
    case done(SessionContent, lines: [DocumentLine<SentencePair>])
    case aborted(SessionContent, lines: [DocumentLine<SentencePair>])
    case error(SessionContent, failure: TranslationFailure, lines: [DocumentLine<SentencePair>])
  }

  public var generation: Int
  public var stage: Stage

  public static let initial = TranslationSession(generation: 0, stage: .idle)

  public init(generation: Int = 0, stage: Stage = .idle) {
    self.generation = generation
    self.stage = stage
  }

  public var isBusy: Bool {
    switch stage {
    case .capturing, .requesting, .streaming: true
    case .idle, .captureAborted, .done, .aborted, .error: false
    }
  }

  public var canAbort: Bool {
    isBusy || (content?.explanations.contains(where: { $0.status.isLoading }) ?? false)
  }

  public var content: SessionContent? {
    switch stage {
    case .idle, .capturing, .captureAborted: nil
    case .requesting(let c), .streaming(let c), .done(let c, _), .aborted(let c, _),
      .error(let c, _, _):
      c
    }
  }

  public var lines: [DocumentLine<SentencePair>] {
    switch stage {
    case .idle, .capturing, .captureAborted: []
    case .requesting(let c), .streaming(let c): Self.readDocument(c, complete: false).lines
    case .done(_, let lines), .aborted(_, let lines), .error(_, _, let lines): lines
    }
  }

  public static func readDocument(
    _ content: SessionContent,
    complete: Bool
  ) -> (lines: [DocumentLine<SentencePair>], target: String) {
    let output = OutputParser.parse(
      raw: content.raw, complete: complete, document: content.document
    )
    let lines: [DocumentLine<SentencePair>] =
      if output.untagged {
        [
          DocumentLine(
            before: .start,
            sentences: [SentencePair(id: "all", source: content.source, target: output.translation)]
          )
        ]
      } else {
        content.document.lines.map { line in
          DocumentLine(
            before: line.before,
            sentences: line.sentences.map { s in
              SentencePair(id: s.id, source: s.text, target: output.sentences[s.id] ?? "")
            }
          )
        }
      }
    return (lines, output.translation)
  }

  public func beginCapture(generation: Int, mode: SessionMode = .translate) -> TranslationSession {
    guard generation > self.generation else { return self }
    return TranslationSession(generation: generation, stage: .capturing(mode: mode))
  }

  public func beginInput(
    generation: Int,
    source: String,
    direction: TranslationDirection,
    truncated: Bool = false,
    mode: SessionMode? = nil
  ) -> TranslationSession {
    let captureMode: SessionMode? =
      if case .capturing(let m) = stage, generation == self.generation { m } else { nil }
    guard generation > self.generation || captureMode != nil else { return self }
    let content = SessionContent(
      mode: mode ?? captureMode ?? .translate,
      source: source,
      direction: direction,
      truncated: truncated,
      document: DocumentSegmenter.segmentDocument(source)
    )
    return TranslationSession(generation: generation, stage: .requesting(content))
  }

  public func reset(generation: Int) -> TranslationSession {
    let fromCapture: Bool =
      if case .capturing = stage, generation == self.generation { true } else { false }
    guard generation > self.generation || fromCapture else { return self }
    return TranslationSession(generation: generation, stage: .idle)
  }

  public func applyMeta(_ meta: ProviderMeta, generation: Int) -> TranslationSession {
    if case .capturing = stage { return self }
    guard isBusy else { return self }
    return updateContent(generation: generation) { c in
      c.meta = meta
      return true
    }
  }

  public func appendText(_ text: String, generation: Int) -> TranslationSession {
    guard generation == self.generation, case .requesting(var c) = stage else {
      guard generation == self.generation, case .streaming(var c) = stage else { return self }
      c.raw += text
      return TranslationSession(generation: generation, stage: .streaming(c))
    }
    c.raw += text
    return TranslationSession(generation: generation, stage: .streaming(c))
  }

  public func finish(generation: Int) -> TranslationSession {
    guard generation == self.generation else { return self }
    switch stage {
    case .requesting(let c), .streaming(let c):
      let result = Self.readDocument(c, complete: true)
      guard !result.target.isEmpty else { return self }
      return TranslationSession(generation: generation, stage: .done(c, lines: result.lines))
    default:
      return self
    }
  }

  public func fail(_ failure: TranslationFailure, generation: Int) -> TranslationSession {
    guard generation == self.generation else { return self }
    switch stage {
    case .requesting(let c), .streaming(let c):
      let lines = Self.readDocument(c, complete: true).lines
      return TranslationSession(
        generation: generation, stage: .error(c, failure: failure, lines: lines)
      )
    default:
      return self
    }
  }

  public func abort(generation: Int) -> TranslationSession {
    guard generation == self.generation else { return self }
    switch stage {
    case .capturing(let mode):
      return TranslationSession(generation: generation, stage: .captureAborted(mode: mode))
    case .requesting(var c), .streaming(var c):
      pruneLoadingExplanations(&c)
      return TranslationSession(
        generation: generation,
        stage: .aborted(c, lines: Self.readDocument(c, complete: true).lines)
      )
    case .done, .aborted, .error:
      return updateContent(generation: generation) { pruneLoadingExplanations(&$0) }
    case .idle, .captureAborted:
      return self
    }
  }

  public func setMode(_ mode: SessionMode, generation: Int) -> TranslationSession {
    updateContent(generation: generation) { c in
      guard c.mode != mode else { return false }
      c.mode = mode
      return true
    }
  }

  public func selectInspection(_ id: String?, generation: Int) -> TranslationSession {
    updateContent(generation: generation) { c in
      if let id, !c.explanations.contains(where: { $0.id == id }) { return false }
      guard c.activeInspectionId != id else { return false }
      c.activeInspectionId = id
      return true
    }
  }

  public func startExplanation(_ card: ExplanationCard, generation: Int) -> TranslationSession {
    updateContent(generation: generation) { c in
      let lower = card.selection.lowercased()
      c.explanations.removeAll { existing in
        guard case .error = existing.status else { return false }
        return existing.scope == card.scope && existing.sentenceId == card.sentenceId
          && existing.selection.lowercased() == lower
      }
      c.explanations.append(card)
      c.activeInspectionId = card.id
      return true
    }
  }

  public func updateExplanation(
    id: String, partial: ParsedExplanation, generation: Int
  ) -> TranslationSession {
    updateLoadingExplanation(id: id, generation: generation, status: .loading(partial: partial))
  }

  public func finishExplanation(
    id: String, studyItemId: String, explanation: ParsedExplanation, generation: Int
  ) -> TranslationSession {
    updateLoadingExplanation(
      id: id, generation: generation,
      status: .ready(studyItemId: studyItemId, explanation: explanation)
    )
  }

  public func failExplanation(id: String, message: String, generation: Int) -> TranslationSession {
    updateLoadingExplanation(id: id, generation: generation, status: .error(message: message))
  }

  public func removeExplanation(
    cardId: String? = nil, studyItemId: String? = nil, generation: Int
  ) -> TranslationSession {
    updateContent(generation: generation) { c in
      let before = c.explanations.count
      c.explanations.removeAll { card in
        if let cardId, card.id == cardId { return true }
        if let studyItemId, case .ready(let existingId, _) = card.status {
          return existingId == studyItemId
        }
        return false
      }
      guard c.explanations.count != before else { return false }
      clearMissingActiveInspection(&c)
      return true
    }
  }

  private func updateLoadingExplanation(
    id: String, generation: Int, status: ExplanationCardStatus
  ) -> TranslationSession {
    updateContent(generation: generation) { c in
      guard let idx = c.explanations.firstIndex(where: { $0.id == id && $0.status.isLoading })
      else { return false }
      c.explanations[idx].status = status
      return true
    }
  }

  @discardableResult
  private func pruneLoadingExplanations(_ c: inout SessionContent) -> Bool {
    let before = c.explanations.count
    c.explanations.removeAll { $0.status.isLoading }
    clearMissingActiveInspection(&c)
    return c.explanations.count != before
  }

  private func clearMissingActiveInspection(_ c: inout SessionContent) {
    if let active = c.activeInspectionId, !c.explanations.contains(where: { $0.id == active }) {
      c.activeInspectionId = nil
    }
  }

  private func updateContent(
    generation: Int, mutate: (inout SessionContent) -> Bool
  ) -> TranslationSession {
    guard generation == self.generation, var c = content, mutate(&c) else { return self }
    let nextStage: Stage =
      switch stage {
      case .requesting: .requesting(c)
      case .streaming: .streaming(c)
      case .done(_, let lines): .done(c, lines: lines)
      case .aborted(_, let lines): .aborted(c, lines: lines)
      case .error(_, let failure, let lines): .error(c, failure: failure, lines: lines)
      case .idle, .capturing, .captureAborted: stage
      }
    return TranslationSession(generation: generation, stage: nextStage)
  }
}
