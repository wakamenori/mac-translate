import AppKit
import SwiftUI
import YakusuCore

struct DraftEditorView: View {
  @Binding var text: String
  let sendKey: SendKeyPreference
  let theme: YakusuTheme
  let placeholder: String
  var autoFocus: Bool = true
  let onSubmit: (SessionMode) -> Void

  var body: some View {
    ZStack(alignment: .topLeading) {
      DraftTextViewRepresentable(
        text: $text,
        sendKey: sendKey,
        theme: theme,
        autoFocus: autoFocus,
        onSubmit: onSubmit
      )

      if text.isEmpty {
        Text(placeholder)
          .font(.system(size: 15.5, weight: .regular))
          .lineSpacing(7)
          .foregroundStyle(theme.muted)
          .padding(.leading, 4)
          .padding(.top, 8)
          .allowsHitTesting(false)
      }
    }
  }
}

private struct DraftTextViewRepresentable: NSViewRepresentable {
  @Binding var text: String
  let sendKey: SendKeyPreference
  let theme: YakusuTheme
  let autoFocus: Bool
  let onSubmit: (SessionMode) -> Void

  func makeCoordinator() -> Coordinator {
    Coordinator(parent: self)
  }

  func makeNSView(context: Context) -> NSScrollView {
    let scrollView = NSScrollView()
    scrollView.hasVerticalScroller = true
    scrollView.drawsBackground = false
    scrollView.borderType = .noBorder
    scrollView.autohidesScrollers = true

    let textView = DraftNSTextView()
    textView.isEditable = true
    textView.isSelectable = true
    textView.isRichText = false
    textView.importsGraphics = false
    textView.allowsUndo = true
    textView.drawsBackground = false
    textView.isAutomaticQuoteSubstitutionEnabled = false
    textView.isAutomaticDashSubstitutionEnabled = false
    textView.isAutomaticTextReplacementEnabled = false
    textView.isAutomaticSpellingCorrectionEnabled = false
    textView.textContainerInset = NSSize(width: 4, height: 8)
    textView.isVerticallyResizable = true
    textView.isHorizontallyResizable = false
    textView.autoresizingMask = [.width]
    textView.textContainer?.widthTracksTextView = true
    textView.textContainer?.lineFragmentPadding = 0
    textView.delegate = context.coordinator
    textView.sendKey = sendKey
    textView.onSubmit = { [weak coordinator = context.coordinator] mode in
      coordinator?.parent.onSubmit(mode)
    }

    applyStyling(to: textView, theme: theme)
    textView.string = text

    scrollView.documentView = textView
    context.coordinator.textView = textView

    if autoFocus {
      DispatchQueue.main.async {
        if let window = textView.window, window.firstResponder !== textView {
          window.makeFirstResponder(textView)
        }
      }
    }

    return scrollView
  }

  func updateNSView(_ nsView: NSScrollView, context: Context) {
    context.coordinator.parent = self
    guard let textView = context.coordinator.textView else { return }

    textView.sendKey = sendKey
    applyStyling(to: textView, theme: theme)

    if !textView.hasMarkedText() && textView.string != text {
      let selected = textView.selectedRange()
      textView.string = text
      let maxLoc = (text as NSString).length
      let safeRange = NSRange(
        location: min(selected.location, maxLoc),
        length: min(selected.length, max(0, maxLoc - min(selected.location, maxLoc)))
      )
      textView.setSelectedRange(safeRange)
    }
  }

  private func applyStyling(to textView: DraftNSTextView, theme: YakusuTheme) {
    let paragraphStyle = NSMutableParagraphStyle()
    paragraphStyle.lineSpacing = 7

    let font = NSFont.systemFont(ofSize: 15.5, weight: .regular)
    let attrs: [NSAttributedString.Key: Any] = [
      .font: font,
      .foregroundColor: theme.nsInk,
      .paragraphStyle: paragraphStyle,
    ]

    textView.font = font
    textView.textColor = theme.nsInk
    textView.insertionPointColor = theme.nsInk
    textView.defaultParagraphStyle = paragraphStyle
    textView.typingAttributes = attrs

    if let storage = textView.textStorage, storage.length > 0, !textView.hasMarkedText() {
      storage.beginEditing()
      storage.addAttributes(attrs, range: NSRange(location: 0, length: storage.length))
      storage.endEditing()
    }
  }

  @MainActor
  final class Coordinator: NSObject, NSTextViewDelegate {
    var parent: DraftTextViewRepresentable
    weak var textView: DraftNSTextView?

    init(parent: DraftTextViewRepresentable) {
      self.parent = parent
    }

    func textDidChange(_ notification: Notification) {
      guard let textView else { return }
      let updated = textView.string
      if parent.text != updated {
        parent.text = updated
      }
    }
  }
}

final class DraftNSTextView: NSTextView {
  var sendKey: SendKeyPreference = .modEnter
  var onSubmit: ((SessionMode) -> Void)?

  override func paste(_ sender: Any?) {
    pasteAsPlainText(sender)
  }

  override func keyDown(with event: NSEvent) {
    let isReturn = event.keyCode == 36 || event.keyCode == 76
    if isReturn && !hasMarkedText() {
      let flags = event.modifierFlags.intersection([.command, .shift, .option, .control])
      switch sendKey {
      case .enter:
        if flags.isEmpty || flags == .command {
          onSubmit?(.translate)
          return
        }
        if flags == [.command, .shift] {
          onSubmit?(.read)
          return
        }
        if flags == .shift {
          insertNewline(nil)
          return
        }
      case .modEnter:
        if flags == .command {
          onSubmit?(.translate)
          return
        }
        if flags == [.command, .shift] {
          onSubmit?(.read)
          return
        }
      }
    }
    super.keyDown(with: event)
  }
}
