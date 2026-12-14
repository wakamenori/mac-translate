import { z } from 'zod'
import { refusal } from './parser'
import { documentCharacterLimit, limitDocument } from './segment'

export const studyCategorySchema = z.enum(['vocabulary', 'idiom', 'syntax'])
export type StudyCategory = z.infer<typeof studyCategorySchema>

export const studyStatusSchema = z.enum(['learning', 'mastered'])
export type StudyStatus = z.infer<typeof studyStatusSchema>

export const reviewOutcomeSchema = z.enum(['solved', 'hinted', 'missed'])
export type ReviewOutcome = z.infer<typeof reviewOutcomeSchema>

export const studyItemIdSchema = z.uuid()
const documentText = z.string().max(2 * documentCharacterLimit)
export const studySelectionSchema = documentText
  .trim()
  .min(1)
  .refine((s) => limitDocument(s) === s)

export const studyCaptureSchema = z.strictObject({
  id: studyItemIdSchema,
  createdAt: z.string().min(1),
  selection: studySelectionSchema,
  sentence: documentText.min(1),
  sentenceTranslation: documentText,
  contextBefore: documentText,
  contextAfter: documentText,
  meaning: documentText.min(1),
  canonical: z.string().min(1).max(400),
  category: studyCategorySchema,
  explanation: z.string().min(1).max(4000),
  deletedAt: z.string().min(1).optional(),
})
export type StudyCapture = z.infer<typeof studyCaptureSchema>

export const studyReviewEventSchema = z.strictObject({
  id: z.uuid(),
  itemId: studyItemIdSchema,
  reviewedAt: z.string().min(1),
  outcome: reviewOutcomeSchema,
  status: studyStatusSchema.optional(),
  note: z.string().max(1000).optional(),
})
export type StudyReviewEvent = z.infer<typeof studyReviewEventSchema>

export type StudyItem = {
  id: string
  createdAt: string
  selection: string
  sentence: string
  sentenceTranslation: string
  contextBefore: string
  contextAfter: string
  meaning: string
  canonical: string
  category: StudyCategory
  explanation: string
  status: StudyStatus
  reviewCount: number
  solvedCount: number
  lastReviewedAt: string | null
  lastOutcome: ReviewOutcome | null
}

export type RevisitHint = {
  itemId: string
  canonical: string
  selection: string
  meaning: string
  sentence: string
  createdAt: string
}

export type StudySummary = {
  learningCount: number
  masteredCount: number
  revisitHints: RevisitHint[]
  logPath: string
}

export type SentenceVocabItem = {
  term: string
  pos: string
  meaning: string
  note: string
}

export type ExplanationDetail =
  | {
      scope: 'sentence'
      vocab: SentenceVocabItem[]
      syntaxNote: string
    }
  | {
      scope: 'phrase'
      pos: string
      nuance: string
      pattern: string
      exampleEn: string
      exampleJa: string
    }

export type ParsedExplanation = {
  meaning: string
  canonical: string
  category: StudyCategory
  explanation: string
  detail: ExplanationDetail
}

export const studyCategoryLabels: Record<StudyCategory, string> = {
  vocabulary: '語彙',
  idiom: '熟語・コロケーション',
  syntax: '構文パターン',
}

export function normalizeCanonicalKey(canonical: string): string {
  return canonical.trim().replace(/\s+/g, ' ').toLowerCase()
}

export function cleanCanonicalNeedle(canonical: string): string {
  return canonical
    .replace(/^(?:~|\.\.\.|…|\s)+|(?:~|\.\.\.|…|\s)+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export function mergeStudyState(
  captures: StudyCapture[],
  reviews: StudyReviewEvent[],
): StudyItem[] {
  const reviewsByItem = new Map<string, StudyReviewEvent[]>()
  for (const review of reviews) {
    const bucket = reviewsByItem.get(review.itemId)
    if (bucket) bucket.push(review)
    else reviewsByItem.set(review.itemId, [review])
  }

  const items: StudyItem[] = []
  for (const capture of captures) {
    if (capture.deletedAt !== undefined) continue
    const events = reviewsByItem.get(capture.id) ?? []
    const sorted = [...events].sort((a, b) => a.reviewedAt.localeCompare(b.reviewedAt))
    const reviewCount = sorted.length
    const solvedCount = sorted.filter((event) => event.outcome === 'solved').length
    const latest = sorted.at(-1)
    let trailingSolved = 0
    for (let i = sorted.length - 1; i >= 0; i--) {
      if (sorted[i]?.outcome !== 'solved') break
      trailingSolved++
    }
    const status: StudyStatus = latest?.status ?? (trailingSolved >= 2 ? 'mastered' : 'learning')
    items.push({
      id: capture.id,
      createdAt: capture.createdAt,
      selection: capture.selection,
      sentence: capture.sentence,
      sentenceTranslation: capture.sentenceTranslation,
      contextBefore: capture.contextBefore,
      contextAfter: capture.contextAfter,
      meaning: capture.meaning,
      canonical: capture.canonical,
      category: capture.category,
      explanation: capture.explanation,
      status,
      reviewCount,
      solvedCount,
      lastReviewedAt: latest?.reviewedAt ?? null,
      lastOutcome: latest?.outcome ?? null,
    })
  }

  return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

export function summarizeStudy(items: StudyItem[], logPath: string): StudySummary {
  let learningCount = 0
  let masteredCount = 0
  const seen = new Set<string>()
  const revisitHints: RevisitHint[] = []
  for (const item of items) {
    if (item.status === 'mastered') {
      masteredCount++
      continue
    }
    learningCount++
    const key = normalizeCanonicalKey(item.canonical)
    if (!key || seen.has(key)) continue
    seen.add(key)
    revisitHints.push({
      itemId: item.id,
      canonical: item.canonical,
      selection: item.selection,
      meaning: item.meaning,
      sentence: item.sentence,
      createdAt: item.createdAt,
    })
  }
  return { learningCount, masteredCount, revisitHints, logPath }
}

function normalizeCategory(raw: string | undefined): StudyCategory {
  const value = raw?.trim().toLowerCase() ?? ''
  if (value.includes('idiom')) return 'idiom'
  if (value.includes('syntax')) return 'syntax'
  return 'vocabulary'
}

type ExplainTag =
  | 'meaning'
  | 'canonical'
  | 'category'
  | 'explanation'
  | 'syntax'
  | 'pos'
  | 'nuance'
  | 'pattern'
  | 'example_en'
  | 'example_ja'

function parseVocabItem(rawItem: string): SentenceVocabItem | null {
  const parts = rawItem.split('|').map((segment) => segment.trim())
  if (parts.length < 2) return null
  const term = parts[0] ?? ''
  let pos = '表現'
  let meaning = ''
  let note = ''
  if (parts.length >= 4) {
    pos = (parts[1] ?? '') || '表現'
    meaning = parts[2] ?? ''
    note = parts.slice(3).join(' | ')
  } else if (parts.length === 3) {
    meaning = parts[1] ?? ''
    note = parts[2] ?? ''
  } else {
    meaning = parts[1] ?? ''
  }
  if (!term || !meaning || term.startsWith(refusal) || meaning.startsWith(refusal)) return null
  return { term, pos, meaning, note }
}

export function parseExplanation(
  raw: string,
  fallbackSelection: string,
  scope: 'sentence' | 'phrase' = 'phrase',
  sentenceTranslation = '',
): ParsedExplanation | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.startsWith(refusal)) return null

  const fields: Partial<Record<ExplainTag, string>> = {}
  const rawItems: string[] = []
  let current: ExplainTag | 'item' | null = null
  let sawTag = false

  for (const rawLine of trimmed.replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.trim()
    const match =
      /^\[(meaning|canonical|category|explanation|item|syntax|pos|nuance|pattern|example_en|example_ja)\]\s*(.*)$/i.exec(
        line,
      )
    if (match?.[1]) {
      sawTag = true
      const key = match[1].toLowerCase() as ExplainTag | 'item'
      current = key
      const value = (match[2] ?? '').trim()
      if (key === 'item') {
        if (value) rawItems.push(value)
      } else {
        fields[key] = fields[key] ? `${fields[key]}\n${value}`.trim() : value
      }
    } else if (line && current) {
      if (current === 'item') {
        const last = rawItems.length - 1
        if (last >= 0 && rawItems[last] !== undefined) {
          rawItems[last] = `${rawItems[last]} ${line}`
        }
      } else if (
        current === 'explanation' ||
        current === 'meaning' ||
        current === 'syntax' ||
        current === 'nuance'
      ) {
        fields[current] = fields[current] ? `${fields[current]}\n${line}` : line
      }
    }
  }

  if (!sawTag) {
    if (scope === 'sentence') return null
    const nonEmpty = trimmed
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    const firstLine = nonEmpty[0] ?? ''
    if (!firstLine || firstLine.startsWith(refusal)) return null
    const meaning = firstLine.slice(0, 2000)
    const canonical = (fallbackSelection.trim() || firstLine).slice(0, 400)
    const explanation = trimmed.slice(0, 4000)
    const detail: ExplanationDetail = {
      scope: 'phrase',
      pos: '語句・表現',
      nuance: nonEmpty.slice(1).join('\n'),
      pattern: '',
      exampleEn: '',
      exampleJa: '',
    }
    return { meaning, canonical, category: 'vocabulary', explanation, detail }
  }

  const rawMeaning = fields.meaning?.trim() ?? ''
  const rawExplanation = fields.explanation?.trim() ?? ''
  const rawNuance = fields.nuance?.trim() ?? ''
  const meaning =
    scope === 'sentence'
      ? limitDocument(sentenceTranslation.trim() || rawMeaning)
      : (
          rawMeaning ||
          rawNuance.split('\n')[0]?.trim() ||
          rawExplanation.split('\n')[0]?.trim() ||
          ''
        ).slice(0, 2000)
  if (!meaning || meaning.startsWith(refusal)) return null
  const category = normalizeCategory(fields.category)

  if (scope === 'sentence') {
    const vocab: SentenceVocabItem[] = []
    for (const rawItem of rawItems) {
      const item = parseVocabItem(rawItem)
      if (
        !item ||
        vocab.some(
          (entry) => normalizeCanonicalKey(entry.term) === normalizeCanonicalKey(item.term),
        )
      )
        continue
      vocab.push(item)
      if (vocab.length === 4) break
    }
    const rawSyntax = fields.syntax?.trim() ?? ''
    const syntaxNote = /^(?:none|なし|特になし|-)[.。]?$/i.test(rawSyntax) ? '' : rawSyntax
    const vocabSummary = vocab
      .map((item) =>
        item.note
          ? `${item.term} (${item.meaning}): ${item.note}`
          : `${item.term} (${item.meaning})`,
      )
      .join(' / ')
    const explanation = [vocabSummary, syntaxNote && `構文メモ: ${syntaxNote}`]
      .filter(Boolean)
      .join('\n')
      .slice(0, 4000)
    if (explanation.startsWith(refusal)) return null
    const canonical = (
      fields.canonical?.trim() ||
      vocab[0]?.term ||
      fallbackSelection.trim() ||
      meaning
    ).slice(0, 400)
    if (canonical.startsWith(refusal)) return null
    return {
      meaning,
      canonical,
      category,
      explanation,
      detail: { scope: 'sentence', vocab, syntaxNote },
    }
  }

  const pos = fields.pos?.trim() || '語句・表現'
  const nuance = rawNuance || rawExplanation || meaning
  const pattern = fields.pattern?.trim() ?? ''
  const exampleEn = fields.example_en?.trim() ?? ''
  const exampleJa = fields.example_ja?.trim() ?? ''
  const exampleLine = exampleEn
    ? exampleJa
      ? `\n例: ${exampleEn} (${exampleJa})`
      : `\n例: ${exampleEn}`
    : ''
  const explanation = `${nuance}${pattern ? `\n型: ${pattern}` : ''}${exampleLine}`.slice(0, 4000)
  if (explanation.startsWith(refusal)) return null
  const canonical = (fields.canonical?.trim() || fallbackSelection.trim() || meaning).slice(0, 400)
  if (canonical.startsWith(refusal)) return null
  return {
    meaning,
    canonical,
    category,
    explanation,
    detail: { scope: 'phrase', pos, nuance, pattern, exampleEn, exampleJa },
  }
}

export function findRevisitMatches(
  text: string,
  hints: RevisitHint[],
): { start: number; end: number; hint: RevisitHint }[] {
  if (!text || hints.length === 0) return []
  const candidates: { start: number; end: number; hint: RevisitHint }[] = []

  for (const hint of hints) {
    const needle = cleanCanonicalNeedle(hint.canonical)
    const letterCount = needle.match(/[a-zA-Z]/g)?.length ?? 0
    if (letterCount < 3) continue
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+')
    const prefix = /^\w/.test(needle) ? '\\b' : ''
    const suffix = /\w$/.test(needle) ? '\\b' : ''
    const pattern = new RegExp(`${prefix}${escaped}${suffix}`, 'gi')
    for (const match of text.matchAll(pattern)) {
      const start = match.index
      const end = start + match[0].length
      if (end > start) candidates.push({ start, end, hint })
    }
  }

  candidates.sort((a, b) => b.end - b.start - (a.end - a.start) || a.start - b.start)
  const accepted: { start: number; end: number; hint: RevisitHint }[] = []
  for (const candidate of candidates) {
    if (
      accepted.some((existing) => candidate.start < existing.end && candidate.end > existing.start)
    )
      continue
    accepted.push(candidate)
  }
  return accepted.sort((a, b) => a.start - b.start)
}

function inlineText(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function renderMarkdownEntries(items: StudyItem[]): string {
  if (items.length === 0) return '記録はありません。'
  return items
    .map((item) => {
      const lines = [
        `### \`${inlineText(item.canonical)}\`（${studyCategoryLabels[item.category]}）`,
        '',
        `- ID: \`${item.id}\``,
        `- 記録日: ${item.createdAt.slice(0, 10)}`,
        `- 選択箇所: ${inlineText(item.selection)}`,
        `- 文脈での意味: ${inlineText(item.meaning)}`,
        `- 解説: ${inlineText(item.explanation)}`,
        `- 原文: ${inlineText(item.sentence)}`,
      ]
      if (item.sentenceTranslation.trim()) {
        lines.push(`- 文全体の訳: ${inlineText(item.sentenceTranslation)}`)
      }
      const outcomeLabel = item.lastOutcome ? ` / 直近: ${item.lastOutcome}` : ''
      lines.push(`- 復習: ${item.reviewCount}回（正解 ${item.solvedCount}回${outcomeLabel}）`)
      return lines.join('\n')
    })
    .join('\n\n')
}

export function formatStudyMarkdown(items: StudyItem[]): string {
  const learning = items.filter((item) => item.status === 'learning')
  const mastered = items.filter((item) => item.status === 'mastered')
  return [
    '# Yakusu 英語つまずきログ',
    '',
    `- 学習中: ${learning.length}件`,
    `- 定着済み: ${mastered.length}件`,
    '',
    '## 学習中 (learning)',
    '',
    renderMarkdownEntries(learning),
    '',
    '## 定着済み (mastered)',
    '',
    renderMarkdownEntries(mastered),
    '',
  ].join('\n')
}

export function buildSocraticCoachPrompt(items: StudyItem[], limit = 10): string {
  if (items.length === 0) {
    return 'つまずき記録がまだありません。Yakusuのリーディングモードで語句や文を選択すると自動で記録されます。'
  }
  const learning = items.filter((item) => item.status === 'learning')
  const selected = (learning.length > 0 ? learning : items).slice(0, Math.max(1, limit))
  const entries = selected
    .map(
      (item, index) =>
        `${index + 1}. [${studyCategoryLabels[item.category]}] ${inlineText(item.canonical)} (id: ${item.id})\n` +
        `   - 元の選択箇所: ${inlineText(item.selection)}\n` +
        `   - 文脈での意味: ${inlineText(item.meaning)}\n` +
        `   - 解説メモ: ${inlineText(item.explanation)}\n` +
        `   - 出会った原文: ${inlineText(item.sentence)}`,
    )
    .join('\n')

  return [
    'あなたは私の英語リーディングコーチです。以下の「Yakusu つまずき記録」をもとに、ソクラテス式（対話形式）で復習セッションを行ってください。',
    '',
    '進め方のルール:',
    '1. 一度に1問ずつ出題してください。複数問をまとめて出さないでください。',
    '2. 元の記事の丸暗記にならないよう、対象の表現・構文パターン（canonical）を自然に使った「新しい短い英文（1〜2文）」を作って提示し、その箇所の意味や文構造の読み取りを私に質問してください。',
    '3. 私が回答するまで、正解や解説は言わずに待ってください。',
    '4. 私の回答に対して、正誤・ニュアンス・元の原文との共通点を簡潔にフィードバックしてから次の1問に進んでください。（Yakusu MCPが使える環境では、各問の結果を `record_review_result` ツールで solved / hinted / missed として記録してください。）',
    '5. 全問が終わったら、今回の記録全体に共通する読解上の弱点傾向（語彙・熟語・構文のどこで詰まりやすいか）と今後の読み方のコツを3点以内でまとめてください。',
    '',
    '対象のつまずき記録:',
    entries,
    '',
    'それでは第1問から出題してください。',
  ].join('\n')
}
