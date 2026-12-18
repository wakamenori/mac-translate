import SwiftUI
import YakusuCore

struct DraftCanvasView: View {
  @Bindable var model: AppModel
  let theme: YakusuTheme

  var body: some View {
    let trimmed = model.draftText.trimmingCharacters(in: .whitespacesAndNewlines)
    let isEmpty = trimmed.isEmpty
    let charCount = model.draftText.count
    let isOverLimit = charCount > DocumentSegmenter.characterLimit
    let canRead = isEmpty || Prompts.directionFromText(trimmed) == .enToJa

    VStack(spacing: 0) {
      VStack(spacing: 0) {
        DraftEditorView(
          text: $model.draftText,
          sendKey: model.settings.sendKey,
          theme: theme,
          placeholder: "翻訳したい英語または日本語を入力、またはペースト…",
          autoFocus: !model.settingsOpen
        ) { mode in
          model.submitDraft(mode: mode)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(.horizontal, 28)
        .padding(.top, 24)
        .padding(.bottom, 12)

        Rectangle()
          .fill(theme.line)
          .frame(height: 1)
          .padding(.horizontal, 28)

        HStack(spacing: 12) {
          HStack(spacing: 10) {
            Text("\(charCount.formatted()) / \(DocumentSegmenter.characterLimit.formatted())")
              .font(.system(size: 11, weight: .medium, design: .monospaced))
              .foregroundStyle(isOverLimit ? theme.accent : theme.muted)

            if !model.isChatGPTModeActive && !model.hasAnyAPIKey {
              Button {
                model.openSettings()
              } label: {
                HStack(spacing: 4) {
                  Image(systemName: "key")
                    .font(.system(size: 10.5))
                  Text("APIキーを設定")
                    .font(.system(size: 11.5, weight: .medium))
                }
                .foregroundStyle(theme.accent)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(
                  RoundedRectangle(cornerRadius: 5, style: .continuous)
                    .fill(theme.accentSoft)
                )
              }
              .buttonStyle(.plain)
            }
          }

          Spacer()

          HStack(spacing: 8) {
            if canRead {
              HeaderPillButton(
                title: "リーディング",
                kbd: "⌘⇧↵",
                theme: theme
              ) {
                model.submitDraft(mode: .read)
              }
              .disabled(isEmpty)
              .opacity(isEmpty ? 0.45 : 1)
            }

            HeaderPillButton(
              title: "翻訳する",
              kbd: model.settings.sendKey.badge,
              accentStyle: true,
              theme: theme
            ) {
              model.submitDraft(mode: .translate)
            }
            .disabled(isEmpty)
            .opacity(isEmpty ? 0.45 : 1)
          }
        }
        .padding(.horizontal, 28)
        .padding(.vertical, 14)
      }
      .frame(maxWidth: 780, maxHeight: .infinity)
      .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
  }
}

struct BilingualView: View {
  @Bindable var model: AppModel
  let theme: YakusuTheme

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 0) {
        SessionStatusBanner(model: model, theme: theme)

        if model.session.content?.truncated == true {
          Text("入力が 10,000 文字を超えたため、先頭 10,000 文字のみ翻訳しています。")
            .font(.system(size: 12))
            .foregroundStyle(theme.muted)
            .padding(.bottom, 12)
        }

        let lines = model.session.lines
        ForEach(Array(lines.enumerated()), id: \.offset) { lineIndex, line in
          let topGap: CGFloat = (lineIndex > 0 && line.before == .blank) ? 14 : 0
          VStack(alignment: .leading, spacing: 0) {
            ForEach(line.sentences) { pair in
              HStack(alignment: .top, spacing: 28) {
                Text(pair.source)
                  .font(.system(size: 15))
                  .lineSpacing(7)
                  .foregroundStyle(theme.ink)
                  .textSelection(.enabled)
                  .frame(maxWidth: .infinity, alignment: .leading)

                Group {
                  if pair.target.isEmpty && model.session.isBusy {
                    Text("…")
                      .font(.system(size: 15))
                      .foregroundStyle(theme.muted)
                  } else {
                    Text(pair.target)
                      .font(.system(size: 15))
                      .lineSpacing(7)
                      .foregroundStyle(theme.ink)
                      .textSelection(.enabled)
                  }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
              }
              .padding(.vertical, 14)
              .overlay(alignment: .bottom) {
                Rectangle().fill(theme.line).frame(height: 1)
              }
            }
          }
          .padding(.top, topGap)
        }
      }
      .padding(.horizontal, 28)
      .padding(.vertical, 20)
      .frame(maxWidth: 1240)
      .frame(maxWidth: .infinity)
    }
  }
}

struct SessionStatusBanner: View {
  @Bindable var model: AppModel
  let theme: YakusuTheme

  var body: some View {
    if let failure = model.currentFailure {
      HStack(spacing: 12) {
        Text(failure.message)
          .font(.system(size: 12.5))
          .foregroundStyle(theme.errorText)
          .frame(maxWidth: .infinity, alignment: .leading)

        switch failure.action {
        case .retry:
          HeaderPillButton(title: "再試行", accentStyle: true, theme: theme) {
            model.retryTranslation()
          }
        case .settings:
          HeaderPillButton(title: "設定を開く", accentStyle: true, theme: theme) {
            model.openSettings()
          }
        case .usage:
          HeaderPillButton(title: "使用量を確認", accentStyle: true, theme: theme) {
            model.openChatGPTUsage()
          }
        case .none:
          EmptyView()
        }
      }
      .padding(.horizontal, 14)
      .padding(.vertical, 10)
      .background(
        RoundedRectangle(cornerRadius: 8, style: .continuous)
          .fill(theme.errorBg)
      )
      .padding(.bottom, 16)
    } else if model.isAborted {
      HStack(spacing: 12) {
        Text("翻訳を中断しました。")
          .font(.system(size: 12.5))
          .foregroundStyle(theme.ink2)
          .frame(maxWidth: .infinity, alignment: .leading)

        HeaderPillButton(title: "再試行", theme: theme) {
          model.retryTranslation()
        }
      }
      .padding(.horizontal, 14)
      .padding(.vertical, 10)
      .background(
        RoundedRectangle(cornerRadius: 8, style: .continuous)
          .fill(theme.surface)
      )
      .padding(.bottom, 16)
    }
  }
}
