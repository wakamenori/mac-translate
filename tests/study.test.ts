import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createMcpDispatcher, resolveDataDir, startStdioServer } from '../src/main/mcp'
import { StudyStore } from '../src/main/study-store'
import { channels } from '../src/shared/ipc'
import { requestSchemas } from '../src/shared/ipc-requests'
import {
  buildSocraticCoachPrompt,
  findRevisitMatches,
  parseExplanation,
  type RevisitHint,
} from '../src/shared/study'

let studyDir: string

beforeEach(() => {
  studyDir = mkdtempSync(join(tmpdir(), 'yakusu-study-test-'))
})

afterEach(() => {
  rmSync(studyDir, { recursive: true, force: true })
})

const textContentSchema = z.object({
  content: z.array(z.object({ type: z.literal('text'), text: z.string() })).min(1),
  isError: z.boolean().optional(),
})

describe('parseExplanation', () => {
  it('parses rich phrase tags, multiline continuations, legacy fallbacks, and refusals', () => {
    expect(parseExplanation('   ', 'albeit')).toBeNull()
    expect(parseExplanation('<<refused>>', 'albeit')).toBeNull()

    expect(
      parseExplanation(
        [
          '[meaning] 〜を犠牲にして',
          '[canonical] at the expense of A',
          '[category] idiom',
          '[pos] イディオム・前置詞句',
          '[nuance] 何かを得る代償としてAを損なうコアイメージです。',
          '単なるコストではなくトレードオフのニュアンスを含みます。',
          '[pattern] V + at the expense of + 名詞',
          '[example_en] Speed came at the expense of clarity.',
          '[example_ja] 明快さを犠牲にして速度が優先された。',
        ].join('\n'),
        'at the expense of',
        'phrase',
      ),
    ).toEqual({
      meaning: '〜を犠牲にして',
      canonical: 'at the expense of A',
      category: 'idiom',
      explanation: [
        '何かを得る代償としてAを損なうコアイメージです。\n単なるコストではなくトレードオフのニュアンスを含みます。',
        '型: V + at the expense of + 名詞',
        '例: Speed came at the expense of clarity. (明快さを犠牲にして速度が優先された。)',
      ].join('\n'),
      detail: {
        scope: 'phrase',
        pos: 'イディオム・前置詞句',
        nuance:
          '何かを得る代償としてAを損なうコアイメージです。\n単なるコストではなくトレードオフのニュアンスを含みます。',
        pattern: 'V + at the expense of + 名詞',
        exampleEn: 'Speed came at the expense of clarity.',
        exampleJa: '明快さを犠牲にして速度が優先された。',
      },
    })

    expect(parseExplanation('[meaning] とはいえ\n[category] syntax', '  albeit ')).toEqual({
      meaning: 'とはいえ',
      canonical: 'albeit',
      category: 'syntax',
      explanation: 'とはいえ',
      detail: {
        scope: 'phrase',
        pos: '語句・表現',
        nuance: 'とはいえ',
        pattern: '',
        exampleEn: '',
        exampleJa: '',
      },
    })

    expect(parseExplanation('一時的な緩和策\n文脈では急場しのぎを指します。', 'stopgap')).toEqual({
      meaning: '一時的な緩和策',
      canonical: 'stopgap',
      category: 'vocabulary',
      explanation: '一時的な緩和策\n文脈では急場しのぎを指します。',
      detail: {
        scope: 'phrase',
        pos: '語句・表現',
        nuance: '文脈では急場しのぎを指します。',
        pattern: '',
        exampleEn: '',
        exampleJa: '',
      },
    })
  })

  it('parses sentence-scope vocab items and optional syntax notes', () => {
    expect(
      parseExplanation(
        [
          '[meaning] 時間をかけて実用的な意味での信頼を築いた。',
          '[canonical] over time',
          '[category] idiom',
          '[item] over time | イディオム | 時間をかけて | 徐々に変化・蓄積するニュアンスです。',
          '[item] in a practical sense | 副詞句 | 実用的な意味で | 理論上ではなく実際の運用面を指します。',
          '[item] build trust | 信頼を築く',
          '[item] incomplete',
          '[syntax] none',
        ].join('\n'),
        'They built trust over time in a practical sense.',
        'sentence',
      ),
    ).toEqual({
      meaning: '時間をかけて実用的な意味での信頼を築いた。',
      canonical: 'over time',
      category: 'idiom',
      explanation:
        'over time (時間をかけて): 徐々に変化・蓄積するニュアンスです。 / in a practical sense (実用的な意味で): 理論上ではなく実際の運用面を指します。 / build trust (信頼を築く)',
      detail: {
        scope: 'sentence',
        vocab: [
          {
            term: 'over time',
            pos: 'イディオム',
            meaning: '時間をかけて',
            note: '徐々に変化・蓄積するニュアンスです。',
          },
          {
            term: 'in a practical sense',
            pos: '副詞句',
            meaning: '実用的な意味で',
            note: '理論上ではなく実際の運用面を指します。',
          },
          {
            term: 'build trust',
            pos: '表現',
            meaning: '信頼を築く',
            note: '',
          },
        ],
        syntaxNote: '',
      },
    })

    expect(
      parseExplanation(
        [
          '[meaning] それがシステムを不安定にさせた。',
          '[category] syntax',
          '[item] have O + 原形 | Oに〜させる | 意図せず結果を引き起こす使役です。',
          '[syntax] have + 目的語 + 原形不定詞の使役構造です。',
          '意図せず結果を引き起こす文脈でも使われます。',
        ].join('\n'),
        'That had the system fail.',
        'sentence',
      ),
    ).toEqual({
      meaning: 'それがシステムを不安定にさせた。',
      canonical: 'have O + 原形',
      category: 'syntax',
      explanation:
        'have O + 原形 (Oに〜させる): 意図せず結果を引き起こす使役です。\n構文メモ: have + 目的語 + 原形不定詞の使役構造です。\n意図せず結果を引き起こす文脈でも使われます。',
      detail: {
        scope: 'sentence',
        vocab: [
          {
            term: 'have O + 原形',
            pos: '表現',
            meaning: 'Oに〜させる',
            note: '意図せず結果を引き起こす使役です。',
          },
        ],
        syntaxNote:
          'have + 目的語 + 原形不定詞の使役構造です。\n意図せず結果を引き起こす文脈でも使われます。',
      },
    })
  })

  it('uses the existing translation and keeps distinct expressions in the original inflection', () => {
    const parsed = parseExplanation(
      [
        '[canonical] cut corners',
        '[category] idiom',
        '[item] cutting corners | イディオム | 手を抜く | 必要な手順を省くこと。',
        '[item] Cutting  corners | 重複 | 重複した意味 | 重複した解説',
        '[syntax] 特になし。',
      ].join('\n'),
      'They are cutting corners.',
      'sentence',
      '彼らは手を抜いている。',
    )
    expect(parsed).toMatchObject({
      meaning: '彼らは手を抜いている。',
      canonical: 'cut corners',
      detail: {
        scope: 'sentence',
        syntaxNote: '',
        vocab: [{ term: 'cutting corners', meaning: '手を抜く' }],
      },
    })
    expect(parseExplanation('<<refused>>', 'Test.', 'sentence', 'テスト。')).toBeNull()
  })
})

describe('findRevisitMatches', () => {
  it('strips placeholders, enforces word boundaries and >=3 letters, and prefers longer non-overlapping matches', () => {
    const hints: RevisitHint[] = [
      {
        itemId: '00000000-0000-4000-8000-000000000001',
        canonical: 'in',
        selection: 'in',
        meaning: '中に',
        sentence: 'in a box',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      {
        itemId: '00000000-0000-4000-8000-000000000002',
        canonical: 'expense',
        selection: 'expense',
        meaning: '費用',
        sentence: 'travel expense',
        createdAt: '2026-01-02T00:00:00.000Z',
      },
      {
        itemId: '00000000-0000-4000-8000-000000000003',
        canonical: 'at the expense of ~',
        selection: 'at the expense of',
        meaning: '〜を犠牲にして',
        sentence: 'at the expense of quality',
        createdAt: '2026-01-03T00:00:00.000Z',
      },
      {
        itemId: '00000000-0000-4000-8000-000000000004',
        canonical: '...caveat...',
        selection: 'caveat',
        meaning: '注意点',
        sentence: 'one caveat',
        createdAt: '2026-01-04T00:00:00.000Z',
      },
    ]

    const text = 'Speed came AT THE EXPENSE OF safety, with one Caveat (not caveats) inside.'
    const matches = findRevisitMatches(text, hints)
    expect(matches.map((m) => [text.slice(m.start, m.end), m.hint.canonical])).toEqual([
      ['AT THE EXPENSE OF', 'at the expense of ~'],
      ['Caveat', '...caveat...'],
    ])
  })
})

it('can inspect a full-length sentence or a word surrounded by long sentences', () => {
  const store = new StudyStore(studyDir)
  const sentence = '𐐀'.repeat(9_999) + '.'
  const request = requestSchemas[channels.explain].parse({
    generation: 1,
    sentenceId: 's1',
    selection: sentence,
  })
  expect(
    requestSchemas[channels.explain].safeParse({ ...request, selection: sentence + 'x' }).success,
  ).toBe(false)
  const translation = '長い文の日本語訳'.repeat(650)
  const explanation = {
    meaning: '制約',
    canonical: 'caveat',
    category: 'vocabulary',
    explanation: '注意すべき条件を指す。',
  } as const
  const full = store.addCapture({
    ...explanation,
    selection: sentence,
    sentence,
    sentenceTranslation: translation,
    contextBefore: '',
    contextAfter: '',
  })
  expect(full.selection).toBe(sentence)
  expect(full.sentenceTranslation).toBe(translation)

  const context = 'Another caveat '.repeat(300) + 'applies.'
  const word = store.addCapture({
    ...explanation,
    selection: 'caveat',
    sentence: 'A caveat applies.',
    sentenceTranslation: '',
    contextBefore: context,
    contextAfter: context,
  })
  expect(store.listItems()).toContainEqual({
    ...word,
    contextBefore: context,
    contextAfter: context,
  })
})

describe('StudyStore writer separation', () => {
  it('keeps captures and reviews independent across app and MCP instances with 0o600 permissions', () => {
    const appStore = new StudyStore(studyDir)
    const mcpStore = new StudyStore(studyDir)

    const first = appStore.addCapture({
      createdAt: '2026-04-01T10:00:00.000Z',
      selection: 'at the expense of',
      sentence: 'Speed came at the expense of clarity.',
      sentenceTranslation: '明快さを犠牲にして速度が優先された。',
      contextBefore: '',
      contextAfter: '',
      meaning: '〜を犠牲にして',
      canonical: 'at the expense of ~',
      category: 'idiom',
      explanation: '代償を表す熟語です。',
    })

    expect(statSync(appStore.capturesPath).mode & 0o777).toBe(0o600)
    expect(statSync(appStore.logPath).mode & 0o777).toBe(0o600)

    const review1 = mcpStore.recordReview({
      itemId: first.id,
      outcome: 'solved',
      reviewedAt: '2026-04-01T11:00:00.000Z',
    })
    expect(review1?.status).toBe('learning')
    expect(statSync(mcpStore.reviewsPath).mode & 0o777).toBe(0o600)

    const second = appStore.addCapture({
      createdAt: '2026-04-01T11:30:00.000Z',
      selection: 'albeit',
      sentence: 'He accepted the offer, albeit reluctantly.',
      sentenceTranslation: 'しぶしぶではあったが、彼はその提案を受け入れた。',
      contextBefore: '',
      contextAfter: '',
      meaning: '〜ではあるものの',
      canonical: 'albeit',
      category: 'vocabulary',
      explanation: '譲歩を導く接続詞です。',
    })

    const review2 = mcpStore.recordReview({
      itemId: first.id,
      outcome: 'solved',
      reviewedAt: '2026-04-01T12:00:00.000Z',
    })
    expect(review2).toMatchObject({
      id: first.id,
      status: 'mastered',
      reviewCount: 2,
      solvedCount: 2,
    })

    expect(appStore.summary()).toMatchObject({
      learningCount: 1,
      masteredCount: 1,
      revisitHints: [expect.objectContaining({ itemId: second.id, canonical: 'albeit' })],
    })

    const reopened = mcpStore.recordReview({
      itemId: first.id,
      outcome: 'solved',
      status: 'learning',
      reviewedAt: '2026-04-01T13:00:00.000Z',
    })
    expect(reopened?.status).toBe('learning')
    expect(appStore.summary().learningCount).toBe(2)

    expect(appStore.deleteCapture(second.id)).toBe(true)
    expect(appStore.deleteCapture(second.id)).toBe(false)
    expect(mcpStore.listItems().map((item) => item.id)).toEqual([first.id])

    const markdown = readFileSync(appStore.logPath, 'utf8')
    expect(markdown).toContain('# Yakusu 英語つまずきログ')
    expect(markdown).toContain('at the expense of ~')
    expect(markdown).not.toContain('albeit')

    const prompt = buildSocraticCoachPrompt(appStore.listItems())
    expect(prompt).toContain('at the expense of ~')
    expect(prompt).toContain('1問ずつ')
  })

  it('combines new reviews with existing reviews.json without rewriting the old file', () => {
    const store = new StudyStore(studyDir)
    const item = store.addCapture({
      selection: 'cut corners',
      sentence: 'Do not cut corners.',
      sentenceTranslation: '手を抜かないで。',
      contextBefore: '',
      contextAfter: '',
      canonical: 'cut corners',
      category: 'idiom',
      meaning: '手を抜く',
      explanation: '必要な手順を省く。',
    })
    const legacy = join(studyDir, 'reviews.json')
    const content = JSON.stringify({
      version: 1,
      reviews: [
        {
          id: '00000000-0000-4000-8000-000000000001',
          itemId: item.id,
          reviewedAt: '2026-01-01T00:00:00.000Z',
          outcome: 'solved',
        },
      ],
    })
    writeFileSync(legacy, content)
    store.recordReview({
      itemId: item.id,
      outcome: 'solved',
      reviewedAt: '2026-01-02T00:00:00.000Z',
    })
    expect(new StudyStore(studyDir).listItems()).toMatchObject([
      { id: item.id, reviewCount: 2, status: 'mastered' },
    ])
    expect(readFileSync(legacy, 'utf8')).toBe(content)
  })
})

describe('MCP dispatcher and stdio server', () => {
  it('handles initialize, tools, prompts, resources, and newline-delimited JSON-RPC over stdio', async () => {
    const store = new StudyStore(studyDir)
    const captured = store.addCapture({
      createdAt: '2026-04-02T09:00:00.000Z',
      selection: 'not so much A as B',
      sentence: 'It is not so much a bug as a design choice.',
      sentenceTranslation: 'それはバグというより設計上の選択だ。',
      contextBefore: '',
      contextAfter: '',
      meaning: 'AというよりむしろB',
      canonical: 'not so much ~ as ...',
      category: 'syntax',
      explanation: '比較構文で後半に重点を置きます。',
    })

    const dispatch = createMcpDispatcher(store)

    const initResponse = await dispatch({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    })
    expect(initResponse).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {}, prompts: {}, resources: {} },
        serverInfo: { name: 'yakusu', version: '0.1.0' },
      },
    })

    expect(
      await dispatch({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      }),
    ).toBeNull()

    const listTools = await dispatch({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    expect(listTools).toMatchObject({
      jsonrpc: '2.0',
      id: 2,
      result: {
        tools: [
          expect.objectContaining({ name: 'get_study_items' }),
          expect.objectContaining({ name: 'get_weakness_summary' }),
          expect.objectContaining({ name: 'record_review_result' }),
        ],
      },
    })

    const itemsCall = await dispatch({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'get_study_items', arguments: { status: 'learning', limit: 5 } },
    })
    if (!itemsCall || !('result' in itemsCall)) throw new Error('Expected result')
    const itemsPayload = z
      .object({
        learningCount: z.number(),
        items: z.array(z.object({ id: z.string(), canonical: z.string() })),
      })
      .parse(JSON.parse(textContentSchema.parse(itemsCall.result).content[0]?.text ?? '{}'))
    expect(itemsPayload.learningCount).toBe(1)
    expect(itemsPayload.items[0]?.id).toBe(captured.id)

    const recordCall = await dispatch({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'record_review_result',
        arguments: { itemId: captured.id, outcome: 'hinted', note: '後半のasに注意' },
      },
    })
    if (!recordCall || !('result' in recordCall)) throw new Error('Expected result')
    expect(textContentSchema.parse(recordCall.result).isError).toBeUndefined()

    const summaryCall = await dispatch({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'get_weakness_summary' },
    })
    if (!summaryCall || !('result' in summaryCall)) throw new Error('Expected result')
    const summaryPayload = z
      .object({
        learningCount: z.number(),
        byCategory: z.object({ syntax: z.object({ learning: z.number() }) }),
        strugglingItems: z.array(z.object({ id: z.string() })),
      })
      .parse(JSON.parse(textContentSchema.parse(summaryCall.result).content[0]?.text ?? '{}'))
    expect(summaryPayload.byCategory.syntax.learning).toBe(1)
    expect(summaryPayload.strugglingItems).toEqual([{ id: captured.id }])

    const missingRecord = await dispatch({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'record_review_result',
        arguments: { itemId: '00000000-0000-4000-8000-999999999999', outcome: 'solved' },
      },
    })
    if (!missingRecord || !('result' in missingRecord)) throw new Error('Expected result')
    expect(textContentSchema.parse(missingRecord.result).isError).toBe(true)

    const promptsList = await dispatch({ jsonrpc: '2.0', id: 7, method: 'prompts/list' })
    expect(promptsList).toMatchObject({
      result: {
        prompts: [
          expect.objectContaining({ name: 'socratic-quiz' }),
          expect.objectContaining({ name: 'narrow-reading' }),
          expect.objectContaining({ name: 'weakness-diagnosis' }),
        ],
      },
    })

    const promptResultSchema = z.object({
      messages: z.array(
        z.object({
          role: z.literal('user'),
          content: z.object({ type: z.literal('text'), text: z.string() }),
        }),
      ),
    })

    for (const name of ['socratic-quiz', 'narrow-reading', 'weakness-diagnosis']) {
      const promptRes = await dispatch({
        jsonrpc: '2.0',
        id: `prompt-${name}`,
        method: 'prompts/get',
        params: { name },
      })
      if (!promptRes || !('result' in promptRes)) throw new Error('Expected prompt result')
      const parsedPrompt = promptResultSchema.parse(promptRes.result)
      expect(parsedPrompt.messages[0]?.content.text).toContain('not so much ~ as ...')
    }

    const resourceRead = await dispatch({
      jsonrpc: '2.0',
      id: 8,
      method: 'resources/read',
      params: { uri: 'yakusu://study/log.md' },
    })
    if (!resourceRead || !('result' in resourceRead)) throw new Error('Expected resource result')
    const parsedResource = z
      .object({
        contents: z.array(z.object({ uri: z.string(), mimeType: z.string(), text: z.string() })),
      })
      .parse(resourceRead.result)
    expect(parsedResource.contents[0]).toMatchObject({
      uri: 'yakusu://study/log.md',
      mimeType: 'text/markdown',
    })
    expect(parsedResource.contents[0]?.text).toContain('not so much ~ as ...')

    expect(resolveDataDir(['--data-dir', studyDir], {})).toBe(studyDir)
    expect(resolveDataDir([], { YAKUSU_DATA_DIR: studyDir })).toBe(studyDir)

    const input = new PassThrough()
    const output = new PassThrough()
    const lines: string[] = []
    output.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (line.trim()) lines.push(line)
      }
    })
    const stop = startStdioServer(studyDir, input, output)
    try {
      input.write('not-json\n')
      input.write(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' }) + '\n')
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(lines).toHaveLength(2)
      expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({ error: { code: -32700 } })
      expect(JSON.parse(lines[1] ?? '{}')).toEqual({ jsonrpc: '2.0', id: 99, result: {} })
    } finally {
      stop()
    }
  })
})
