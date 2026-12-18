import Foundation
import Testing

@testable import YakusuCore

@Suite("YakusuCore Domain Logic")
struct SegmentAndParserTests {
  @Test("Repairs hard-wrapped English and preserves paragraphs")
  func repairsHardWrappedEnglish() {
    let text = """
      Keeping an Electron app secure requires
      constant vigilance over time.

      Second paragraph starts here.
      """
    let doc = DocumentSegmenter.segmentDocument(text)
    #expect(doc.lines.count == 2)
    #expect(doc.lines[0].before == .start)
    #expect(doc.lines[0].sentences.count == 1)
    #expect(
      doc.lines[0].sentences[0].text
        == "Keeping an Electron app secure requires constant vigilance over time."
    )
    #expect(doc.lines[1].before == .blank)
    #expect(doc.lines[1].sentences[0].id == "s2")
  }

  @Test("Joins CJK boundaries without spaces and Latin with spaces")
  func cjkGlueRules() {
    #expect(DocumentSegmenter.glue("日本語", "文章") == "")
    #expect(DocumentSegmenter.glue("Hello", "world") == " ")
    #expect(DocumentSegmenter.glue("Swift", "翻訳") == " ")
  }

  @Test("Parses tagged streaming output and strips incomplete tag")
  func parsesStreamingOutput() {
    let doc = DocumentSegmenter.segmentDocument("First sentence. Second sentence.")
    let partial = OutputParser.parse(raw: "[s1] 最初の文。\n[s", complete: false, document: doc)
    #expect(partial.sentences["s1"] == "最初の文。")
    #expect(partial.translation == "最初の文。")
    #expect(!partial.untagged)

    let complete = OutputParser.parse(
      raw: "[s1] 最初の文。\n[s2] 二番目の文。",
      complete: true,
      document: doc
    )
    #expect(complete.sentences["s2"] == "二番目の文。")
    #expect(complete.translation == "最初の文。二番目の文。")
  }

  @Test("Handles refusal prefix while streaming and when complete")
  func handlesRefusal() {
    let doc = DocumentSegmenter.segmentDocument("Hello.")
    #expect(OutputParser.parse(raw: "<<ref", complete: false, document: doc) == .empty)
    #expect(OutputParser.parse(raw: "<<refused>>", complete: true, document: doc) == .empty)
  }

  @Test("Parses multiline SSE chunks incrementally")
  func parsesSSEIncrementally() {
    var state = SSEState()
    let r1 = SSEParser.parse(state: state, chunk: "event: delta\ndata: {\"a\":1}\n")
    state = r1.state
    #expect(r1.messages.isEmpty)

    let r2 = SSEParser.parse(state: state, chunk: "data: {\"b\":2}\n\ndata: [DONE]\n\n")
    #expect(r2.messages == ["{\"a\":1}\n{\"b\":2}", "[DONE]"])
  }

  @Test("Detects translation direction and word vs prose prompt")
  func detectsDirectionAndPrompt() {
    #expect(Prompts.directionFromText("Hello world") == .enToJa)
    #expect(Prompts.directionFromText("翻訳テスト") == .jaToEn)
    #expect(Prompts.isWord("vigilance"))
    #expect(!Prompts.isWord("This is a full sentence."))
  }

  @Test("Round-trips AppSettings JSON matching settings.snapshot.json format")
  func settingsJSONCompatibility() throws {
    let json = """
      {
        "translation": { "kind": "chatgpt", "accountId": "acc-1", "model": "gpt-6-luna" },
        "shortcuts": { "quick": "Command+U", "read": "Command+Shift+U", "open": "Command+Control+J" },
        "sendKey": "mod-enter",
        "launchAtLogin": true,
        "appearance": "dark"
      }
      """
    let decoded = try JSONDecoder().decode(AppSettings.self, from: Data(json.utf8))
    #expect(decoded.translation == .chatgpt(accountId: "acc-1", model: "gpt-6-luna"))
    #expect(decoded.appearance == .dark)
    #expect(decoded.launchAtLogin == true)
  }
}
