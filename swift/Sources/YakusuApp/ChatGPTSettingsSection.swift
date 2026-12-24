import SwiftUI
import YakusuCore

struct ChatGPTSettingsSection: View {
  @Bindable var model: AppModel
  let theme: YakusuTheme

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 8) {
        if model.chatGPTSigningIn {
          HeaderPillButton(
            title: "サインイン中... キャンセル",
            active: true,
            theme: theme
          ) {
            model.cancelChatGPTSignIn()
          }
        } else {
          HeaderPillButton(
            title: "ChatGPT で続行",
            accentStyle: true,
            theme: theme
          ) {
            model.signInChatGPT()
          }
        }

        Spacer()

        Button {
          model.openChatGPTUsage()
        } label: {
          HStack(spacing: 4) {
            Text("使用量を確認")
              .font(.system(size: 11.5, weight: .medium))
            Image(systemName: "arrow.up.right")
              .font(.system(size: 9.5, weight: .semibold))
          }
          .foregroundStyle(theme.ink2)
          .padding(.horizontal, 8)
          .padding(.vertical, 4)
          .background(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
              .fill(theme.surface)
          )
        }
        .buttonStyle(.plain)
      }

      if let statusMessage = model.chatGPTStatusMessage {
        Text(statusMessage)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink2)
          .padding(.horizontal, 10)
          .padding(.vertical, 7)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
              .fill(theme.surface)
          )
      }

      accountsList

      HStack(spacing: 8) {
        Text("モデル")
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(theme.ink2)
        Spacer()
        HStack(spacing: 6) {
          ForEach(AppModel.chatGPTModels, id: \.self) { modelName in
            HeaderPillButton(
              title: modelName,
              active: model.selectedChatGPTModel == modelName,
              theme: theme
            ) {
              model.selectChatGPTModel(modelName)
            }
          }
        }
      }
    }
  }

  private var accountsList: some View {
    VStack(alignment: .leading, spacing: 6) {
      if model.chatGPTAccounts.isEmpty {
        Text("サインイン済みのアカウントはありません。「ChatGPT で続行」からログインしてください。")
          .font(.system(size: 11.5))
          .foregroundStyle(theme.muted)
          .padding(.vertical, 4)
      } else {
        ForEach(model.chatGPTAccounts) { account in
          accountRow(account)
        }
      }
    }
  }

  private func accountRow(_ account: ChatGPTAccount) -> some View {
    let isSelected = model.activeChatGPTAccountId == account.id
    let badge = statusBadge(for: account.status)

    return HStack(spacing: 8) {
      Button {
        if account.status == .ready {
          model.selectChatGPTAccount(account.id, model: model.selectedChatGPTModel)
        } else if account.status == .locked {
          model.refreshChatGPTAccounts()
        } else {
          model.signInChatGPT(accountId: account.id)
        }
      } label: {
        HStack(spacing: 7) {
          Image(systemName: isSelected ? "largecircle.fill.circle" : "circle")
            .font(.system(size: 12.5))
            .foregroundStyle(isSelected ? theme.accent : theme.muted)

          Text(account.label)
            .font(.system(size: 12, weight: isSelected ? .semibold : .medium))
            .foregroundStyle(theme.ink)
            .lineLimit(1)
            .truncationMode(.middle)

          Text(badge.label)
            .font(.system(size: 10, weight: .medium))
            .foregroundStyle(badge.foreground)
            .padding(.horizontal, 5)
            .padding(.vertical, 1.5)
            .background(
              RoundedRectangle(cornerRadius: 4, style: .continuous)
                .fill(badge.background)
            )
        }
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)

      Spacer(minLength: 4)

      if account.status == .ready {
        HeaderPillButton(title: "サインアウト", theme: theme) {
          model.signOutChatGPT(accountId: account.id)
        }
      } else if account.status == .locked {
        HeaderPillButton(title: "再読み込み", accentStyle: true, theme: theme) {
          model.refreshChatGPTAccounts()
        }
      } else {
        HeaderPillButton(title: "再ログイン", accentStyle: true, theme: theme) {
          model.signInChatGPT(accountId: account.id)
        }
      }

      HeaderPillButton(title: "登録を削除", theme: theme) {
        model.removeChatGPTAccount(accountId: account.id)
      }
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 7)
    .background(
      RoundedRectangle(cornerRadius: 8, style: .continuous)
        .fill(isSelected ? theme.accentSoft.opacity(0.6) : theme.surface)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 8, style: .continuous)
        .stroke(isSelected ? theme.accent.opacity(0.35) : theme.line, lineWidth: 1)
    )
  }

  private func statusBadge(
    for status: ChatGPTAccountStatus
  ) -> (label: String, foreground: Color, background: Color) {
    switch status {
    case .ready:
      return ("利用可能", theme.accent, theme.accentSoft)
    case .signedOut:
      return ("サインアウト済み", theme.muted, theme.bg)
    case .locked:
      return ("ロック中", theme.errorText, theme.errorBg)
    case .consent, .signOutFailed:
      return ("要再ログイン", theme.errorText, theme.errorBg)
    }
  }
}
