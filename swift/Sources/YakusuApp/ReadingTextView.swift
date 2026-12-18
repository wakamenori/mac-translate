import AppKit
import SwiftUI
import YakusuCore

struct ReadingTextView: NSViewRepresentable {
  let lines: [DocumentLine<SentencePair>]
  let selectedSentenceID: String?
  let hoveredPhrase: String?
  var revisitHints: [RevisitHint] = []
  let theme: YakusuTheme
  let onSelectSentence: (String) -> Void
  let onLookupSelection: (String, String) -> Void

  func makeCoordinator() -> Coordinator {
    Coordinator(parent: self)
  }

  func makeNSView(context: Context) -> NSScrollView {
    let scrollView = NSScrollView()
    scrollView.hasVerticalScroller = true
    scrollView.drawsBackground = false
    scrollView.borderType = .noBorder
    scrollView.autohidesScrollers = true

    let textView = InteractiveReadingNSTextView()
    textView.isEditable = false
    textView.isSelectable = true
    textView.drawsBackground = false
    textView.textContainerInset = NSSize(width: 4, height: 8)
    textView.isVerticallyResizable = true
    textView.isHorizontallyResizable = false
    textView.autoresizingMask = [.width]
    textView.textContainer?.widthTracksTextView = true
    textView.textContainer?.lineFragmentPadding = 0
    textView.delegate = context.coordinator
    textView.onMouseUpSelection = { [weak coordinator = context.coordinator] range, clickCount in
      coordinator?.handleMouseUp(range: range, clickCount: clickCount)
    }

    scrollView.documentView = textView
    context.coordinator.textView = textView
    context.coordinator.updateAttributedText(from: self)
    return scrollView
  }

  func updateNSView(_ nsView: NSScrollView, context: Context) {
    context.coordinator.parent = self
    context.coordinator.updateAttributedText(from: self)
  }

  @MainActor
  final class Coordinator: NSObject, NSTextViewDelegate {
    var parent: ReadingTextView
    weak var textView: InteractiveReadingNSTextView?
    private var sentenceRanges: [(id: String, range: NSRange)] = []

    init(parent: ReadingTextView) {
      self.parent = parent
    }

    func updateAttributedText(from view: ReadingTextView) {
      guard let textView else { return }
      let savedSelection = textView.selectedRange()

      let full = NSMutableAttributedString()
      var ranges: [(id: String, range: NSRange)] = []

      let paragraphStyle = NSMutableParagraphStyle()
      paragraphStyle.lineSpacing = 8
      paragraphStyle.paragraphSpacing = 6

      let baseFont = NSFont.systemFont(ofSize: 15.5, weight: .regular)
      let baseAttrs: [NSAttributedString.Key: Any] = [
        .font: baseFont,
        .foregroundColor: view.theme.nsInk,
        .paragraphStyle: paragraphStyle,
      ]

      for line in view.lines {
        if line.sentences.isEmpty { continue }

        if full.length > 0 {
          let sep: String
          switch line.before {
          case .start: sep = ""
          case .newline: sep = "\n"
          case .blank: sep = "\n\n"
          }
          if !sep.isEmpty {
            full.append(NSAttributedString(string: sep, attributes: baseAttrs))
          }
        }

        var previousSource: String?
        for sentence in line.sentences {
          if let prev = previousSource {
            let glue = DocumentSegmenter.glue(prev, sentence.source)
            if !glue.isEmpty {
              full.append(NSAttributedString(string: glue, attributes: baseAttrs))
            }
          }

          let start = full.length
          let part = NSMutableAttributedString(string: sentence.source, attributes: baseAttrs)

          if view.selectedSentenceID == sentence.id {
            part.addAttribute(
              .backgroundColor,
              value: view.theme.nsSelectedSentence,
              range: NSRange(location: 0, length: part.length)
            )
          }

          for hint in view.revisitHints {
            let candidates = Set([hint.canonical, hint.selection].filter { !$0.isEmpty })
            let label = hint.canonical.isEmpty ? hint.selection : hint.canonical
            for phrase in candidates {
              for matchRange in findRanges(of: phrase, in: sentence.source) {
                part.addAttributes(
                  [
                    .underlineStyle: NSUnderlineStyle.single.rawValue
                      | NSUnderlineStyle.patternDot.rawValue,
                    .underlineColor: view.theme.nsAccent,
                    .toolTip: "前回の記録 (\(label)): \(hint.meaning)",
                  ],
                  range: matchRange
                )
              }
            }
          }

          if let hovered = view.hoveredPhrase, !hovered.isEmpty {
            for matchRange in findRanges(of: hovered, in: sentence.source) {
              part.addAttribute(
                .backgroundColor,
                value: view.theme.nsAccentSoft,
                range: matchRange
              )
            }
          }

          full.append(part)
          ranges.append((sentence.id, NSRange(location: start, length: part.length)))
          previousSource = sentence.source
        }
      }

      self.sentenceRanges = ranges
      textView.textStorage?.setAttributedString(full)
      if savedSelection.location + savedSelection.length <= full.length {
        textView.setSelectedRange(savedSelection)
      }
    }

    func handleMouseUp(range: NSRange, clickCount: Int) {
      guard let textView, let fullText = textView.textStorage?.string else { return }
      let nsText = fullText as NSString
      let sentenceID = resolveSentenceID(for: range)

      if range.length > 0 {
        let selected = nsText.substring(with: range).trimmingCharacters(
          in: .whitespacesAndNewlines
        )
        if !selected.isEmpty, let sentenceID {
          parent.onLookupSelection(selected, sentenceID)
          return
        }
      }

      if clickCount == 1, let sentenceID {
        parent.onSelectSentence(sentenceID)
      }
    }

    private func resolveSentenceID(for range: NSRange) -> String? {
      if let direct = sentenceRanges.first(where: { NSLocationInRange(range.location, $0.range) }) {
        return direct.id
      }
      if range.length > 0,
        let overlap = sentenceRanges.first(where: {
          NSIntersectionRange(range, $0.range).length > 0
        })
      {
        return overlap.id
      }
      if range.location > 0,
        let prev = sentenceRanges.first(where: { NSLocationInRange(range.location - 1, $0.range) })
      {
        return prev.id
      }
      return nil
    }

    private func findRanges(of phrase: String, in text: String) -> [NSRange] {
      let escaped = NSRegularExpression.escapedPattern(for: phrase)
      let pattern = "\\b\(escaped)\\b"
      guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive])
      else {
        return []
      }
      let nsRange = NSRange(text.startIndex..<text.endIndex, in: text)
      return regex.matches(in: text, range: nsRange).map(\.range)
    }
  }
}

final class InteractiveReadingNSTextView: NSTextView {
  var onMouseUpSelection: ((NSRange, Int) -> Void)?

  override func mouseUp(with event: NSEvent) {
    super.mouseUp(with: event)
    onMouseUpSelection?(selectedRange(), event.clickCount)
  }
}
