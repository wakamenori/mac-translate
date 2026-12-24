import Foundation

public enum SessionMode: String, Codable, Equatable, Sendable, CaseIterable {
  case translate
  case read
}

public enum FailureAction: String, Codable, Equatable, Sendable {
  case retry, settings, usage, none
}

public struct TranslationFailure: Equatable, Sendable {
  public let message: String
  public let action: FailureAction

  public init(message: String, action: FailureAction) {
    self.message = message
    self.action = action
  }
}

public struct SentencePair: Equatable, Sendable, Identifiable {
  public let id: String
  public let source: String
  public let target: String

  public init(id: String, source: String, target: String) {
    self.id = id
    self.source = source
    self.target = target
  }
}

public enum ExplanationCardStatus: Equatable, Sendable {
  case loading(partial: ParsedExplanation?)
  case ready(studyItemId: String, explanation: ParsedExplanation)
  case error(message: String)

  public var isLoading: Bool {
    if case .loading = self { return true }
    return false
  }
}

public struct ExplanationCard: Equatable, Sendable, Identifiable {
  public let id: String
  public let sentenceId: String
  public let selection: String
  public let scope: ExplanationScope
  public var status: ExplanationCardStatus

  public init(
    id: String,
    sentenceId: String,
    selection: String,
    scope: ExplanationScope,
    status: ExplanationCardStatus
  ) {
    self.id = id
    self.sentenceId = sentenceId
    self.selection = selection
    self.scope = scope
    self.status = status
  }
}

public struct SessionContent: Equatable, Sendable {
  public var mode: SessionMode
  public let source: String
  public let direction: TranslationDirection
  public let truncated: Bool
  public var raw: String
  public var meta: ProviderMeta?
  public var activeInspectionId: String?
  public var explanations: [ExplanationCard]
  public let document: SourceDocument

  public init(
    mode: SessionMode,
    source: String,
    direction: TranslationDirection,
    truncated: Bool,
    raw: String = "",
    meta: ProviderMeta? = nil,
    activeInspectionId: String? = nil,
    explanations: [ExplanationCard] = [],
    document: SourceDocument
  ) {
    self.mode = mode
    self.source = source
    self.direction = direction
    self.truncated = truncated
    self.raw = raw
    self.meta = meta
    self.activeInspectionId = activeInspectionId
    self.explanations = explanations
    self.document = document
  }
}
