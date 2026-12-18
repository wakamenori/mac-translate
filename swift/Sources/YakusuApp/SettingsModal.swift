import SwiftUI
import YakusuCore

struct SettingsOverlay: View {
  @Bindable var model: AppModel
  let theme: YakusuTheme

  var body: some View {
    ZStack {
      theme.backdrop
        .ignoresSafeArea()
        .onTapGesture { model.closeSettings() }

      VStack(alignment: .leading, spacing: 18) {
        HStack {
          Text("設定")
            .font(.system(size: 15, weight: .semibold))
          Spacer()
          HeaderIconButton(systemName: "xmark", helpText: "閉じる (Esc)", theme: theme) {
            model.closeSettings()
          }
        }

        VStack(alignment: .leading, spacing: 12) {
          HStack {
            Text("翻訳エンジン")
              .font(.system(size: 12, weight: .semibold))
              .foregroundStyle(theme.ink2)
            Spacer()
            HStack(spacing: 6) {
              HeaderPillButton(
                title: "ChatGPTプラン",
                active: model.chatGPTPanelSelected,
                theme: theme
              ) {
                model.switchSettingsTranslationTab(toChatGPT: true)
              }
              HeaderPillButton(
                title: "APIキー",
                active: !model.chatGPTPanelSelected,
                theme: theme
              ) {
                model.switchSettingsTranslationTab(toChatGPT: false)
              }
            }
          }

          if model.chatGPTPanelSelected {
            ChatGPTSettingsSection(model: model, theme: theme)
          } else {
            apiKeyRow(
              title: "OpenAI", placeholder: "sk-...", provider: .openai,
              input: $model.openAIKeyInput
            )
            apiKeyRow(
              title: "Groq（フォールバック）", placeholder: "gsk_...", provider: .groq,
              input: $model.groqKeyInput
            )
          }
        }

        Rectangle().fill(theme.line).frame(height: 1)

        shortcutsSection

        Rectangle().fill(theme.line).frame(height: 1)

        studySection

        Rectangle().fill(theme.line).frame(height: 1)

        HStack {
          Text("送信キー")
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(theme.ink2)
          Spacer()
          HStack(spacing: 6) {
            ForEach([SendKeyPreference.modEnter, .enter], id: \.self) { pref in
              HeaderPillButton(
                title: pref.badge,
                active: model.settings.sendKey == pref,
                theme: theme
              ) {
                model.updateSendKey(pref)
              }
            }
          }
        }

        HStack {
          Text("外観")
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(theme.ink2)
          Spacer()
          HStack(spacing: 6) {
            ForEach(AppearancePreference.allCases, id: \.self) { pref in
              HeaderPillButton(
                title: pref == .system ? "システム" : (pref == .light ? "ライト" : "ダーク"),
                active: model.settings.appearance == pref,
                theme: theme
              ) {
                model.updateAppearance(pref)
              }
            }
          }
        }
      }
      .padding(22)
      .frame(width: 480)
      .background(
        RoundedRectangle(cornerRadius: 12, style: .continuous)
          .fill(theme.elevated)
          .shadow(color: Color.black.opacity(0.24), radius: 28, y: 12)
      )
      .overlay(
        RoundedRectangle(cornerRadius: 12, style: .continuous)
          .stroke(theme.lineStrong, lineWidth: 1)
      )
    }
  }

  private func apiKeyRow(
    title: String,
    placeholder: String,
    provider: APIProvider,
    input: Binding<String>
  ) -> some View {
    let configured = model.keyAvailability[provider] == true
    let canSave = !input.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty

    return VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 8) {
        Text(title)
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(theme.ink)
        Text(configured ? "設定済み" : "未設定")
          .font(.system(size: 10.5, weight: .medium))
          .foregroundStyle(configured ? theme.accent : theme.muted)
          .padding(.horizontal, 6)
          .padding(.vertical, 1.5)
          .background(
            RoundedRectangle(cornerRadius: 4, style: .continuous)
              .fill(configured ? theme.accentSoft : theme.surface)
          )
        Spacer()
      }

      HStack(spacing: 6) {
        SecureField(placeholder, text: input)
          .textFieldStyle(.plain)
          .font(.system(size: 12.5, design: .monospaced))
          .foregroundStyle(theme.ink)
          .padding(.horizontal, 10)
          .padding(.vertical, 6)
          .background(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
              .fill(theme.surface)
          )
          .overlay(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
              .stroke(theme.lineStrong, lineWidth: 1)
          )
          .onSubmit {
            if canSave {
              model.saveAPIKey(for: provider)
            }
          }

        HeaderPillButton(title: "保存", accentStyle: canSave, theme: theme) {
          model.saveAPIKey(for: provider)
        }
        .disabled(!canSave)
        .opacity(canSave ? 1 : 0.45)

        if configured {
          HeaderPillButton(title: "削除", theme: theme) {
            model.clearAPIKey(for: provider)
          }
        }
      }
    }
  }

  private var shortcutsSection: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        Text("グローバルショートカット")
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(theme.ink2)
        Spacer()
        HeaderPillButton(title: "初期値に戻す", theme: theme) {
          model.resetShortcutsToDefaults()
        }
      }

      ForEach(HotKeyAction.allCases, id: \.self) { action in
        shortcutRow(for: action)
      }

      HStack(spacing: 8) {
        Text("アクセシビリティ権限")
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(theme.ink2)
        Text(model.hasAccessibilityPermission ? "許可済み" : "未許可")
          .font(.system(size: 10.5, weight: .medium))
          .foregroundStyle(model.hasAccessibilityPermission ? theme.accent : theme.errorText)
          .padding(.horizontal, 6)
          .padding(.vertical, 1.5)
          .background(
            RoundedRectangle(cornerRadius: 4, style: .continuous)
              .fill(model.hasAccessibilityPermission ? theme.accentSoft : theme.errorBg)
          )
        Spacer()
        HeaderPillButton(
          title: "システム設定を開く",
          accentStyle: !model.hasAccessibilityPermission,
          theme: theme
        ) {
          model.openAccessibilitySettings()
        }
      }
      .padding(.top, 2)
    }
  }

  private var studySection: some View {
    let learning = model.studySummary.learningCount
    let mastered = model.studySummary.masteredCount
    return VStack(alignment: .leading, spacing: 8) {
      HStack {
        Text("学習ログ・MCP").font(.system(size: 12, weight: .semibold)).foregroundStyle(theme.ink2)
        Spacer()
        Text("学習中 \(learning) 件 / 定着 \(mastered) 件")
          .font(.system(size: 11, weight: .medium))
          .foregroundStyle(theme.muted)
      }
      HStack(spacing: 8) {
        HeaderPillButton(title: "AI復習プロンプトをコピー", theme: theme) {
          model.copyAIReviewPrompt()
        }
        HeaderPillButton(title: "MCP設定をコピー", theme: theme) {
          model.copyMCPConfig()
        }
      }
    }
  }

  private func shortcutRow(for action: HotKeyAction) -> some View {
    let isRecording = model.recordingShortcut == action
    let registered = model.hotKeyStatus[action] ?? false
    let badge = HotKeyParser.displayBadge(for: model.shortcutString(for: action))

    return HStack(spacing: 8) {
      Text(action.title)
        .font(.system(size: 12, weight: .medium))
        .foregroundStyle(theme.ink)

      if !isRecording {
        Text(registered ? "有効" : "競合")
          .font(.system(size: 10, weight: .medium))
          .foregroundStyle(registered ? theme.muted : theme.errorText)
          .padding(.horizontal, 5)
          .padding(.vertical, 1)
          .background(
            RoundedRectangle(cornerRadius: 4, style: .continuous)
              .fill(registered ? theme.surface : theme.errorBg)
          )
      }

      Spacer()

      if isRecording {
        HeaderPillButton(
          title: "キーを入力... (Escで取消)",
          active: true,
          theme: theme
        ) {
          model.cancelShortcutRecording()
        }
      } else {
        Button {
          model.beginShortcutRecording(action)
        } label: {
          HStack(spacing: 6) {
            KbdBadge(text: badge, theme: theme)
            Text("変更")
              .font(.system(size: 11, weight: .medium))
              .foregroundStyle(theme.ink2)
          }
          .padding(.horizontal, 8)
          .padding(.vertical, 4)
          .background(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
              .fill(theme.surface)
          )
        }
        .buttonStyle(.plain)
      }
    }
  }
}
