import { refusal } from '../shared/parser'
import { joinLines } from '../shared/segment'
import {
  canAbort,
  initialDisplay,
  initialSession,
  otherSide,
  readDocument,
  sessionReducer,
  type SessionAction,
  type SessionStart,
  type SessionUpdate,
  type TranslationDisplay,
} from '../shared/session'
import type { AppEvent, channels } from '../shared/ipc'
import type { IPCRequest } from '../shared/ipc-requests'

export type TranslationRequest = { id: number; signal: AbortSignal }

export class TranslationState {
  private state = initialSession
  private revision = 0
  private controller = new AbortController()
  private firstOutput = false
  private awaitingDisplayRead = false
  private cachedDisplay = initialDisplay
  private submissions = new Map<string, number>()
  private submissionCount = 0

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

  edit(request: IPCRequest<typeof channels.sentence>) {
    const state = this.state
    if (!('lines' in state) || !this.apply({ kind: 'edit', ...request })) return
    const submission = ++this.submissionCount
    this.submissions.set(request.sentenceId, submission)
    const text = request.text.trim()
    if (!text) return
    const side = request.side
    const target = otherSide[side]
    const sentences = state.lines
      .flatMap((line) => line.sentences)
      .filter((sentence) => sentence.source || sentence.target)
    const index = sentences.findIndex(({ id }) => id === request.sentenceId)
    const context = (list: typeof sentences) =>
      list
        .filter((sentence) => sentence[side].trim() && sentence[target].trim())
        .map((sentence) => ({ source: sentence[side], target: sentence[target] }))
    return {
      id: request.generation,
      signal: this.controller.signal,
      sentenceId: request.sentenceId,
      submission,
      text,
      direction: { source: state.direction[side], target: state.direction[target] },
      before: context(sentences.slice(Math.max(0, index - 2), index)),
      after: context(sentences.slice(index + 1, index + 3)),
    }
  }

  restoresCancelledDraft(edit: { id: number; sentenceId: string; submission: number }) {
    return (
      edit.id === this.state.generation && this.submissions.get(edit.sentenceId) === edit.submission
    )
  }

  undo(request: IPCRequest<typeof channels.undo>) {
    if (this.apply({ kind: 'undo', ...request })) this.submissions.delete(request.sentenceId)
  }

  editFailed(sentenceId: string) {
    const state = this.state
    return (
      'lines' in state &&
      state.lines.some((line) =>
        line.sentences.some((s) => s.id === sentenceId && s.work?.kind === 'error'),
      )
    )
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
        lines: lines.map((line) => ({
          ...line,
          sentences: line.sentences.map(({ undo, work, ...pair }) => {
            const status =
              work?.kind === 'translating'
                ? { ...work, text: refusal.startsWith(work.text.trim()) ? '' : work.text.trim() }
                : work
            return {
              ...pair,
              ...(status && { work: status }),
              ...(undo && { undoSide: undo.side }),
            }
          }),
        })),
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
