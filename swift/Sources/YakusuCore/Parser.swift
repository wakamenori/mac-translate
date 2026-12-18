import Foundation

public struct ParsedOutput: Equatable, Sendable {
  public let sentences: [String: String]
  public let translation: String
  public let untagged: Bool

  public static let empty = ParsedOutput(sentences: [:], translation: "", untagged: false)
}

public enum OutputParser {
  public static let refusal = "<<refused>>"

  public static func parse(
    raw: String,
    complete: Bool,
    document: SourceDocument
  ) -> ParsedOutput {
    let trimmedStart = raw.drop(while: { $0.isWhitespace || $0.isNewline })
    let content = String(trimmedStart)
    if content.hasPrefix(refusal) || (!complete && refusal.hasPrefix(content)) {
      return .empty
    }

    var lines =
      raw
      .replacingOccurrences(of: "\r\n", with: "\n")
      .split(separator: "\n", omittingEmptySubsequences: false)
      .map(String.init)

    if !complete, let last = lines.last,
      last.range(of: #"^\[[^\]]*$"#, options: .regularExpression) != nil
    {
      lines.removeLast()
    }

    var sentences: [String: String] = [:]
    var untaggedLines: [String] = []
    var current: String?

    for rawLine in lines {
      let line = trimEnd(rawLine)
      let leadingTrimmed = String(line.drop(while: { $0.isWhitespace }))
      if let (id, rest) = matchTaggedLine(leadingTrimmed) {
        current = id
        sentences[id] = rest
      } else if let current, !line.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        sentences[current, default: ""] +=
          "\n" + line.trimmingCharacters(in: .whitespacesAndNewlines)
      } else if current == nil {
        untaggedLines.append(line)
      }
    }

    if current == nil {
      let translation = untaggedLines.joined(separator: "\n").trimmingCharacters(
        in: .whitespacesAndNewlines)
      return ParsedOutput(
        sentences: sentences, translation: translation, untagged: !translation.isEmpty)
    }

    let translation = DocumentSegmenter.joinLines(document.lines) { sentence in
      sentences[sentence.id]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }
    return ParsedOutput(sentences: sentences, translation: translation, untagged: false)
  }

  private static func trimEnd(_ string: String) -> String {
    var end = string.endIndex
    while end > string.startIndex {
      let prev = string.index(before: end)
      if string[prev].isWhitespace {
        end = prev
      } else {
        break
      }
    }
    return String(string[..<end])
  }

  private static func matchTaggedLine(_ line: String) -> (String, String)? {
    guard line.hasPrefix("[s") else { return nil }
    var idx = line.index(line.startIndex, offsetBy: 2)
    let digitsStart = idx
    while idx < line.endIndex, line[idx].isASCII, line[idx].isNumber {
      idx = line.index(after: idx)
    }
    guard idx > digitsStart, idx < line.endIndex, line[idx] == "]" else { return nil }
    let digits = line[digitsStart..<idx]
    var restStart = line.index(after: idx)
    if restStart < line.endIndex, line[restStart] == " " || line[restStart] == "\t" {
      restStart = line.index(after: restStart)
    }
    return ("s\(digits)", String(line[restStart...]))
  }
}
