import Foundation

public enum StudyCategory: String, Codable, Equatable, Sendable, CaseIterable {
  case vocabulary
  case idiom
  case syntax

  public var label: String {
    switch self {
    case .vocabulary: "語彙"
    case .idiom: "熟語・コロケーション"
    case .syntax: "構文パターン"
    }
  }
}

public struct SentenceVocabItem: Codable, Equatable, Sendable {
  public let term: String
  public let pos: String
  public let meaning: String
  public let note: String

  public init(term: String, pos: String, meaning: String, note: String) {
    self.term = term
    self.pos = pos
    self.meaning = meaning
    self.note = note
  }
}

public enum ExplanationDetail: Equatable, Sendable {
  case sentence(vocab: [SentenceVocabItem], syntaxNote: String)
  case phrase(pos: String, nuance: String, pattern: String, exampleEn: String, exampleJa: String)
}

public struct ParsedExplanation: Equatable, Sendable {
  public let meaning: String
  public let canonical: String
  public let category: StudyCategory
  public let explanation: String
  public let detail: ExplanationDetail

  public init(
    meaning: String,
    canonical: String,
    category: StudyCategory,
    explanation: String,
    detail: ExplanationDetail
  ) {
    self.meaning = meaning
    self.canonical = canonical
    self.category = category
    self.explanation = explanation
    self.detail = detail
  }
}

public enum ExplanationParser {
  private enum ExplainTag: String {
    case meaning, canonical, category, explanation, syntax, pos, nuance, pattern
    case exampleEn = "example_en"
    case exampleJa = "example_ja"
  }

  private enum ActiveSection {
    case tag(ExplainTag)
    case item
  }

  public static func normalizeCanonicalKey(_ canonical: String) -> String {
    trim(canonical)
      .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
      .lowercased()
  }

  public static func parse(
    raw: String,
    scope: ExplanationScope = .phrase,
    selection: String,
    sentenceTranslation: String = ""
  ) -> ParsedExplanation? {
    let refusal = OutputParser.refusal
    let trimmed = trim(raw)
    guard !trimmed.isEmpty, !trimmed.hasPrefix(refusal) else { return nil }

    var fields: [ExplainTag: String] = [:]
    var rawItems: [String] = []
    var current: ActiveSection?
    var sawTag = false

    let normalized = trimmed.replacingOccurrences(of: "\r\n", with: "\n")
    for rawLine in normalized.split(separator: "\n", omittingEmptySubsequences: false) {
      let line = trim(String(rawLine))
      if let (key, value) = matchTag(line) {
        sawTag = true
        if key == "item" {
          current = .item
          if !value.isEmpty { rawItems.append(value) }
        } else if let tag = ExplainTag(rawValue: key) {
          current = .tag(tag)
          if let existing = fields[tag], !existing.isEmpty {
            fields[tag] = trim("\(existing)\n\(value)")
          } else {
            fields[tag] = value
          }
        }
      } else if !line.isEmpty, let current {
        switch current {
        case .item:
          if !rawItems.isEmpty { rawItems[rawItems.count - 1] += " \(line)" }
        case .tag(let tag) where [.explanation, .meaning, .syntax, .nuance].contains(tag):
          fields[tag] = fields[tag].map { $0.isEmpty ? line : "\($0)\n\(line)" } ?? line
        case .tag:
          break
        }
      }
    }

    if !sawTag {
      return parseUntagged(
        normalized: normalized, trimmed: trimmed, scope: scope, selection: selection)
    }

    let rawMeaning = trim(fields[.meaning])
    let rawExplanation = trim(fields[.explanation])
    let rawNuance = trim(fields[.nuance])
    let trimmedSentTrans = trim(sentenceTranslation)

    let meaning: String =
      if scope == .sentence {
        DocumentSegmenter.limitDocument(trimmedSentTrans.isEmpty ? rawMeaning : trimmedSentTrans)
      } else {
        String(
          firstNonEmpty(rawMeaning, firstLine(of: rawNuance), firstLine(of: rawExplanation))
            .prefix(2000)
        )
      }

    guard !meaning.isEmpty, !meaning.hasPrefix(refusal) else { return nil }
    let category = normalizeCategory(fields[.category])
    let trimmedSelection = trim(selection)
    let rawCanonical = trim(fields[.canonical])

    if scope == .sentence {
      return buildSentenceExplanation(
        rawItems: rawItems,
        rawSyntax: trim(fields[.syntax]),
        meaning: meaning,
        rawCanonical: rawCanonical,
        trimmedSelection: trimmedSelection,
        category: category
      )
    }

    let pos = firstNonEmpty(trim(fields[.pos]), "語句・表現")
    let nuance = firstNonEmpty(rawNuance, rawExplanation, meaning)
    let pattern = trim(fields[.pattern])
    let exampleEn = trim(fields[.exampleEn])
    let exampleJa = trim(fields[.exampleJa])

    let exampleLine =
      exampleEn.isEmpty
      ? "" : (exampleJa.isEmpty ? "\n例: \(exampleEn)" : "\n例: \(exampleEn) (\(exampleJa))")
    let patternLine = pattern.isEmpty ? "" : "\n型: \(pattern)"
    let explanation = String("\(nuance)\(patternLine)\(exampleLine)".prefix(4000))
    let canonical = String(firstNonEmpty(rawCanonical, trimmedSelection, meaning).prefix(400))
    guard !explanation.hasPrefix(refusal), !canonical.hasPrefix(refusal) else { return nil }

    return ParsedExplanation(
      meaning: meaning,
      canonical: canonical,
      category: category,
      explanation: explanation,
      detail: .phrase(
        pos: pos,
        nuance: nuance,
        pattern: pattern,
        exampleEn: exampleEn,
        exampleJa: exampleJa
      )
    )
  }

  private static func parseUntagged(
    normalized: String,
    trimmed: String,
    scope: ExplanationScope,
    selection: String
  ) -> ParsedExplanation? {
    if scope == .sentence { return nil }
    let nonEmpty = normalized.split(separator: "\n", omittingEmptySubsequences: false)
      .map { trim(String($0)) }
      .filter { !$0.isEmpty }
    guard let first = nonEmpty.first, !first.hasPrefix(OutputParser.refusal) else { return nil }

    let trimmedSel = trim(selection)
    return ParsedExplanation(
      meaning: String(first.prefix(2000)),
      canonical: String((trimmedSel.isEmpty ? first : trimmedSel).prefix(400)),
      category: .vocabulary,
      explanation: String(trimmed.prefix(4000)),
      detail: .phrase(
        pos: "語句・表現",
        nuance: nonEmpty.dropFirst().joined(separator: "\n"),
        pattern: "",
        exampleEn: "",
        exampleJa: ""
      )
    )
  }

  private static func buildSentenceExplanation(
    rawItems: [String],
    rawSyntax: String,
    meaning: String,
    rawCanonical: String,
    trimmedSelection: String,
    category: StudyCategory
  ) -> ParsedExplanation? {
    let refusal = OutputParser.refusal
    var vocab: [SentenceVocabItem] = []
    for rawItem in rawItems {
      guard let item = parseVocabItem(rawItem) else { continue }
      let key = normalizeCanonicalKey(item.term)
      if vocab.contains(where: { normalizeCanonicalKey($0.term) == key }) { continue }
      vocab.append(item)
      if vocab.count == 4 { break }
    }

    let isEmptySyntax =
      rawSyntax.range(
        of: #"^(?:none|なし|特になし|-)[.。]?$"#,
        options: [.regularExpression, .caseInsensitive]
      ) != nil
    let syntaxNote = isEmptySyntax ? "" : rawSyntax

    let vocabSummary = vocab.map {
      $0.note.isEmpty ? "\($0.term) (\($0.meaning))" : "\($0.term) (\($0.meaning)): \($0.note)"
    }.joined(separator: " / ")
    let parts = [vocabSummary, syntaxNote.isEmpty ? "" : "構文メモ: \(syntaxNote)"].filter {
      !$0.isEmpty
    }
    let explanation = String(parts.joined(separator: "\n").prefix(4000))
    let canonical = String(
      firstNonEmpty(rawCanonical, vocab.first?.term ?? "", trimmedSelection, meaning).prefix(400)
    )
    guard !explanation.hasPrefix(refusal), !canonical.hasPrefix(refusal) else { return nil }

    return ParsedExplanation(
      meaning: meaning,
      canonical: canonical,
      category: category,
      explanation: explanation,
      detail: .sentence(vocab: vocab, syntaxNote: syntaxNote)
    )
  }

  private static func normalizeCategory(_ raw: String?) -> StudyCategory {
    let value = trim(raw).lowercased()
    if value.contains("idiom") { return .idiom }
    if value.contains("syntax") { return .syntax }
    return .vocabulary
  }

  private static func parseVocabItem(_ rawItem: String) -> SentenceVocabItem? {
    let refusal = OutputParser.refusal
    let parts = rawItem.split(separator: "|", omittingEmptySubsequences: false).map {
      trim(String($0))
    }
    guard parts.count >= 2 else { return nil }
    let term = parts[0]
    let pos = parts.count >= 4 && !parts[1].isEmpty ? parts[1] : "表現"
    let meaning = parts.count >= 4 ? parts[2] : parts[1]
    let note =
      parts.count >= 4 ? parts[3...].joined(separator: " | ") : (parts.count == 3 ? parts[2] : "")

    guard !term.isEmpty, !meaning.isEmpty, !term.hasPrefix(refusal), !meaning.hasPrefix(refusal)
    else { return nil }
    return SentenceVocabItem(term: term, pos: pos, meaning: meaning, note: note)
  }

  private static func matchTag(_ line: String) -> (String, String)? {
    guard line.hasPrefix("["), let close = line.firstIndex(of: "]") else { return nil }
    let key = String(line[line.index(after: line.startIndex)..<close]).lowercased()
    guard key == "item" || ExplainTag(rawValue: key) != nil else { return nil }
    return (key, line[line.index(after: close)...].trimmingCharacters(in: .whitespaces))
  }

  private static func trim(_ s: String?) -> String {
    s?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  }

  private static func firstLine(of s: String) -> String {
    s.split(separator: "\n", maxSplits: 1).first.map { trim(String($0)) } ?? ""
  }

  private static func firstNonEmpty(_ values: String...) -> String {
    values.first(where: { !$0.isEmpty }) ?? ""
  }
}
