import type { Direction } from '../shared/ipc-requests'
import { joinLines } from '../shared/segment'
import {
  canAbort,
  initialDisplay,
  initialSession,
  readDocument,
  sessionReducer,
  type ExplanationScope,
  type SessionAction,
  type SessionMode,
  type SessionStart,
  type SessionUpdate,
  type TranslationDisplay,
} from '../shared/session'
import type { ExplanationDetail, StudyCategory } from '../shared/study'
import type { AppEvent } from '../shared/ipc'

export type TranslationRequest = { id: number; signal: AbortSignal }
export type ExplainRequest = {
  id: number
  cardId: string
  scope: ExplanationScope
  signal: AbortSignal
  selection: string
  sentence: string
  sentenceTranslation: string
  before: string[]
  after: string[]
  direction: Direction
}

export class TranslationState {
  private state = initialSession
  private revision = 0
  private controller = new AbortController()
  private explainController = new AbortController()
  private explainCount = 0
  private firstOutput = false
  private awaitingDisplayRead = false
  private cachedDisplay = initialDisplay

  constructor(private emit: (event: AppEvent) => void) {}

  get session() {
    return this.state
  }

  get document() {
    return 'document' in this.state ? this.state.document : { lines: [] }
  }

  begin(start: SessionStart): TranslationRequest {
    this.controller.abort()
    this.controller = new AbortController()
    this.explainController.abort()
    this.explainController = new AbortController()
    this.firstOutput = false
    const id = this.state.generation + 1
    this.apply({ ...start, generation: id })
    return { id, signal: this.controller.signal }
  }

  isCurrent({ id, signal }: TranslationRequest) {
    return id === this.state.generation && !signal.aborted
  }

  update(request: TranslationRequest, update: SessionUpdate) {
    if (this.isCurrent(request)) this.apply({ ...update, generation: request.id })
  }

  abort(generation = this.state.generation) {
    if (generation !== this.state.generation || !canAbort(this.state)) return false
    this.controller.abort()
    this.controller = new AbortController()
    this.explainController.abort()
    this.explainController = new AbortController()
    this.apply({ kind: 'abort', generation })
    return true
  }

  setMode(generation: number, mode: SessionMode) {
    return this.apply({ kind: 'mode', generation, mode })
  }

  selectInspection(generation: number, id: string | null) {
    return this.apply({ kind: 'inspect-select', generation, id })
  }

  beginExplain(
    generation: number,
    sentenceId: string,
    selection: string,
  ): ExplainRequest | undefined {
    const state = this.state
    if (generation !== state.generation || !('document' in state)) return undefined
    const trimmed = selection.trim()
    if (!trimmed) return undefined
    const lines = 'lines' in state ? state.lines : readDocument(state, false).lines
    const sentences = lines.flatMap((line) => line.sentences)
    const index = sentences.findIndex((s) => s.id === sentenceId)
    const current = sentences[index]
    if (!current || !current.source.trim()) return undefined
    const lower = trimmed.toLowerCase()
    const existing = state.explanations.find(
      (card) =>
        card.status !== 'error' &&
        card.sentenceId === sentenceId &&
        card.selection.toLowerCase() === lower,
    )
    if (existing) {
      this.selectInspection(generation, existing.id)
      return undefined
    }
    const scope: ExplanationScope = trimmed === current.source.trim() ? 'sentence' : 'phrase'
    const cardId = `e${++this.explainCount}`
    this.apply({
      kind: 'explain-start',
      generation,
      card: { id: cardId, sentenceId, selection: trimmed, scope, status: 'loading' },
    })
    return {
      id: generation,
      cardId,
      scope,
      signal: this.explainController.signal,
      selection: trimmed,
      sentence: current.source,
      sentenceTranslation: current.target,
      before: sentences.slice(Math.max(0, index - 2), index).map((s) => s.source),
      after: sentences.slice(index + 1, index + 3).map((s) => s.source),
      direction: state.direction,
    }
  }

  sentenceTranslation(generation: number, sentenceId: string): string {
    if (generation !== this.state.generation) return ''
    const display = this.display()
    if (!('lines' in display)) return ''
    for (const line of display.lines) {
      const match = line.sentences.find((s) => s.id === sentenceId)
      if (match) return match.target
    }
    return ''
  }

  completeExplain(
    request: { id: number; cardId: string; scope: ExplanationScope; signal: AbortSignal },
    result: {
      sentenceId: string
      selection: string
      studyItemId: string
      meaning: string
      canonical: string
      category: StudyCategory
      explanation: string
      detail: ExplanationDetail
    },
  ) {
    if (request.id !== this.state.generation || request.signal.aborted) return false
    return this.apply({
      kind: 'explain-done',
      generation: request.id,
      id: request.cardId,
      card: { id: request.cardId, scope: request.scope, status: 'ready', ...result },
    })
  }

  failExplain(request: { id: number; cardId: string; signal: AbortSignal }, message: string) {
    if (request.id !== this.state.generation || request.signal.aborted) return false
    return this.apply({
      kind: 'explain-error',
      generation: request.id,
      id: request.cardId,
      message,
    })
  }

  removeExplanation(args: { generation?: number; studyItemId?: string; cardId?: string }) {
    const generation = args.generation ?? this.state.generation
    return this.apply({
      kind: 'explain-remove',
      generation,
      ...(args.studyItemId !== undefined ? { studyItemId: args.studyItemId } : {}),
      ...(args.cardId !== undefined ? { cardId: args.cardId } : {}),
    })
  }

  display(): TranslationDisplay {
    this.awaitingDisplayRead = false
    if (this.cachedDisplay.revision === this.revision) return this.cachedDisplay
    const state = this.state
    if ('raw' in state) {
      const { raw: _raw, document: _document, ...view } = state
      const { lines, target } =
        'lines' in state
          ? {
              lines: state.lines,
              target: joinLines(state.lines, (sentence) => sentence.target.trim()),
            }
          : readDocument(state, false)
      this.cachedDisplay = {
        ...view,
        lines,
        columns: { source: joinLines(lines, (sentence) => sentence.source.trim()), target },
        revision: this.revision,
      }
    } else {
      this.cachedDisplay = { ...state, revision: this.revision }
    }
    return this.cachedDisplay
  }

  private apply(action: SessionAction) {
    const previous = this.state
    const next = sessionReducer(previous, action)
    if (next === previous) return false
    this.state = next
    this.revision++
    if (action.kind !== 'text' || !this.firstOutput) {
      const display = this.display()
      this.firstOutput ||= 'columns' in display && Boolean(display.columns.target)
      if (action.kind !== 'text' || previous.kind !== 'streaming' || this.firstOutput)
        this.emit({ kind: 'translation', display })
    } else if (!this.awaitingDisplayRead) {
      this.awaitingDisplayRead = true
      this.emit({ kind: 'translationPending', revision: this.revision })
    }
    return true
  }
}
