import { parseOutput } from '../shared/parser'
import { segmentDocument, type SourceDocument } from '../shared/segment'
import {
  canAbort,
  initialDisplay,
  initialSession,
  sessionReducer,
  type SessionAction,
  type SessionStart,
  type SessionUpdate,
  type TranslationDisplay,
} from '../shared/session'
import type { AppEvent } from '../shared/ipc'

export type TranslationRequest = { id: number; signal: AbortSignal }

export class TranslationState {
  private state = initialSession
  private revision = 0
  private controller = new AbortController()
  private sourceDocument: SourceDocument = { lines: [] }
  private firstOutput = false
  private awaitingDisplayRead = false
  private cachedDisplay = initialDisplay

  constructor(private emit: (event: AppEvent) => void) {}

  get session() {
    return this.state
  }

  get document() {
    return this.sourceDocument
  }

  begin(start: SessionStart): TranslationRequest {
    this.controller.abort()
    this.controller = new AbortController()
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
    this.apply({ kind: 'abort', generation })
    return true
  }

  completeOutput() {
    return 'raw' in this.state ? parseOutput(this.state.raw, true, this.document) : null
  }

  display(): TranslationDisplay {
    this.awaitingDisplayRead = false
    if (this.cachedDisplay.revision === this.revision) return this.cachedDisplay
    const state = this.state
    if ('raw' in state) {
      const { raw, ...view } = state
      const output = parseOutput(
        raw,
        state.kind !== 'requesting' && state.kind !== 'streaming',
        this.document,
      )
      this.cachedDisplay = { ...view, output, revision: this.revision }
    } else {
      this.cachedDisplay = { ...state, revision: this.revision }
    }
    return this.cachedDisplay
  }

  private apply(action: SessionAction) {
    const previous = this.state
    const next = sessionReducer(previous, action)
    if (next === previous) return
    this.state = next
    this.revision++
    if (action.kind === 'input') this.sourceDocument = segmentDocument(action.source)

    if (action.kind !== 'text' || !this.firstOutput) {
      const display = this.display()
      this.firstOutput ||= 'output' in display && Boolean(display.output.translation)
      if (action.kind !== 'text' || previous.kind !== 'streaming' || this.firstOutput)
        this.emit({ kind: 'translation', display })
    } else if (!this.awaitingDisplayRead) {
      this.awaitingDisplayRead = true
      this.emit({ kind: 'translationPending', revision: this.revision })
    }
  }
}
