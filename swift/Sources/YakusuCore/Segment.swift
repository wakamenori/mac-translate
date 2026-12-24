import Foundation
import NaturalLanguage

public struct SourceSentence: Equatable, Sendable, Identifiable {
  public let id: String
  public let text: String

  public init(id: String, text: String) {
    self.id = id
    self.text = text
  }
}

public enum LineBreak: String, Equatable, Sendable {
  case start
  case newline
  case blank

  var separator: String {
    switch self {
    case .start: return ""
    case .newline: return "\n"
    case .blank: return "\n\n"
    }
  }
}

public struct DocumentLine<T: Equatable & Sendable>: Equatable, Sendable {
  public let before: LineBreak
  public let sentences: [T]

  public init(before: LineBreak, sentences: [T]) {
    self.before = before
    self.sentences = sentences
  }
}

public struct SourceDocument: Equatable, Sendable {
  public let lines: [DocumentLine<SourceSentence>]

  public init(lines: [DocumentLine<SourceSentence>]) {
    self.lines = lines
  }
}

public enum DocumentSegmenter {
  public static let characterLimit = 10_000

  public static func limitDocument(_ text: String) -> String {
    guard text.count > characterLimit else { return text }
    return String(text.prefix(characterLimit))
  }

  private static func isCJK(_ scalar: UnicodeScalar) -> Bool {
    switch scalar.value {
    case 0x3000...0x30FF, 0x3400...0x9FFF, 0xAC00...0xD7AF, 0xFF00...0xFFEF:
      return true
    default:
      return false
    }
  }

  public static func hasCJKBoundary(_ before: String, _ after: String) -> Bool {
    guard let last = before.unicodeScalars.last, let first = after.unicodeScalars.first else {
      return false
    }
    return isCJK(last) && isCJK(first)
  }

  public static func glue(_ before: String, _ after: String) -> String {
    hasCJKBoundary(before, after) ? "" : " "
  }

  private static func joinParts(
    _ parts: [String],
    separator: (String, String) -> String = glue
  ) -> String {
    var text = ""
    for part in parts where !part.isEmpty {
      if !text.isEmpty {
        text += separator(text, part)
      }
      text += part
    }
    return text
  }

  private static func isListItem(_ line: String) -> Bool {
    line.range(of: #"^\s*([-*・•]|\d+[.)])\s+"#, options: .regularExpression) != nil
  }

  private static func endsSentence(_ line: String) -> Bool {
    line.range(of: #"[.!?。！？:：]["'”’）)]*\s*$"#, options: .regularExpression) != nil
  }

  private static func startsWithLowercaseLatin(_ line: String) -> Bool {
    guard let scalar = line.unicodeScalars.first else { return false }
    return CharacterSet.lowercaseLetters.contains(scalar) && scalar.value < 0x0250
  }

  private static func isHardWrapped(previous: String, line: String) -> Bool {
    guard !isListItem(line), !endsSentence(previous) else { return false }
    if startsWithLowercaseLatin(line) { return true }
    return hasCJKBoundary(previous, line) && previous.unicodeScalars.count >= 20
  }

  private static func sourceLines(_ text: String) -> [(before: LineBreak, parts: [String])] {
    let normalized =
      text
      .replacingOccurrences(of: "\r\n", with: "\n")
      .replacingOccurrences(of: "\r", with: "\n")
    var lines: [(before: LineBreak, parts: [String])] = []
    var previousLine = ""
    var blank = false

    for raw in normalized.split(separator: "\n", omittingEmptySubsequences: false) {
      let line = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      if line.isEmpty {
        blank = !lines.isEmpty
        continue
      }
      if !lines.isEmpty && !blank && isHardWrapped(previous: previousLine, line: line) {
        lines[lines.count - 1].parts.append(line)
      } else {
        let before: LineBreak = lines.isEmpty ? .start : (blank ? .blank : .newline)
        lines.append((before: before, parts: [line]))
      }
      previousLine = line
      blank = false
    }
    return lines
  }

  public static func segmentDocument(_ text: String) -> SourceDocument {
    let tokenizer = NLTokenizer(unit: .sentence)
    var n = 0
    let lines: [DocumentLine<SourceSentence>] = sourceLines(text).map { entry in
      let joined = joinParts(entry.parts)
      tokenizer.string = joined
      var sentences: [SourceSentence] = []
      tokenizer.enumerateTokens(in: joined.startIndex..<joined.endIndex) { range, _ in
        let piece = joined[range].trimmingCharacters(in: .whitespacesAndNewlines)
        if !piece.isEmpty {
          n += 1
          sentences.append(SourceSentence(id: "s\(n)", text: piece))
        }
        return true
      }
      return DocumentLine(before: entry.before, sentences: sentences)
    }
    return SourceDocument(lines: lines)
  }

  public static func joinLines<T>(
    _ lines: [DocumentLine<T>],
    text: (T) -> String,
    separator: (String, String) -> String = glue
  ) -> String {
    var joined = ""
    var pending = ""
    for line in lines {
      let between = line.before.separator
      if between.count > pending.count {
        pending = between
      }
      let part = joinParts(line.sentences.map(text), separator: separator)
      if part.isEmpty { continue }
      if !joined.isEmpty {
        joined += pending
      }
      joined += part
      pending = ""
    }
    return joined
  }

  public static func taggedInput(_ document: SourceDocument) -> String {
    joinLines(
      document.lines,
      text: { "[\($0.id)] \($0.text)" },
      separator: { _, _ in "\n" }
    )
  }
}
