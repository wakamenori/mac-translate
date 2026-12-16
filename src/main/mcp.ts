import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import { z } from 'zod'
import {
  buildSocraticCoachPrompt,
  formatStudyMarkdown,
  normalizeCanonicalKey,
  reviewOutcomeSchema,
  studyCategoryLabels,
  studyCategorySchema,
  studyItemIdSchema,
  studyStatusSchema,
  type StudyCategory,
  type StudyItem,
} from '../shared/study'
import { StudyStore } from './study-store'

type JsonRpcId = string | number | null

export type JsonRpcResponse =
  | { jsonrpc: '2.0'; id: JsonRpcId; result: unknown }
  | { jsonrpc: '2.0'; id: JsonRpcId; error: { code: number; message: string } }

const jsonRpcIdSchema = z.union([z.string(), z.number(), z.null()])
const jsonRpcMessageSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: jsonRpcIdSchema.optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
})

const supportedProtocolVersions = ['2025-06-18', '2025-03-26', '2024-11-05'] as const
const studyLogUri = 'yakusu://study/log.md'

const toolCallParamsSchema = z.object({
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()).optional(),
})

const getStudyItemsArgsSchema = z.strictObject({
  status: z.enum(['learning', 'mastered', 'all']).default('learning'),
  category: studyCategorySchema.optional(),
  limit: z.int().min(1).max(100).default(20),
})

const getWeaknessSummaryArgsSchema = z.strictObject({})

const recordReviewArgsSchema = z.strictObject({
  itemId: studyItemIdSchema,
  outcome: reviewOutcomeSchema,
  status: studyStatusSchema.optional(),
  note: z.string().max(1000).optional(),
})

const promptGetParamsSchema = z.object({
  name: z.string(),
  arguments: z.record(z.string(), z.string()).optional(),
})

const resourceReadParamsSchema = z.object({
  uri: z.string(),
})

const tools = [
  {
    name: 'get_study_items',
    description: 'Yakusuのリーディングモードで記録された英語のつまずき項目を取得します。',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['learning', 'mastered', 'all'],
          description: '取得する定着状態（既定: learning）',
        },
        category: {
          type: 'string',
          enum: ['vocabulary', 'idiom', 'syntax'],
          description: 'カテゴリで絞り込み',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: '最大取得件数（既定: 20）',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_weakness_summary',
    description:
      '記録された英語のつまずき傾向（カテゴリ別件数、頻出・最近の表現、復習で苦戦した項目）を集計します。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'record_review_result',
    description:
      'AIとの復習クイズや解説後の結果（solved / hinted / missed）を記録し、定着状態を更新します。',
    inputSchema: {
      type: 'object',
      properties: {
        itemId: {
          type: 'string',
          description: '対象のつまずき項目ID（UUID）',
        },
        outcome: {
          type: 'string',
          enum: ['solved', 'hinted', 'missed'],
          description: '復習結果（自力で正解=solved、ヒントあり=hinted、不正解=missed）',
        },
        status: {
          type: 'string',
          enum: ['learning', 'mastered'],
          description: '明示的に定着状態を上書きする場合に指定（省略時は2回連続solvedでmastered）',
        },
        note: {
          type: 'string',
          description: '復習時のメモ（任意）',
        },
      },
      required: ['itemId', 'outcome'],
      additionalProperties: false,
    },
  },
] as const

const prompts = [
  {
    name: 'socratic-quiz',
    description: '記録されたつまずき表現を新しい例文で1問ずつ対話形式で出題します。',
    arguments: [
      {
        name: 'limit',
        description: '出題する最大項目数（既定: 10）',
        required: false,
      },
    ],
  },
  {
    name: 'narrow-reading',
    description: '学習中の表現を自然に織り交ぜた180〜250語の短い英文記事を作成します。',
    arguments: [
      {
        name: 'topic',
        description: '記事のトピック（省略時は記録された英文の分野に合わせる）',
        required: false,
      },
    ],
  },
  {
    name: 'weakness-diagnosis',
    description: '記録されたつまずきデータから読解上の弱点トップ3と対策を診断します。',
    arguments: [],
  },
] as const

function buildWeaknessSummary(items: StudyItem[]) {
  const byCategory: Record<StudyCategory, { learning: number; mastered: number }> = {
    vocabulary: { learning: 0, mastered: 0 },
    idiom: { learning: 0, mastered: 0 },
    syntax: { learning: 0, mastered: 0 },
  }
  let learningCount = 0
  let masteredCount = 0
  const grouped = new Map<
    string,
    { canonical: string; category: StudyCategory; count: number; status: StudyItem['status'] }
  >()

  for (const item of items) {
    if (item.status === 'learning') {
      learningCount++
      byCategory[item.category].learning++
    } else {
      masteredCount++
      byCategory[item.category].mastered++
    }
    const key = normalizeCanonicalKey(item.canonical)
    const existing = grouped.get(key)
    if (existing) {
      existing.count++
      if (item.status === 'learning') existing.status = 'learning'
    } else {
      grouped.set(key, {
        canonical: item.canonical,
        category: item.category,
        count: 1,
        status: item.status,
      })
    }
  }

  const topExpressions = [...grouped.values()].sort((a, b) => b.count - a.count).slice(0, 10)

  const strugglingItems = items
    .filter(
      (item) =>
        item.status === 'learning' &&
        (item.lastOutcome === 'missed' || item.lastOutcome === 'hinted'),
    )
    .slice(0, 10)
    .map((item) => ({
      id: item.id,
      canonical: item.canonical,
      category: item.category,
      meaning: item.meaning,
      lastOutcome: item.lastOutcome,
      reviewCount: item.reviewCount,
    }))

  const recentLearning = items
    .filter((item) => item.status === 'learning')
    .slice(0, 10)
    .map((item) => ({
      id: item.id,
      canonical: item.canonical,
      category: item.category,
      meaning: item.meaning,
      sentence: item.sentence,
    }))

  return {
    totalCount: items.length,
    learningCount,
    masteredCount,
    byCategory,
    topExpressions,
    strugglingItems,
    recentLearning,
  }
}

function buildNarrowReadingPrompt(items: StudyItem[], topic?: string): string {
  const learning = items.filter((item) => item.status === 'learning')
  const selected = (learning.length > 0 ? learning : items).slice(0, 8)
  if (selected.length === 0) {
    return 'つまずき記録がまだありません。Yakusuのリーディングモードで語句や文を選択して記録してから実行してください。'
  }
  const expressions = selected
    .map(
      (item, index) =>
        `${index + 1}. ${item.canonical} [${studyCategoryLabels[item.category]}] — ${item.meaning}（元文例: ${item.sentence}）`,
    )
    .join('\n')
  const topicInstruction = topic?.trim()
    ? `トピックは「${topic.trim()}」にしてください。`
    : 'トピックは元の文例に近い実務・技術・教養系の自然なテーマを選んでください。'

  return [
    '以下の「学習中の英語表現・構文」のうち5〜8個を自然に織り交ぜた、180〜250語の英語の短い読み物（Narrow Reading用の記事）を作成してください。',
    topicInstruction,
    '',
    '条件:',
    '1. 最初は英語本文だけを自然な記事として提示し、対象表現を太字にしたり日本語訳を並べたりしないでください（ネタバレ防止）。',
    '2. 本文のあとに、内容を確かめる短い読解質問を日本語で2つだけ添えて私が答えるのを待ってください。',
    '3. 私が回答したあとに、織り交ぜた表現の箇所と解説を答え合わせしてください。',
    '',
    '織り交ぜる対象表現:',
    expressions,
  ].join('\n')
}

function buildWeaknessDiagnosisPrompt(items: StudyItem[]): string {
  if (items.length === 0) {
    return 'つまずき記録がまだありません。Yakusuのリーディングモードで語句や文を選択して記録してから実行してください。'
  }
  const entries = items
    .slice(0, 30)
    .map(
      (item, index) =>
        `${index + 1}. [${item.status} / ${studyCategoryLabels[item.category]}] ${item.canonical} | 選択: ${item.selection} | 意味: ${item.meaning} | 原文: ${item.sentence} | 復習: ${item.reviewCount}回(直近:${item.lastOutcome ?? '未実施'})`,
    )
    .join('\n')

  return [
    '以下は私が英語を読んでいるときにYakusuで実際に手が止まった箇所の記録です。',
    'このデータから、私の英語リーディングにおけるボトルネック（構文の取り違え、熟語・コロケーション不足、文脈上の多義語など）のトップ3を診断し、それぞれに対する具体的な読み方の改善アドバイスを日本語でまとめてください。',
    '',
    'つまずき記録:',
    entries,
  ].join('\n')
}

function toolSuccess(payload: unknown) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  }
}

function toolError(message: string) {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  }
}

function extractId(raw: unknown): JsonRpcId {
  if (typeof raw !== 'object' || raw === null || !('id' in raw)) return null
  const id = (raw as { id: unknown }).id
  return typeof id === 'string' || typeof id === 'number' || id === null ? id : null
}

export function createMcpDispatcher(store: StudyStore) {
  return async (rawMessage: unknown): Promise<JsonRpcResponse | null> => {
    const parsed = jsonRpcMessageSchema.safeParse(rawMessage)
    if (!parsed.success) {
      return {
        jsonrpc: '2.0',
        id: extractId(rawMessage),
        error: { code: -32600, message: 'Invalid Request' },
      }
    }

    const { id, method, params } = parsed.data
    if (id === undefined) return null

    try {
      switch (method) {
        case 'initialize': {
          const requested =
            typeof params?.protocolVersion === 'string' ? params.protocolVersion : ''
          const protocolVersion = (supportedProtocolVersions as readonly string[]).includes(
            requested,
          )
            ? requested
            : '2024-11-05'
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion,
              capabilities: {
                tools: {},
                prompts: {},
                resources: {},
              },
              serverInfo: {
                name: 'yakusu',
                version: '0.1.0',
              },
            },
          }
        }
        case 'ping':
          return { jsonrpc: '2.0', id, result: {} }
        case 'tools/list':
          return { jsonrpc: '2.0', id, result: { tools } }
        case 'tools/call': {
          const call = toolCallParamsSchema.safeParse(params)
          if (!call.success) {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: 'Invalid tool call parameters' },
            }
          }
          const rawArgs = call.data.arguments ?? {}
          if (call.data.name === 'get_study_items') {
            const args = getStudyItemsArgsSchema.safeParse(rawArgs)
            if (!args.success) {
              return {
                jsonrpc: '2.0',
                id,
                result: toolError('Invalid arguments for get_study_items'),
              }
            }
            const allItems = store.listItems()
            const filtered = allItems
              .filter((item) => args.data.status === 'all' || item.status === args.data.status)
              .filter(
                (item) => args.data.category === undefined || item.category === args.data.category,
              )
              .slice(0, args.data.limit)
            return {
              jsonrpc: '2.0',
              id,
              result: toolSuccess({
                learningCount: allItems.filter((item) => item.status === 'learning').length,
                masteredCount: allItems.filter((item) => item.status === 'mastered').length,
                returnedCount: filtered.length,
                items: filtered,
              }),
            }
          }
          if (call.data.name === 'get_weakness_summary') {
            const args = getWeaknessSummaryArgsSchema.safeParse(rawArgs)
            if (!args.success) {
              return {
                jsonrpc: '2.0',
                id,
                result: toolError('Invalid arguments for get_weakness_summary'),
              }
            }
            return {
              jsonrpc: '2.0',
              id,
              result: toolSuccess(buildWeaknessSummary(store.listItems())),
            }
          }
          if (call.data.name === 'record_review_result') {
            const args = recordReviewArgsSchema.safeParse(rawArgs)
            if (!args.success) {
              return {
                jsonrpc: '2.0',
                id,
                result: toolError('Invalid arguments for record_review_result'),
              }
            }
            const updated = store.recordReview({
              itemId: args.data.itemId,
              outcome: args.data.outcome,
              ...(args.data.status !== undefined ? { status: args.data.status } : {}),
              ...(args.data.note !== undefined ? { note: args.data.note } : {}),
            })
            if (!updated) {
              return {
                jsonrpc: '2.0',
                id,
                result: toolError(`Study item not found: ${args.data.itemId}`),
              }
            }
            return {
              jsonrpc: '2.0',
              id,
              result: toolSuccess({ item: updated }),
            }
          }
          return {
            jsonrpc: '2.0',
            id,
            result: toolError(`Unknown tool: ${call.data.name}`),
          }
        }
        case 'prompts/list':
          return { jsonrpc: '2.0', id, result: { prompts } }
        case 'prompts/get': {
          const req = promptGetParamsSchema.safeParse(params)
          if (!req.success) {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: 'Invalid prompt parameters' },
            }
          }
          const items = store.listItems()
          if (req.data.name === 'socratic-quiz') {
            const rawLimit = req.data.arguments?.limit
            const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : 10
            const limit =
              Number.isInteger(parsedLimit) && parsedLimit >= 1 && parsedLimit <= 50
                ? parsedLimit
                : 10
            return {
              jsonrpc: '2.0',
              id,
              result: {
                description: prompts[0].description,
                messages: [
                  {
                    role: 'user',
                    content: { type: 'text', text: buildSocraticCoachPrompt(items, limit) },
                  },
                ],
              },
            }
          }
          if (req.data.name === 'narrow-reading') {
            return {
              jsonrpc: '2.0',
              id,
              result: {
                description: prompts[1].description,
                messages: [
                  {
                    role: 'user',
                    content: {
                      type: 'text',
                      text: buildNarrowReadingPrompt(items, req.data.arguments?.topic),
                    },
                  },
                ],
              },
            }
          }
          if (req.data.name === 'weakness-diagnosis') {
            return {
              jsonrpc: '2.0',
              id,
              result: {
                description: prompts[2].description,
                messages: [
                  {
                    role: 'user',
                    content: { type: 'text', text: buildWeaknessDiagnosisPrompt(items) },
                  },
                ],
              },
            }
          }
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: `Unknown prompt: ${req.data.name}` },
          }
        }
        case 'resources/list':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              resources: [
                {
                  uri: studyLogUri,
                  name: 'Yakusu 英語つまずきログ',
                  description:
                    'リーディングモードで記録された語彙・熟語・構文の学習ログ（Markdown）',
                  mimeType: 'text/markdown',
                },
              ],
            },
          }
        case 'resources/read': {
          const req = resourceReadParamsSchema.safeParse(params)
          if (!req.success || req.data.uri !== studyLogUri) {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: 'Unknown resource URI' },
            }
          }
          return {
            jsonrpc: '2.0',
            id,
            result: {
              contents: [
                {
                  uri: studyLogUri,
                  mimeType: 'text/markdown',
                  text: formatStudyMarkdown(store.listItems()),
                },
              ],
            },
          }
        }
        default:
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${method}` },
          }
      }
    } catch {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: 'Internal error' },
      }
    }
  }
}

export function resolveDataDir(args: string[], env: NodeJS.ProcessEnv = process.env): string {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--data-dir') {
      const value = args[i + 1]
      if (value && !value.startsWith('--')) return resolve(value)
    } else if (arg?.startsWith('--data-dir=')) {
      const value = arg.slice('--data-dir='.length)
      if (value) return resolve(value)
    }
  }
  if (env.YAKUSU_DATA_DIR?.trim()) return resolve(env.YAKUSU_DATA_DIR.trim())
  return join(homedir(), 'Library', 'Application Support', 'Yakusu', 'study')
}

export function startStdioServer(
  dataDir: string,
  input: Readable = process.stdin,
  output: Writable = process.stdout,
) {
  const store = new StudyStore(dataDir)
  const dispatch = createMcpDispatcher(store)
  const reader = createInterface({ input, crlfDelay: Infinity })
  let queue = Promise.resolve()

  reader.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    queue = queue.then(async () => {
      let message: unknown
      try {
        message = JSON.parse(trimmed)
      } catch {
        const parseError: JsonRpcResponse = {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        }
        output.write(JSON.stringify(parseError) + '\n')
        return
      }
      const response = await dispatch(message)
      if (response !== null) {
        output.write(JSON.stringify(response) + '\n')
      }
    })
  })

  return () => reader.close()
}

const entry = process.argv[1]
if (entry && /(?:^|[\\/])mcp\.[cm]?[jt]s$/.test(entry)) {
  startStdioServer(resolveDataDir(process.argv.slice(2)))
}
