import Foundation
import Testing

@testable import YakusuCore

@Suite("StudyStore and MCPServer")
struct StudyAndMCPTests {
  private func makeTempDir() throws -> URL {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("yakusu-study-test-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir
  }

  private func makeCapture(
    id: String = UUID().uuidString.lowercased(),
    createdAt: String = "2026-04-01T10:00:00.000Z",
    selection: String = "fall back on",
    sentence: String = "We can fall back on the previous release.",
    sentenceTranslation: String = "前のリリースにフォールバックできます。",
    meaning: String = "〜に頼る、切り替える",
    canonical: String = "fall back on",
    category: StudyCategory = .idiom,
    explanation: String = "代替手段に頼るという意味の句動詞。"
  ) -> StudyCapture {
    StudyCapture(
      id: id,
      createdAt: createdAt,
      selection: selection,
      sentence: sentence,
      sentenceTranslation: sentenceTranslation,
      meaning: meaning,
      canonical: canonical,
      category: category,
      explanation: explanation
    )
  }

  private func parseJSON(_ raw: String?) throws -> [String: Any] {
    let text = try #require(raw)
    let obj = try JSONSerialization.jsonObject(with: Data(text.utf8))
    return try #require(obj as? [String: Any])
  }

  private func decodeToolPayload(_ response: [String: Any]) throws -> [String: Any] {
    let result = try #require(response["result"] as? [String: Any])
    let content = try #require(result["content"] as? [[String: Any]])
    let text = try #require(content.first?["text"] as? String)
    let obj = try JSONSerialization.jsonObject(with: Data(text.utf8))
    return try #require(obj as? [String: Any])
  }

  @Test("Records captures, soft-deletes on undo, and writes study-log.md")
  func captureAndUndo() throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    let store = StudyStore(baseDir: dir)
    let first = makeCapture(
      id: "11111111-1111-4111-8111-111111111111",
      createdAt: "2026-04-01T09:00:00.000Z",
      canonical: "fall back on"
    )
    let second = makeCapture(
      id: "22222222-2222-4222-8222-222222222222",
      createdAt: "2026-04-02T09:00:00.000Z",
      selection: "FALL BACK ON",
      canonical: "  Fall  Back On ",
      category: .idiom
    )

    _ = try store.recordCapture(first)
    _ = try store.recordCapture(second)

    let items = try store.listItems()
    #expect(items.count == 2)
    #expect(items[0].id == second.id)
    #expect(items[1].id == first.id)

    let summary = try store.summary()
    #expect(summary.learningCount == 2)
    #expect(summary.masteredCount == 0)
    #expect(summary.revisitHints.count == 1)
    #expect(summary.logPath == store.logURL.path)

    let log = try String(contentsOf: store.logURL, encoding: .utf8)
    #expect(log.contains("# Yakusu 英語つまずきログ"))
    #expect(log.contains("- 学習中: 2件"))
    #expect(log.contains("### `fall back on`（熟語・コロケーション）"))

    #expect(try store.undoCapture(id: first.id) == true)
    #expect(try store.undoCapture(id: first.id) == false)
    #expect(try store.listItems().map(\.id) == [second.id])

    let rawCaptures = try String(contentsOf: store.capturesURL, encoding: .utf8)
    #expect(rawCaptures.contains("\"version\" : 1"))
    #expect(rawCaptures.contains("\"deletedAt\""))

    #expect(throws: StudyStoreError.itemNotFound(first.id)) {
      _ = try store.recordReview(itemId: first.id, outcome: .solved)
    }
  }

  @Test(
    "recordCapture creates 0600 .study.lock and returns durable id even when study-log.md regeneration fails"
  )
  func lockPermissionsAndDurableCaptureOnLogFailure() throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    let store = StudyStore(baseDir: dir)
    // Make study-log.md impossible to overwrite by placing a directory at its path
    try FileManager.default.createDirectory(at: store.logURL, withIntermediateDirectories: true)

    let capture = makeCapture(id: "66666666-6666-4666-8666-666666666666")
    let item = try store.recordCapture(capture)
    #expect(item.id == capture.id)

    let attrs = try FileManager.default.attributesOfItem(atPath: store.lockURL.path)
    let perms = try #require(attrs[.posixPermissions] as? NSNumber)
    #expect(perms.intValue & 0o777 == 0o600)

    let rawCaptures = try String(contentsOf: store.capturesURL, encoding: .utf8)
    #expect(rawCaptures.contains(capture.id))

    // Undo must also succeed and persist deletedAt even if study-log.md cannot be regenerated
    #expect(try store.undoCapture(id: capture.id) == true)
    let afterUndo = try String(contentsOf: store.capturesURL, encoding: .utf8)
    #expect(afterUndo.contains("\"deletedAt\""))
  }

  @Test("Records reviews into reviews.sqlite and masters after 2 consecutive solved")
  func reviewMasteryAndValidation() throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    let store = StudyStore(baseDir: dir)
    let capture = makeCapture(id: "33333333-3333-4333-8333-333333333333")
    _ = try store.recordCapture(capture)

    let missingId = "99999999-9999-4999-8999-999999999999"
    #expect(throws: StudyStoreError.itemNotFound(missingId)) {
      _ = try store.recordReview(itemId: missingId, outcome: .solved)
    }

    let r1 = try store.recordReview(
      itemId: capture.id, outcome: .solved, reviewedAt: "2026-04-03T10:00:00.000Z")
    #expect(r1.item.status == .learning)
    #expect(r1.item.reviewCount == 1)
    #expect(r1.item.solvedCount == 1)

    let r2 = try store.recordReview(
      itemId: capture.id, outcome: .missed, note: "confused with fallback",
      reviewedAt: "2026-04-03T11:00:00.000Z")
    #expect(r2.item.status == .learning)
    #expect(r2.item.lastOutcome == .missed)

    let r3 = try store.recordReview(
      itemId: capture.id, outcome: .solved, reviewedAt: "2026-04-03T12:00:00.000Z")
    #expect(r3.item.status == .learning)

    let r4 = try store.recordReview(
      itemId: capture.id, outcome: .solved, reviewedAt: "2026-04-03T13:00:00.000Z")
    #expect(r4.item.status == .mastered)
    #expect(r4.item.reviewCount == 4)
    #expect(r4.item.solvedCount == 3)

    // Re-open with a fresh StudyStore to verify SQLite persistence
    let reopened = StudyStore(baseDir: dir)
    let persisted = try #require(try reopened.listItems().first)
    #expect(persisted.status == .mastered)
    #expect(persisted.reviewCount == 4)

    let log = try String(contentsOf: store.logURL, encoding: .utf8)
    #expect(log.contains("- 学習中: 0件"))
    #expect(log.contains("- 定着済み: 1件"))
    #expect(log.contains("- 復習: 4回（正解 3回 / 直近: solved）"))
  }

  @Test("Merges legacy reviews.json with reviews.sqlite")
  func legacyReviewsMerge() throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    let store = StudyStore(baseDir: dir)
    let capture = makeCapture(id: "44444444-4444-4444-8444-444444444444")
    _ = try store.recordCapture(capture)

    let legacyJSON = """
      {
        "version": 1,
        "reviews": [
          {
            "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            "itemId": "44444444-4444-4444-8444-444444444444",
            "reviewedAt": "2026-04-02T08:00:00.000Z",
            "outcome": "solved"
          }
        ]
      }
      """
    try Data(legacyJSON.utf8).write(to: store.legacyReviewsURL)

    let beforeSQLite = try #require(try store.listItems().first)
    #expect(beforeSQLite.reviewCount == 1)
    #expect(beforeSQLite.status == .learning)

    let afterSQLite = try store.recordReview(
      itemId: capture.id, outcome: .solved, reviewedAt: "2026-04-02T09:00:00.000Z")
    #expect(afterSQLite.item.reviewCount == 2)
    #expect(afterSQLite.item.solvedCount == 2)
    #expect(afterSQLite.item.status == .mastered)
  }

  @Test("Resolves MCP dataDir from flags, env, and default")
  func resolvesDataDir() {
    let fromSplit = MCPServer.resolveDataDir(
      arguments: ["--data-dir", "/tmp/yakusu-a"],
      environment: ["YAKUSU_DATA_DIR": "/tmp/yakusu-env"]
    )
    #expect(fromSplit.path == "/tmp/yakusu-a")

    let fromEquals = MCPServer.resolveDataDir(
      arguments: ["--data-dir=/tmp/yakusu-b"],
      environment: ["YAKUSU_DATA_DIR": "/tmp/yakusu-env"]
    )
    #expect(fromEquals.path == "/tmp/yakusu-b")

    let fromEnv = MCPServer.resolveDataDir(
      arguments: [],
      environment: ["YAKUSU_DATA_DIR": "/tmp/yakusu-env"]
    )
    #expect(fromEnv.path == "/tmp/yakusu-env")

    let fallback = MCPServer.resolveDataDir(arguments: [], environment: [:])
    #expect(fallback.path.hasSuffix("/Library/Application Support/Yakusu/study"))
  }

  @Test("Handles full MCP JSON-RPC 2.0 flow and error codes")
  func fullMCPFlow() throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    let store = StudyStore(baseDir: dir)
    let itemId = "55555555-5555-4555-8555-555555555555"
    _ = try store.recordCapture(
      makeCapture(
        id: itemId,
        selection: "vigilance",
        sentence: "Security requires constant vigilance.",
        meaning: "警戒、注意深さ",
        canonical: "vigilance",
        category: .vocabulary,
        explanation: "継続的な警戒心を指す名詞。"
      ))

    // Invalid JSON -> -32700
    let parseErr = try parseJSON(MCPServer.dispatch(jsonLine: "{not-json", store: store))
    let errObj = try #require(parseErr["error"] as? [String: Any])
    #expect(errObj["code"] as? Int == -32700)

    // initialize
    let initResp = try parseJSON(
      MCPServer.dispatch(
        jsonLine:
          #"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}"#,
        store: store
      ))
    let initResult = try #require(initResp["result"] as? [String: Any])
    #expect(initResult["protocolVersion"] as? String == "2025-06-18")

    // notifications/initialized -> nil
    #expect(
      MCPServer.dispatch(
        jsonLine: #"{"jsonrpc":"2.0","method":"notifications/initialized"}"#, store: store) == nil)

    // ping
    let pingResp = try parseJSON(
      MCPServer.dispatch(jsonLine: #"{"jsonrpc":"2.0","id":"p1","method":"ping"}"#, store: store))
    #expect(pingResp["id"] as? String == "p1")

    // tools/list
    let toolsResp = try parseJSON(
      MCPServer.dispatch(jsonLine: #"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#, store: store)
    )
    let toolsResult = try #require(toolsResp["result"] as? [String: Any])
    let tools = try #require(toolsResult["tools"] as? [[String: Any]])
    let toolNames = tools.compactMap { $0["name"] as? String }
    #expect(toolNames.contains("get_study_items"))
    #expect(toolNames.contains("get_weakness_summary"))
    #expect(toolNames.contains("record_review_result"))

    // tools/call: get_study_items
    let listResp = try parseJSON(
      MCPServer.dispatch(
        jsonLine:
          #"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_study_items","arguments":{"status":"learning","category":"vocabulary","limit":10}}}"#,
        store: store
      ))
    let listPayload = try decodeToolPayload(listResp)
    #expect(listPayload["learningCount"] as? Int == 1)
    #expect(listPayload["returnedCount"] as? Int == 1)

    // tools/call: record_review_result (hinted -> still learning, appears in strugglingItems)
    let reviewResp = try parseJSON(
      MCPServer.dispatch(
        jsonLine: """
          {"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"record_review_result","arguments":{"itemId":"\(itemId)","outcome":"hinted","note":"needed context"}}}
          """,
        store: store
      ))
    let reviewPayload = try decodeToolPayload(reviewResp)
    let reviewedItem = try #require(reviewPayload["item"] as? [String: Any])
    #expect(reviewedItem["reviewCount"] as? Int == 1)
    #expect(reviewedItem["lastOutcome"] as? String == "hinted")

    // tools/call: get_weakness_summary
    let summaryResp = try parseJSON(
      MCPServer.dispatch(
        jsonLine:
          #"{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"get_weakness_summary","arguments":{}}}"#,
        store: store
      ))
    let summaryPayload = try decodeToolPayload(summaryResp)
    #expect(summaryPayload["totalCount"] as? Int == 1)
    let struggling = try #require(summaryPayload["strugglingItems"] as? [[String: Any]])
    #expect(struggling.count == 1)

    // resources/read
    let resourceResp = try parseJSON(
      MCPServer.dispatch(
        jsonLine:
          #"{"jsonrpc":"2.0","id":6,"method":"resources/read","params":{"uri":"yakusu://study/log.md"}}"#,
        store: store
      ))
    let resResult = try #require(resourceResp["result"] as? [String: Any])
    let contents = try #require(resResult["contents"] as? [[String: Any]])
    let markdown = try #require(contents.first?["text"] as? String)
    #expect(markdown.contains("vigilance"))

    // prompts/get (review_weaknesses)
    let promptResp = try parseJSON(
      MCPServer.dispatch(
        jsonLine:
          #"{"jsonrpc":"2.0","id":7,"method":"prompts/get","params":{"name":"review_weaknesses","arguments":{"limit":"5"}}}"#,
        store: store
      ))
    let promptResult = try #require(promptResp["result"] as? [String: Any])
    let messages = try #require(promptResult["messages"] as? [[String: Any]])
    let msgContent = try #require(messages.first?["content"] as? [String: Any])
    let promptText = try #require(msgContent["text"] as? String)
    #expect(promptText.contains("ソクラテス式"))
    #expect(promptText.contains("vigilance"))
  }
}
