import Foundation

public enum MCPServer {
  public static let supportedProtocolVersions = ["2025-06-18", "2025-03-26", "2024-11-05"]
  public static let studyLogURI = "yakusu://study/log.md"

  public static func resolveDataDir(
    arguments: [String] = Array(CommandLine.arguments.dropFirst()),
    environment: [String: String] = ProcessInfo.processInfo.environment
  ) -> URL {
    for index in arguments.indices {
      let arg = arguments[index]
      if arg == "--data-dir", index + 1 < arguments.count {
        let value = arguments[index + 1]
        if !value.isEmpty, !value.hasPrefix("--") { return resolvedURL(value) }
      } else if arg.hasPrefix("--data-dir=") {
        let value = String(arg.dropFirst("--data-dir=".count))
        if !value.isEmpty { return resolvedURL(value) }
      }
    }
    if let envDir = environment["YAKUSU_DATA_DIR"]?.trimmingCharacters(in: .whitespacesAndNewlines),
      !envDir.isEmpty
    {
      return resolvedURL(envDir)
    }
    return FileManager.default.homeDirectoryForCurrentUser
      .appendingPathComponent("Library/Application Support/Yakusu/study", isDirectory: true)
  }

  public static func runStdio(dataDir: URL) {
    let store = StudyStore(baseDir: dataDir)
    let stdout = FileHandle.standardOutput
    while let line = readLine(strippingNewline: true) {
      if let response = dispatch(jsonLine: line, store: store) {
        stdout.write(Data((response + "\n").utf8))
      }
    }
  }

  public static func dispatch(jsonLine: String, store: StudyStore) -> String? {
    let trimmed = jsonLine.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }

    let rawObject: Any
    do {
      rawObject = try JSONSerialization.jsonObject(with: Data(trimmed.utf8))
    } catch {
      return encodeError(id: NSNull(), code: -32700, message: "Parse error")
    }

    guard let msg = rawObject as? [String: Any],
      msg["jsonrpc"] as? String == "2.0",
      let method = msg["method"] as? String
    else {
      return encodeError(id: extractId(rawObject), code: -32600, message: "Invalid Request")
    }

    guard let rawId = msg["id"] else { return nil }
    guard isValidId(rawId) else {
      return encodeError(id: NSNull(), code: -32600, message: "Invalid Request")
    }
    if let rawParams = msg["params"], !(rawParams is [String: Any]) {
      return encodeError(id: rawId, code: -32600, message: "Invalid Request")
    }

    do {
      return try route(
        id: rawId, method: method, params: msg["params"] as? [String: Any], store: store)
    } catch {
      return encodeError(id: rawId, code: -32603, message: "Internal error")
    }
  }

  private static func route(id: Any, method: String, params: [String: Any]?, store: StudyStore)
    throws -> String?
  {
    switch method {
    case "initialize":
      let requested = params?["protocolVersion"] as? String ?? ""
      let version = supportedProtocolVersions.contains(requested) ? requested : "2024-11-05"
      return encodeResult(
        id: id,
        result: [
          "protocolVersion": version,
          "capabilities": ["tools": [:], "prompts": [:], "resources": [:]],
          "serverInfo": ["name": "yakusu", "version": "0.1.0"],
        ])
    case "notifications/initialized":
      return nil
    case "ping":
      return encodeResult(id: id, result: [:])
    case "tools/list":
      return encodeResult(id: id, result: ["tools": MCPPayloads.toolDefinitions()])
    case "tools/call":
      return try handleToolCall(id: id, params: params, store: store)
    case "resources/list":
      return encodeResult(
        id: id, result: ["resources": MCPPayloads.resourceDefinitions(uri: studyLogURI)])
    case "resources/read":
      guard let uri = params?["uri"] as? String, uri == studyLogURI else {
        return encodeError(id: id, code: -32602, message: "Unknown resource URI")
      }
      let markdown = StudyLogic.formatStudyMarkdown(items: try store.listItems())
      return encodeResult(
        id: id,
        result: [
          "contents": [["uri": studyLogURI, "mimeType": "text/markdown", "text": markdown]]
        ])
    case "prompts/list":
      return encodeResult(id: id, result: ["prompts": MCPPayloads.promptDefinitions()])
    case "prompts/get":
      return try handlePromptGet(id: id, params: params, store: store)
    default:
      return encodeError(id: id, code: -32601, message: "Method not found: \(method)")
    }
  }

  private static func handleToolCall(id: Any, params: [String: Any]?, store: StudyStore) throws
    -> String?
  {
    guard let params, let name = params["name"] as? String else {
      return encodeError(id: id, code: -32602, message: "Invalid tool call parameters")
    }
    if let rawArgs = params["arguments"], !(rawArgs is [String: Any]) {
      return encodeError(id: id, code: -32602, message: "Invalid tool call parameters")
    }
    let args = params["arguments"] as? [String: Any] ?? [:]

    switch name {
    case "get_study_items":
      return try callGetStudyItems(id: id, args: args, store: store)
    case "get_weakness_summary":
      guard args.isEmpty else {
        return encodeResult(id: id, result: toolError("Invalid arguments for get_weakness_summary"))
      }
      let summary = MCPPayloads.buildWeaknessSummary(items: try store.listItems())
      return encodeResult(id: id, result: try toolSuccess(summary))
    case "record_review_result":
      return try callRecordReview(id: id, args: args, store: store)
    default:
      return encodeResult(id: id, result: toolError("Unknown tool: \(name)"))
    }
  }

  private static func callGetStudyItems(id: Any, args: [String: Any], store: StudyStore) throws
    -> String?
  {
    let invalid = {
      encodeResult(id: id, result: toolError("Invalid arguments for get_study_items"))
    }
    guard Set(args.keys).isSubset(of: ["status", "category", "limit"]) else { return invalid() }
    let statusFilter: String
    if let raw = args["status"] {
      guard let s = raw as? String, ["learning", "mastered", "all"].contains(s) else {
        return invalid()
      }
      statusFilter = s
    } else {
      statusFilter = "learning"
    }
    var categoryFilter: StudyCategory?
    if let raw = args["category"] {
      guard let c = raw as? String, let parsed = StudyCategory(rawValue: c) else {
        return invalid()
      }
      categoryFilter = parsed
    }
    let limit: Int
    if let raw = args["limit"] {
      guard let l = exactInt(raw), (1...100).contains(l) else { return invalid() }
      limit = l
    } else {
      limit = 20
    }

    let allItems = try store.listItems()
    let filtered = Array(
      allItems
        .filter { statusFilter == "all" || $0.status.rawValue == statusFilter }
        .filter { categoryFilter == nil || $0.category == categoryFilter }
        .prefix(limit)
    )
    struct Payload: Encodable {
      let learningCount, masteredCount, returnedCount: Int
      let items: [StudyItem]
    }
    let payload = Payload(
      learningCount: allItems.filter { $0.status == .learning }.count,
      masteredCount: allItems.filter { $0.status == .mastered }.count,
      returnedCount: filtered.count, items: filtered)
    return encodeResult(id: id, result: try toolSuccess(payload))
  }

  private static func callRecordReview(id: Any, args: [String: Any], store: StudyStore) throws
    -> String?
  {
    let invalid = {
      encodeResult(id: id, result: toolError("Invalid arguments for record_review_result"))
    }
    guard Set(args.keys).isSubset(of: ["itemId", "outcome", "status", "note"]),
      let itemId = args["itemId"] as? String, UUID(uuidString: itemId) != nil,
      let outcomeRaw = args["outcome"] as? String, let outcome = ReviewOutcome(rawValue: outcomeRaw)
    else { return invalid() }
    var statusOverride: StudyStatus?
    if let raw = args["status"] {
      guard let s = raw as? String, let parsed = StudyStatus(rawValue: s) else { return invalid() }
      statusOverride = parsed
    }
    var note: String?
    if let raw = args["note"] {
      guard let n = raw as? String, n.count <= 1000 else { return invalid() }
      note = n
    }

    do {
      let result = try store.recordReview(
        itemId: itemId, outcome: outcome, status: statusOverride, note: note)
      struct Payload: Encodable { let item: StudyItem }
      return encodeResult(id: id, result: try toolSuccess(Payload(item: result.item)))
    } catch StudyStoreError.itemNotFound {
      return encodeResult(id: id, result: toolError("Study item not found: \(itemId)"))
    }
  }

  private static func handlePromptGet(id: Any, params: [String: Any]?, store: StudyStore) throws
    -> String?
  {
    guard let params, let name = params["name"] as? String else {
      return encodeError(id: id, code: -32602, message: "Invalid prompt parameters")
    }
    var promptArgs: [String: String] = [:]
    if let rawArgs = params["arguments"] {
      guard let dict = rawArgs as? [String: String] else {
        return encodeError(id: id, code: -32602, message: "Invalid prompt parameters")
      }
      promptArgs = dict
    }

    let items = try store.listItems()
    let description: String
    let text: String
    switch name {
    case "socratic-quiz", "review_weaknesses":
      let parsed = promptArgs["limit"].flatMap { Int($0) } ?? 10
      let limit = (1...50).contains(parsed) ? parsed : 10
      description = "記録されたつまずき表現を新しい例文で1問ずつ対話形式で出題します。"
      text = StudyLogic.buildSocraticCoachPrompt(items: items, limit: limit)
    case "narrow-reading":
      description = "学習中の表現を自然に織り交ぜた180〜250語の短い英文記事を作成します。"
      text = MCPPayloads.buildNarrowReadingPrompt(items: items, topic: promptArgs["topic"])
    case "weakness-diagnosis":
      description = "記録されたつまずきデータから読解上の弱点トップ3と対策を診断します。"
      text = MCPPayloads.buildWeaknessDiagnosisPrompt(items: items)
    default:
      return encodeError(id: id, code: -32602, message: "Unknown prompt: \(name)")
    }

    return encodeResult(
      id: id,
      result: [
        "description": description,
        "messages": [["role": "user", "content": ["type": "text", "text": text]]],
      ])
  }

  private static func toolSuccess<T: Encodable>(_ payload: T) throws -> [String: Any] {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
    let text = String(data: try encoder.encode(payload), encoding: .utf8) ?? "{}"
    return ["content": [["type": "text", "text": text]]]
  }

  private static func toolError(_ message: String) -> [String: Any] {
    ["content": [["type": "text", "text": message]], "isError": true]
  }

  private static func encodeResult(id: Any, result: [String: Any]) -> String? {
    serializeJSON(["jsonrpc": "2.0", "id": id, "result": result])
  }

  private static func encodeError(id: Any, code: Int, message: String) -> String? {
    serializeJSON(["jsonrpc": "2.0", "id": id, "error": ["code": code, "message": message]])
  }

  private static func serializeJSON(_ object: [String: Any]) -> String? {
    guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
    else { return nil }
    return String(data: data, encoding: .utf8)
  }

  private static func extractId(_ raw: Any) -> Any {
    guard let dict = raw as? [String: Any], let id = dict["id"], isValidId(id) else {
      return NSNull()
    }
    return id
  }

  private static func isValidId(_ value: Any) -> Bool {
    if value is String || value is NSNull { return true }
    if let num = value as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID() { return true }
    return false
  }

  private static func exactInt(_ value: Any) -> Int? {
    guard let num = value as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID() else { return nil }
    let d = num.doubleValue
    guard d.isFinite, floor(d) == d, d >= Double(Int.min), d <= Double(Int.max) else { return nil }
    return num.intValue
  }

  private static func resolvedURL(_ rawPath: String) -> URL {
    let expanded = (rawPath as NSString).expandingTildeInPath
    return URL(fileURLWithPath: expanded).standardizedFileURL
  }
}
