import SwiftUI
import YakusuCore

struct ReadingView: View {
  @Bindable var model: AppModel
  let theme: YakusuTheme

  var body: some View {
    VStack(spacing: 0) {
      if model.currentFailure != nil || model.isAborted {
        SessionStatusBanner(model: model, theme: theme)
          .padding(.horizontal, 28)
          .padding(.top, 16)
          .frame(maxWidth: 1240)
          .frame(maxWidth: .infinity)
      }

      HStack(alignment: .top, spacing: 28) {
        VStack(alignment: .leading, spacing: 10) {
          Text("原文")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(theme.muted)
            .tracking(0.4)

          ReadingTextView(
            lines: model.session.lines,
            selectedSentenceID: model.selectedSentenceID,
            hoveredPhrase: model.hoveredPhrase,
            revisitHints: model.studySummary.revisitHints,
            theme: theme,
            onSelectSentence: { id in
              model.inspectSentence(id)
            },
            onLookupSelection: { phrase, sentenceID in
              model.inspectPhrase(phrase, in: sentenceID)
            }
          )
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)

        Rectangle()
          .fill(theme.line)
          .frame(width: 1)
          .padding(.vertical, 4)

        ScrollView {
          readingInspector
            .padding(.bottom, 24)
        }
        .frame(width: 360)
      }
      .padding(.horizontal, 28)
      .padding(.top, 20)
      .frame(maxWidth: 1240, maxHeight: .infinity)
      .frame(maxWidth: .infinity)
    }
  }

  @ViewBuilder
  private var readingInspector: some View {
    if let card = model.activeExplanationCard {
      VStack(alignment: .leading, spacing: 16) {
        if card.scope == .phrase {
          PhraseDetailCard(card: card, model: model, theme: theme)
        } else {
          sentenceCardView(card)
        }
      }
    } else {
      VStack(alignment: .leading, spacing: 8) {
        Text("リーディング解説")
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(theme.muted)
        Text("原文の文をクリックすると訳と重要語句を表示します。語句を選択・ダブルクリックすると詳しく解説します。")
          .font(.system(size: 13))
          .lineSpacing(5)
          .foregroundStyle(theme.ink2)
      }
      .padding(14)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(
        RoundedRectangle(cornerRadius: 10, style: .continuous)
          .fill(theme.elevated)
      )
      .overlay(
        RoundedRectangle(cornerRadius: 10, style: .continuous)
          .stroke(theme.line, lineWidth: 1)
      )
    }
  }

  @ViewBuilder
  private func sentenceCardView(_ card: ExplanationCard) -> some View {
    let pair = model.sentencePair(id: card.sentenceId)
    let explanation: ParsedExplanation? = {
      switch card.status {
      case .loading(let partial): return partial
      case .ready(_, let exp): return exp
      case .error: return nil
      }
    }()

    let translationText =
      (pair?.target.isEmpty == false ? pair?.target : nil)
      ?? explanation?.meaning
      ?? ""

    VStack(alignment: .leading, spacing: 6) {
      HStack {
        Text("文の訳")
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(theme.muted)
        Spacer()
        if case .ready(let studyItemId, _) = card.status, !studyItemId.isEmpty {
          Button {
            model.undoStudyCapture(studyItemId: studyItemId, cardId: card.id)
          } label: {
            Text("記録を取り消す")
              .font(.system(size: 11, weight: .medium))
              .foregroundStyle(theme.muted)
          }
          .buttonStyle(.plain)
        }
      }
      if translationText.isEmpty && model.session.isBusy {
        Text("翻訳中…")
          .font(.system(size: 13.5))
          .foregroundStyle(theme.muted)
      } else {
        Text(translationText)
          .font(.system(size: 14.5))
          .lineSpacing(6)
          .foregroundStyle(theme.ink)
          .textSelection(.enabled)
      }
    }

    if case .loading = card.status {
      HStack(spacing: 8) {
        ProgressView()
          .controlSize(.small)
        Text("重要語句と構文を解析中…")
          .font(.system(size: 12))
          .foregroundStyle(theme.muted)
      }
      .padding(.vertical, 2)
    }

    if case .error(let message) = card.status {
      ExplanationErrorBox(message: message, theme: theme) {
        model.inspectSentence(card.sentenceId, forceRetry: true)
      }
    }

    if let explanation, case .sentence(let vocab, let syntaxNote) = explanation.detail {
      if !syntaxNote.isEmpty {
        VStack(alignment: .leading, spacing: 4) {
          Text("構文メモ")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(theme.accent)
          Text(syntaxNote)
            .font(.system(size: 12.5))
            .lineSpacing(4)
            .foregroundStyle(theme.ink2)
            .textSelection(.enabled)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
          RoundedRectangle(cornerRadius: 8, style: .continuous)
            .fill(theme.accentSoft)
        )
      }

      if !vocab.isEmpty {
        VStack(alignment: .leading, spacing: 8) {
          Text("重要語句・イディオム")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(theme.muted)

          ForEach(Array(vocab.enumerated()), id: \.offset) { _, item in
            VocabRowCard(
              item: item,
              highlighted: model.hoveredPhrase == item.term,
              theme: theme
            )
            .onHover { hovering in
              if hovering {
                model.hoveredPhrase = item.term
              } else if model.hoveredPhrase == item.term {
                model.hoveredPhrase = nil
              }
            }
            .onTapGesture {
              model.inspectPhrase(item.term, in: card.sentenceId)
            }
          }
        }
      } else if case .ready = card.status, syntaxNote.isEmpty {
        Text("この文に特筆すべき重要語句はありません。")
          .font(.system(size: 12.5))
          .foregroundStyle(theme.muted)
      }
    }
  }
}

struct VocabRowCard: View {
  let item: SentenceVocabItem
  let highlighted: Bool
  let theme: YakusuTheme

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      HStack(alignment: .firstTextBaseline, spacing: 6) {
        Text(item.term)
          .font(.system(size: 13.5, weight: .semibold))
          .foregroundStyle(highlighted ? theme.accent : theme.ink)
        Text(item.pos)
          .font(.system(size: 10.5))
          .foregroundStyle(theme.muted)
      }
      Text(item.meaning)
        .font(.system(size: 13, weight: .medium))
        .foregroundStyle(theme.ink)
      if !item.note.isEmpty {
        Text(item.note)
          .font(.system(size: 12))
          .lineSpacing(4)
          .foregroundStyle(theme.ink2)
      }
    }
    .padding(12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(
      RoundedRectangle(cornerRadius: 8, style: .continuous)
        .fill(highlighted ? theme.accentSoft : theme.elevated)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 8, style: .continuous)
        .stroke(highlighted ? theme.accent.opacity(0.32) : theme.line, lineWidth: 1)
    )
  }
}
