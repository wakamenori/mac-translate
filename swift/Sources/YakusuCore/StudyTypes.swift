import Foundation

public enum StudyStatus: String, Codable, Equatable, Sendable {
  case learning
  case mastered
}

public enum ReviewOutcome: String, Codable, Equatable, Sendable {
  case solved
  case hinted
  case missed
}

public struct StudyCapture: Codable, Equatable, Sendable {
  public let id: String
  public let createdAt: String
  public let selection: String
  public let sentence: String
  public let sentenceTranslation: String
  public let contextBefore: String
  public let contextAfter: String
  public let meaning: String
  public let canonical: String
  public let category: StudyCategory
  public let explanation: String
  public var deletedAt: String?

  public init(
    id: String = UUID().uuidString.lowercased(),
    createdAt: String = StudyLogic.isoTimestamp(),
    selection: String, sentence: String, sentenceTranslation: String = "",
    contextBefore: String = "", contextAfter: String = "",
    meaning: String, canonical: String, category: StudyCategory,
    explanation: String, deletedAt: String? = nil
  ) {
    (self.id, self.createdAt, self.selection, self.sentence) = (id, createdAt, selection, sentence)
    (self.sentenceTranslation, self.contextBefore, self.contextAfter) = (
      sentenceTranslation, contextBefore, contextAfter
    )
    (self.meaning, self.canonical, self.category, self.explanation, self.deletedAt) = (
      meaning, canonical, category, explanation, deletedAt
    )
  }
}

public struct StudyReviewEvent: Codable, Equatable, Sendable {
  public let id: String
  public let itemId: String
  public let reviewedAt: String
  public let outcome: ReviewOutcome
  public let status: StudyStatus?
  public let note: String?

  public init(
    id: String = UUID().uuidString.lowercased(), itemId: String,
    reviewedAt: String = StudyLogic.isoTimestamp(), outcome: ReviewOutcome,
    status: StudyStatus? = nil, note: String? = nil
  ) {
    self.id = id
    self.itemId = itemId
    self.reviewedAt = reviewedAt
    self.outcome = outcome
    self.status = status
    self.note = note
  }
}

public struct StudyItem: Codable, Equatable, Sendable {
  public let id: String
  public let createdAt: String
  public let selection: String
  public let sentence: String
  public let sentenceTranslation: String
  public let contextBefore: String
  public let contextAfter: String
  public let meaning: String
  public let canonical: String
  public let category: StudyCategory
  public let explanation: String
  public let status: StudyStatus
  public let reviewCount: Int
  public let solvedCount: Int
  public let lastReviewedAt: String?
  public let lastOutcome: ReviewOutcome?

  public init(
    id: String, createdAt: String, selection: String, sentence: String,
    sentenceTranslation: String, contextBefore: String, contextAfter: String,
    meaning: String, canonical: String, category: StudyCategory, explanation: String,
    status: StudyStatus, reviewCount: Int, solvedCount: Int,
    lastReviewedAt: String?, lastOutcome: ReviewOutcome?
  ) {
    (self.id, self.createdAt, self.selection, self.sentence) = (id, createdAt, selection, sentence)
    (self.sentenceTranslation, self.contextBefore, self.contextAfter) = (
      sentenceTranslation, contextBefore, contextAfter
    )
    (self.meaning, self.canonical, self.category, self.explanation) = (
      meaning, canonical, category, explanation
    )
    (self.status, self.reviewCount, self.solvedCount, self.lastReviewedAt, self.lastOutcome) = (
      status, reviewCount, solvedCount, lastReviewedAt, lastOutcome
    )
  }
}

public struct RevisitHint: Codable, Equatable, Sendable {
  public let itemId: String
  public let canonical: String
  public let selection: String
  public let meaning: String
  public let sentence: String
  public let createdAt: String

  public init(
    itemId: String, canonical: String, selection: String,
    meaning: String, sentence: String, createdAt: String
  ) {
    self.itemId = itemId
    self.canonical = canonical
    self.selection = selection
    self.meaning = meaning
    self.sentence = sentence
    self.createdAt = createdAt
  }
}

public struct StudySummary: Codable, Equatable, Sendable {
  public let learningCount: Int
  public let masteredCount: Int
  public let revisitHints: [RevisitHint]
  public let logPath: String

  public init(
    learningCount: Int, masteredCount: Int, revisitHints: [RevisitHint], logPath: String
  ) {
    self.learningCount = learningCount
    self.masteredCount = masteredCount
    self.revisitHints = revisitHints
    self.logPath = logPath
  }
}

public enum StudyLogic {
  public static func isoTimestamp(_ date: Date = Date()) -> String {
    Date.ISO8601FormatStyle(includingFractionalSeconds: true).format(date)
  }

  public static func mergeStudyState(
    captures: [StudyCapture],
    reviews: [StudyReviewEvent]
  ) -> [StudyItem] {
    var reviewsByItem: [String: [StudyReviewEvent]] = [:]
    for review in reviews { reviewsByItem[review.itemId, default: []].append(review) }

    var items: [StudyItem] = []
    for capture in captures where capture.deletedAt == nil {
      let sorted = (reviewsByItem[capture.id] ?? []).sorted { $0.reviewedAt < $1.reviewedAt }
      let solvedCount = sorted.filter { $0.outcome == .solved }.count
      let latest = sorted.last
      var trailingSolved = 0
      for event in sorted.reversed() {
        guard event.outcome == .solved else { break }
        trailingSolved += 1
      }
      let status: StudyStatus = latest?.status ?? (trailingSolved >= 2 ? .mastered : .learning)
      items.append(
        StudyItem(
          id: capture.id, createdAt: capture.createdAt, selection: capture.selection,
          sentence: capture.sentence, sentenceTranslation: capture.sentenceTranslation,
          contextBefore: capture.contextBefore, contextAfter: capture.contextAfter,
          meaning: capture.meaning, canonical: capture.canonical, category: capture.category,
          explanation: capture.explanation, status: status, reviewCount: sorted.count,
          solvedCount: solvedCount, lastReviewedAt: latest?.reviewedAt,
          lastOutcome: latest?.outcome
        ))
    }

    return items.sorted { $0.createdAt > $1.createdAt }
  }

  public static func summarizeStudy(items: [StudyItem], logPath: String) -> StudySummary {
    var learningCount = 0
    var masteredCount = 0
    var seen: Set<String> = []
    var revisitHints: [RevisitHint] = []

    for item in items {
      if item.status == .mastered {
        masteredCount += 1
        continue
      }
      learningCount += 1
      let key = ExplanationParser.normalizeCanonicalKey(item.canonical)
      guard !key.isEmpty, seen.insert(key).inserted else { continue }
      revisitHints.append(
        RevisitHint(
          itemId: item.id, canonical: item.canonical, selection: item.selection,
          meaning: item.meaning, sentence: item.sentence, createdAt: item.createdAt
        ))
    }
    return StudySummary(
      learningCount: learningCount, masteredCount: masteredCount,
      revisitHints: revisitHints, logPath: logPath)
  }

  public static func inlineText(_ value: String) -> String {
    value
      .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
      .trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private static func renderMarkdownEntries(_ items: [StudyItem]) -> String {
    guard !items.isEmpty else { return "記録はありません。" }
    return items.map { item in
      var lines = [
        "### `\(inlineText(item.canonical))`（\(item.category.label)）", "",
        "- ID: `\(item.id)`",
        "- 記録日: \(item.createdAt.prefix(10))",
        "- 選択箇所: \(inlineText(item.selection))",
        "- 文脈での意味: \(inlineText(item.meaning))",
        "- 解説: \(inlineText(item.explanation))",
        "- 原文: \(inlineText(item.sentence))",
      ]
      if !item.sentenceTranslation.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        lines.append("- 文全体の訳: \(inlineText(item.sentenceTranslation))")
      }
      let outcome = item.lastOutcome.map { " / 直近: \($0.rawValue)" } ?? ""
      lines.append("- 復習: \(item.reviewCount)回（正解 \(item.solvedCount)回\(outcome)）")
      return lines.joined(separator: "\n")
    }.joined(separator: "\n\n")
  }

  public static func formatStudyMarkdown(items: [StudyItem]) -> String {
    let learning = items.filter { $0.status == .learning }
    let mastered = items.filter { $0.status == .mastered }
    return [
      "# Yakusu 英語つまずきログ", "",
      "- 学習中: \(learning.count)件", "- 定着済み: \(mastered.count)件", "",
      "## 学習中 (learning)", "", renderMarkdownEntries(learning), "",
      "## 定着済み (mastered)", "", renderMarkdownEntries(mastered), "",
    ].joined(separator: "\n")
  }

  public static func buildSocraticCoachPrompt(items: [StudyItem], limit: Int = 10) -> String {
    guard !items.isEmpty else {
      return "つまずき記録がまだありません。Yakusuのリーディングモードで語句や文を選択すると自動で記録されます。"
    }
    let learning = items.filter { $0.status == .learning }
    let selected = Array((learning.isEmpty ? items : learning).prefix(max(1, limit)))
    let entries = selected.enumerated().map { index, item in
      """
      \(index + 1). [\(item.category.label)] \(inlineText(item.canonical)) (id: \(item.id))
         - 元の選択箇所: \(inlineText(item.selection))
         - 文脈での意味: \(inlineText(item.meaning))
         - 解説メモ: \(inlineText(item.explanation))
         - 出会った原文: \(inlineText(item.sentence))
      """
    }.joined(separator: "\n")

    return [
      "あなたは私の英語リーディングコーチです。以下の「Yakusu つまずき記録」をもとに、ソクラテス式（対話形式）で復習セッションを行ってください。",
      "", "進め方のルール:",
      "1. 一度に1問ずつ出題してください。複数問をまとめて出さないでください。",
      "2. 元の記事の丸暗記にならないよう、対象の表現・構文パターン（canonical）を自然に使った「新しい短い英文（1〜2文）」を作って提示し、その箇所の意味や文構造の読み取りを私に質問してください。",
      "3. 私が回答するまで、正解や解説は言わずに待ってください。",
      "4. 私の回答に対して、正誤・ニュアンス・元の原文との共通点を簡潔にフィードバックしてから次の1問に進んでください。（Yakusu MCPが使える環境では、各問の結果を `record_review_result` ツールで solved / hinted / missed として記録してください。）",
      "5. 全問が終わったら、今回の記録全体に共通する読解上の弱点傾向（語彙・熟語・構文のどこで詰まりやすいか）と今後の読み方のコツを3点以内でまとめてください。",
      "", "対象のつまずき記録:", entries, "", "それでは第1問から出題してください。",
    ].joined(separator: "\n")
  }
}
