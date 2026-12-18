import Foundation

enum MCPPayloads {
  struct CategoryCount: Encodable {
    var learning: Int
    var mastered: Int
  }

  struct TopExpression: Encodable {
    let canonical: String
    let category: StudyCategory
    var count: Int
    var status: StudyStatus
  }

  struct StrugglingItem: Encodable {
    let id: String
    let canonical: String
    let category: StudyCategory
    let meaning: String
    let lastOutcome: ReviewOutcome?
    let reviewCount: Int
  }

  struct RecentLearningItem: Encodable {
    let id: String
    let canonical: String
    let category: StudyCategory
    let meaning: String
    let sentence: String
  }

  struct WeaknessSummary: Encodable {
    let totalCount: Int
    let learningCount: Int
    let masteredCount: Int
    let byCategory: [String: CategoryCount]
    let topExpressions: [TopExpression]
    let strugglingItems: [StrugglingItem]
    let recentLearning: [RecentLearningItem]
  }

  static func buildWeaknessSummary(items: [StudyItem]) -> WeaknessSummary {
    var byCategory: [String: CategoryCount] = [
      "vocabulary": CategoryCount(learning: 0, mastered: 0),
      "idiom": CategoryCount(learning: 0, mastered: 0),
      "syntax": CategoryCount(learning: 0, mastered: 0),
    ]
    var learningCount = 0
    var masteredCount = 0
    var grouped: [String: TopExpression] = [:]

    for item in items {
      var counts = byCategory[item.category.rawValue] ?? CategoryCount(learning: 0, mastered: 0)
      if item.status == .learning {
        learningCount += 1
        counts.learning += 1
      } else {
        masteredCount += 1
        counts.mastered += 1
      }
      byCategory[item.category.rawValue] = counts

      let key = ExplanationParser.normalizeCanonicalKey(item.canonical)
      if var existing = grouped[key] {
        existing.count += 1
        if item.status == .learning { existing.status = .learning }
        grouped[key] = existing
      } else {
        grouped[key] = TopExpression(
          canonical: item.canonical, category: item.category, count: 1, status: item.status)
      }
    }

    let top = Array(grouped.values.sorted { $0.count > $1.count }.prefix(10))
    let struggling =
      items
      .filter { $0.status == .learning && ($0.lastOutcome == .missed || $0.lastOutcome == .hinted) }
      .prefix(10)
      .map {
        StrugglingItem(
          id: $0.id, canonical: $0.canonical, category: $0.category, meaning: $0.meaning,
          lastOutcome: $0.lastOutcome, reviewCount: $0.reviewCount)
      }
    let recent =
      items
      .filter { $0.status == .learning }
      .prefix(10)
      .map {
        RecentLearningItem(
          id: $0.id, canonical: $0.canonical, category: $0.category, meaning: $0.meaning,
          sentence: $0.sentence)
      }

    return WeaknessSummary(
      totalCount: items.count, learningCount: learningCount, masteredCount: masteredCount,
      byCategory: byCategory, topExpressions: top, strugglingItems: struggling,
      recentLearning: recent)
  }

  static func buildNarrowReadingPrompt(items: [StudyItem], topic: String?) -> String {
    let learning = items.filter { $0.status == .learning }
    let selected = Array((learning.isEmpty ? items : learning).prefix(8))
    guard !selected.isEmpty else {
      return "つまずき記録がまだありません。Yakusuのリーディングモードで語句や文を選択して記録してから実行してください。"
    }
    let expressions = selected.enumerated().map { idx, item in
      "\(idx + 1). \(item.canonical) [\(item.category.label)] — \(item.meaning)（元文例: \(item.sentence)）"
    }.joined(separator: "\n")
    let trimmedTopic = topic?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let topicInstruction =
      trimmedTopic.isEmpty
      ? "トピックは元の文例に近い実務・技術・教養系の自然なテーマを選んでください。"
      : "トピックは「\(trimmedTopic)」にしてください。"

    return [
      "以下の「学習中の英語表現・構文」のうち5〜8個を自然に織り交ぜた、180〜250語の英語の短い読み物（Narrow Reading用の記事）を作成してください。",
      topicInstruction, "", "条件:",
      "1. 最初は英語本文だけを自然な記事として提示し、対象表現を太字にしたり日本語訳を並べたりしないでください（ネタバレ防止）。",
      "2. 本文のあとに、内容を確かめる短い読解質問を日本語で2つだけ添えて私が答えるのを待ってください。",
      "3. 私が回答したあとに、織り交ぜた表現の箇所と解説を答え合わせしてください。",
      "", "織り交ぜる対象表現:", expressions,
    ].joined(separator: "\n")
  }

  static func buildWeaknessDiagnosisPrompt(items: [StudyItem]) -> String {
    guard !items.isEmpty else {
      return "つまずき記録がまだありません。Yakusuのリーディングモードで語句や文を選択して記録してから実行してください。"
    }
    let entries = items.prefix(30).enumerated().map { idx, item in
      let outcome = item.lastOutcome?.rawValue ?? "未実施"
      return "\(idx + 1). [\(item.status.rawValue) / \(item.category.label)] \(item.canonical)"
        + " | 選択: \(item.selection) | 意味: \(item.meaning)"
        + " | 原文: \(item.sentence) | 復習: \(item.reviewCount)回(直近:\(outcome))"
    }.joined(separator: "\n")

    return [
      "以下は私が英語を読んでいるときにYakusuで実際に手が止まった箇所の記録です。",
      "このデータから、私の英語リーディングにおけるボトルネック（構文の取り違え、熟語・コロケーション不足、文脈上の多義語など）のトップ3を診断し、それぞれに対する具体的な読み方の改善アドバイスを日本語でまとめてください。",
      "", "つまずき記録:", entries,
    ].joined(separator: "\n")
  }

  static func toolDefinitions() -> [[String: Any]] {
    [
      [
        "name": "get_study_items",
        "description": "Yakusuのリーディングモードで記録された英語のつまずき項目を取得します。",
        "inputSchema": [
          "type": "object",
          "properties": [
            "status": ["type": "string", "enum": ["learning", "mastered", "all"]],
            "category": ["type": "string", "enum": ["vocabulary", "idiom", "syntax"]],
            "limit": ["type": "integer", "minimum": 1, "maximum": 100],
          ],
          "additionalProperties": false,
        ],
      ],
      [
        "name": "get_weakness_summary",
        "description": "記録された英語のつまずき傾向（カテゴリ別件数、頻出・最近の表現、復習で苦戦した項目）を集計します。",
        "inputSchema": ["type": "object", "properties": [:], "additionalProperties": false],
      ],
      [
        "name": "record_review_result",
        "description": "AIとの復習クイズや解説後の結果（solved / hinted / missed）を記録し、定着状態を更新します。",
        "inputSchema": [
          "type": "object",
          "properties": [
            "itemId": ["type": "string"],
            "outcome": ["type": "string", "enum": ["solved", "hinted", "missed"]],
            "status": ["type": "string", "enum": ["learning", "mastered"]],
            "note": ["type": "string"],
          ],
          "required": ["itemId", "outcome"],
          "additionalProperties": false,
        ],
      ],
    ]
  }

  static func resourceDefinitions(uri: String) -> [[String: Any]] {
    [
      [
        "uri": uri,
        "name": "Yakusu 英語つまずきログ",
        "description": "リーディングモードで記録された語彙・熟語・構文の学習ログ（Markdown）",
        "mimeType": "text/markdown",
      ]
    ]
  }

  static func promptDefinitions() -> [[String: Any]] {
    [
      [
        "name": "socratic-quiz",
        "description": "記録されたつまずき表現を新しい例文で1問ずつ対話形式で出題します。",
        "arguments": [["name": "limit", "description": "出題する最大項目数（既定: 10）", "required": false]],
      ],
      [
        "name": "review_weaknesses",
        "description": "記録されたつまずき表現をソクラテス式の対話形式で復習します。",
        "arguments": [["name": "limit", "description": "出題する最大項目数（既定: 10）", "required": false]],
      ],
      [
        "name": "narrow-reading",
        "description": "学習中の表現を自然に織り交ぜた180〜250語の短い英文記事を作成します。",
        "arguments": [["name": "topic", "description": "記事のトピック", "required": false]],
      ],
      [
        "name": "weakness-diagnosis",
        "description": "記録されたつまずきデータから読解上の弱点トップ3と対策を診断します。",
        "arguments": [],
      ],
    ]
  }
}
