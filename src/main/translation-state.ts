import { joinLines } from '../shared/segment'
import {
  canAbort,
  initialDisplay,
  initialSession,
  readDocument,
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
    this.apply({ kind: 'abort', generation })
    return true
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
