import SwiftUI
import YakusuCore

struct RootView: View {
  @Environment(\.colorScheme) private var systemScheme
  @Bindable var model: AppModel

  private var effectiveScheme: ColorScheme {
    switch model.settings.appearance {
    case .system: return systemScheme
    case .light: return .light
    case .dark: return .dark
    }
  }

  private var theme: YakusuTheme {
    YakusuTheme.resolve(colorScheme: effectiveScheme)
  }

  var body: some View {
    ZStack {
      VStack(spacing: 0) {
        headerBar
        ProgressSweepBar(active: model.isBusy, theme: theme)
          .padding(.top, -1)

        if !model.hasAccessibilityPermission {
          permissionBanner
        }

        if model.isIdle {
          DraftCanvasView(model: model, theme: theme)
        } else if model.activeMode == .read {
          ReadingView(model: model, theme: theme)
        } else {
          BilingualView(model: model, theme: theme)
        }
      }
      .background(theme.bg)
      .foregroundStyle(theme.ink)

      if let toast = model.toastMessage {
        VStack {
          Spacer()
          Text(toast)
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(theme.ink)
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .background(
              Capsule()
                .fill(theme.elevated)
                .shadow(color: Color.black.opacity(0.18), radius: 12, y: 4)
            )
            .overlay(Capsule().stroke(theme.lineStrong, lineWidth: 1))
            .padding(.bottom, 22)
        }
        .transition(.opacity)
      }

      if model.settingsOpen {
        SettingsOverlay(model: model, theme: theme)
      }
    }
    .preferredColorScheme(
      model.settings.appearance == .system
        ? nil
        : (model.settings.appearance == .dark ? .dark : .light)
    )
    .background(
      WindowChromeConfigurator(backgroundHex: effectiveScheme == .dark ? 0x131313 : 0xFAFAFA)
    )
    .ignoresSafeArea(.container, edges: .top)
  }

  private var headerBar: some View {
    HStack(spacing: 12) {
      HStack(spacing: 8) {
        if model.isIdle && model.draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          Text("Yakusu")
            .font(.system(size: 12.5, weight: .semibold))
            .foregroundStyle(theme.ink2)
            .tracking(0.2)
        } else {
          HStack(spacing: 6) {
            Text(model.activeDirection.source.displayName)
              .font(.system(size: 12, weight: .semibold))
              .foregroundStyle(theme.ink2)
            Text("→")
              .font(.system(size: 12, weight: .bold))
              .foregroundStyle(theme.accent)
            Text(model.activeDirection.target.displayName)
              .font(.system(size: 12, weight: .semibold))
              .foregroundStyle(theme.ink2)
          }

          if let meta = model.session.content?.meta {
            Text(meta.fallback ? "\(meta.model) (fallback)" : meta.model)
              .font(.system(size: 10.5, weight: .medium, design: .monospaced))
              .foregroundStyle(theme.muted)
              .padding(.horizontal, 6)
              .padding(.vertical, 2)
              .background(
                RoundedRectangle(cornerRadius: 4, style: .continuous)
                  .fill(theme.surface)
              )
          }
        }
      }

      Spacer()

      HStack(spacing: 4) {
        if !model.isIdle {
          HeaderPillButton(
            title: "新規",
            kbd: "⌘N",
            theme: theme
          ) {
            model.startNewDraft()
          }

          if model.activeDirection == .enToJa {
            HeaderPillButton(
              title: model.activeMode == .read ? "全文対訳" : "リーディング",
              kbd: "⌘L",
              active: model.activeMode == .read,
              theme: theme
            ) {
              model.toggleMode()
            }
          }

          HeaderPillButton(
            title: model.activeMode == .read ? "全文訳をコピー" : "訳文をコピー",
            kbd: "⌘C",
            theme: theme
          ) {
            model.copyAllTranslations()
          }
        }

        if case .chatgpt = model.settings.translation {
          HeaderPillButton(title: "使用量", theme: theme) {
            model.openChatGPTUsage()
          }
        }

        HeaderPillButton(
          title: "AI復習",
          kbd: model.studySummary.learningCount > 0 ? "\(model.studySummary.learningCount)" : nil,
          theme: theme
        ) {
          model.copyAIReviewPrompt()
        }

        HeaderIconButton(
          systemName: "slider.horizontal.3",
          helpText: "設定 (⌘,)",
          theme: theme
        ) {
          if model.settingsOpen {
            model.closeSettings()
          } else {
            model.openSettings()
          }
        }
      }
    }
    .padding(.leading, 84)
    .padding(.trailing, 14)
    .frame(height: 44)
    .overlay(alignment: .bottom) {
      Rectangle().fill(theme.line).frame(height: 1)
    }
  }

  private var permissionBanner: some View {
    Button {
      model.openAccessibilitySettings()
    } label: {
      HStack(spacing: 8) {
        Text("選択した文章をショートカットで翻訳するには、アクセシビリティ権限を許可してください →")
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(theme.accent)
        Spacer()
      }
      .padding(.horizontal, 36)
      .padding(.vertical, 7)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(theme.accentSoft)
      .overlay(alignment: .bottom) {
        Rectangle().fill(theme.line).frame(height: 1)
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }
}
