import Foundation
import YakusuCore

enum CLIDispatch {
  static func handleIfNeeded(
    arguments: [String] = Array(CommandLine.arguments.dropFirst()),
    environment: [String: String] = ProcessInfo.processInfo.environment
  ) {
    let isLegacyMCP =
      environment["ELECTRON_RUN_AS_NODE"] == "1"
      && arguments.contains(where: { $0.contains("mcp") || $0.hasSuffix(".asar") })
    if arguments.contains("--mcp") || isLegacyMCP {
      let dataDir = MCPServer.resolveDataDir(arguments: arguments, environment: environment)
      MCPServer.runStdio(dataDir: dataDir)
      exit(0)
    }
    if let envPath = parseImportEnvPath(from: arguments) {
      runImportEnv(path: envPath)
    }
  }

  private static func parseImportEnvPath(from args: [String]) -> String? {
    for index in args.indices {
      let arg = args[index]
      if arg == "--import-env" {
        return index + 1 < args.count ? args[index + 1] : ""
      }
      if arg.hasPrefix("--import-env=") {
        return String(arg.dropFirst("--import-env=".count))
      }
    }
    return nil
  }

  private static func runImportEnv(path: String) -> Never {
    let stderr = FileHandle.standardError
    let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      stderr.write(Data("Usage: Yakusu --import-env <path>\n".utf8))
      exit(1)
    }
    let expanded = (trimmed as NSString).expandingTildeInPath
    let url = URL(fileURLWithPath: expanded).standardizedFileURL
    let content: String
    do {
      content = try String(contentsOf: url, encoding: .utf8)
    } catch {
      stderr.write(Data("Failed to read \(url.path): \(error.localizedDescription)\n".utf8))
      exit(1)
    }
    let keys = EnvLoader.loadKeys(from: content, environment: [:])
    let dataDir = AppModel.defaultAppSupportDir()
    let store = SettingsStore(
      directoryURL: dataDir,
      secretStore: AppModel.makeDefaultSecretStore(directory: dataDir)
    )
    var imported: [String] = []
    for provider in APIProvider.allCases {
      if let value = keys[provider], !value.isEmpty {
        do {
          try store.setAPIKey(value, for: provider)
          imported.append(provider.rawValue)
        } catch {
          stderr.write(Data("Failed to save \(provider.rawValue) key: \(error)\n".utf8))
          exit(1)
        }
      }
    }
    if imported.isEmpty {
      stderr.write(Data("No OPENAI_API_KEY or GROQ_API_KEY found in \(url.path)\n".utf8))
    } else {
      stderr.write(
        Data("Imported API keys to Keychain: \(imported.joined(separator: ", "))\n".utf8)
      )
    }
    exit(0)
  }
}
