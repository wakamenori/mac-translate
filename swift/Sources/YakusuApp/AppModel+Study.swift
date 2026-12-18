import AppKit
import Foundation
import YakusuCore

extension AppModel {
  nonisolated static func defaultAppSupportDir() -> URL {
    let appSupport =
      FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
      ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent(
        "Library/Application Support")
    return appSupport.appendingPathComponent("Yakusu", isDirectory: true)
  }

  nonisolated static func makeDefaultSecretStore(
    directory: URL = defaultAppSupportDir()
  ) -> any SecretStore {
    EncryptedVaultSecretStore(
      vaultURL: directory.appendingPathComponent("secrets.vault.json"),
      keyStore: KeychainSecretStore(service: "local.yakusu.native"),
      legacyStore: KeychainSecretStore(service: "local.yakusu.native")
    )
  }

  static func makeDefaultSettingsStore(
    directory: URL = defaultAppSupportDir(),
    secretStore: (any SecretStore)? = nil
  ) -> SettingsStore {
    let env = ProcessInfo.processInfo.environment
    let envKeys: [APIProvider: String]
    if env["YAKUSU_LOAD_ENV"] == "1" {
      let envFileURL = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
        .appendingPathComponent(".env")
      envKeys = EnvLoader.loadKeys(fromFileAt: envFileURL, environment: env)
    } else {
      envKeys = EnvLoader.loadKeys(from: "", environment: env)
    }
    return SettingsStore(
      directoryURL: directory,
      secretStore: secretStore ?? makeDefaultSecretStore(directory: directory),
      envKeys: envKeys
    )
  }

  func refreshStudySummary() {
    if let summary = try? studyStore.summary() {
      studySummary = summary
    }
  }

  func recordStudyCapture(
    selection: String,
    sentence: String,
    sentenceTranslation: String,
    contextBefore: String,
    contextAfter: String,
    explanation: ParsedExplanation
  ) -> String {
    let capture = StudyCapture(
      selection: selection,
      sentence: sentence,
      sentenceTranslation: sentenceTranslation,
      contextBefore: contextBefore,
      contextAfter: contextAfter,
      meaning: explanation.meaning,
      canonical: explanation.canonical,
      category: explanation.category,
      explanation: explanation.explanation
    )
    do {
      let item = try studyStore.recordCapture(capture)
      refreshStudySummary()
      return item.id
    } catch {
      return ""
    }
  }

  func undoStudyCapture(studyItemId: String, cardId: String) {
    guard !studyItemId.isEmpty else { return }
    do {
      let removed = try studyStore.undoCapture(id: studyItemId)
      session = session.removeExplanation(
        cardId: cardId,
        studyItemId: studyItemId,
        generation: session.generation
      )
      refreshStudySummary()
      if removed {
        showToast("学習記録を取り消しました")
      }
    } catch {
      showToast("学習記録の取り消しに失敗しました")
    }
  }

  func copyAIReviewPrompt() {
    do {
      let items = try studyStore.listItems()
      let prompt = StudyLogic.buildSocraticCoachPrompt(items: items)
      NSPasteboard.general.clearContents()
      NSPasteboard.general.setString(prompt, forType: .string)
      showToast("AI復習プロンプトをコピーしました")
    } catch {
      showToast("学習ログの読み込みに失敗しました")
    }
  }

  func copyMCPConfig() {
    struct Entry: Encodable {
      let command: String
      let args: [String]
    }
    let rawExec =
      Bundle.main.executablePath
      ?? CommandLine.arguments.first
      ?? "/Applications/Yakusu.app/Contents/MacOS/Yakusu"
    let execPath = URL(fileURLWithPath: rawExec).standardizedFileURL.path
    let payload = ["yakusu": Entry(command: execPath, args: ["--mcp"])]
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .withoutEscapingSlashes]
    guard let data = try? encoder.encode(payload),
      let json = String(data: data, encoding: .utf8)
    else {
      showToast("MCP設定の生成に失敗しました")
      return
    }
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(json, forType: .string)
    showToast("MCP設定をコピーしました")
  }
}
