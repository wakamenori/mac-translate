import SwiftUI
import YakusuCore

struct PhraseDetailCard: View {
  let card: ExplanationCard
  @Bindable var model: AppModel
  let theme: YakusuTheme

  var body: some View {
    let explanation: ParsedExplanation? = {
      switch card.status {
      case .loading(let partial): return partial
      case .ready(_, let exp): return exp
      case .error: return nil
      }
    }()

    VStack(alignment: .leading, spacing: 12) {
      HStack {
        Button {
          model.backToSentenceExplanation(for: card.sentenceId)
        } label: {
          Text("← 文の訳と重要語句")
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(theme.accent)
        }
        .buttonStyle(.plain)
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

      VStack(alignment: .leading, spacing: 6) {
        Text(card.selection)
          .font(.system(size: 16, weight: .semibold))
          .foregroundStyle(theme.ink)
          .textSelection(.enabled)

        if let explanation {
          HStack(spacing: 6) {
            if case .phrase(let pos, _, _, _, _) = explanation.detail, !pos.isEmpty {
              Text(pos)
                .font(.system(size: 10.5, weight: .medium))
                .foregroundStyle(theme.accent)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(
                  RoundedRectangle(cornerRadius: 4, style: .continuous)
                    .fill(theme.accentSoft)
                )
            }
            Text(explanation.category.label)
              .font(.system(size: 10.5))
              .foregroundStyle(theme.muted)

            if !explanation.canonical.isEmpty,
              explanation.canonical.lowercased() != card.selection.lowercased()
            {
              Text("基本形: \(explanation.canonical)")
                .font(.system(size: 10.5))
                .foregroundStyle(theme.muted)
                .lineLimit(1)
            }
          }
        }
      }

      if case .loading = card.status {
        HStack(spacing: 8) {
          ProgressView()
            .controlSize(.small)
          Text("語句を解説中…")
            .font(.system(size: 12))
            .foregroundStyle(theme.muted)
        }
      }

      if case .error(let message) = card.status {
        ExplanationErrorBox(message: message, theme: theme) {
          model.inspectPhrase(card.selection, in: card.sentenceId, forceRetry: true)
        }
      }

      if let explanation {
        Text(explanation.meaning)
          .font(.system(size: 14.5, weight: .medium))
          .lineSpacing(5)
          .foregroundStyle(theme.ink)
          .textSelection(.enabled)

        if case .phrase(_, let nuance, let pattern, let exampleEn, let exampleJa) =
          explanation.detail
        {
          if !nuance.isEmpty {
            Text(nuance)
              .font(.system(size: 12.5))
              .lineSpacing(5)
              .foregroundStyle(theme.ink2)
              .textSelection(.enabled)
          }

          if !pattern.isEmpty {
            VStack(alignment: .leading, spacing: 3) {
              Text("型・コロケーション")
                .font(.system(size: 10.5, weight: .semibold))
                .foregroundStyle(theme.muted)
              Text(pattern)
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(theme.ink)
                .textSelection(.enabled)
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
              RoundedRectangle(cornerRadius: 7, style: .continuous)
                .fill(theme.surface)
            )
          }

          if !exampleEn.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
              Text("例文")
                .font(.system(size: 10.5, weight: .semibold))
                .foregroundStyle(theme.muted)
              Text(exampleEn)
                .font(.system(size: 12.5))
                .lineSpacing(4)
                .foregroundStyle(theme.ink)
                .textSelection(.enabled)
              if !exampleJa.isEmpty {
                Text(exampleJa)
                  .font(.system(size: 12))
                  .lineSpacing(4)
                  .foregroundStyle(theme.ink2)
                  .textSelection(.enabled)
              }
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
              RoundedRectangle(cornerRadius: 7, style: .continuous)
                .fill(theme.surface)
            )
          }
        }
      }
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

struct ExplanationErrorBox: View {
  let message: String
  let theme: YakusuTheme
  let onRetry: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(message)
        .font(.system(size: 12.5))
        .foregroundStyle(theme.errorText)
      HeaderPillButton(title: "再試行", accentStyle: true, theme: theme, action: onRetry)
    }
    .padding(12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(
      RoundedRectangle(cornerRadius: 8, style: .continuous)
        .fill(theme.errorBg)
    )
  }
}
