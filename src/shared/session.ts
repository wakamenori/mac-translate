import type { Direction, Side } from './ipc-requests'
import { parseOutput } from './parser'
import { segmentDocument, type Line, type SourceDocument } from './segment'

export type Meta = { model: string; fallback: boolean }
export type Failure = { message: string; action: 'retry' | 'settings' | 'usage' | 'none' }
type Input = { source: string; direction: Direction; truncated: boolean }
type Base = { generation: number }
type InputStage = Input & { meta: Meta | null }
type ActiveStage = { kind: 'requesting' | 'streaming' }
type SettledStage = { kind: 'aborted' | 'done' } | ({ kind: 'error' } & Failure)
type EmptyStage = { kind: 'idle' | 'capturing' | 'capture-aborted' }

export type SentencePair = Record<Side, string>
export type Sentence = SentencePair & { id: string }
export type DisplaySentence = Sentence

type SessionInput = InputStage & { raw: string; document: SourceDocument }
export type TranslationSession = Base &
  (EmptyStage | (SessionInput & (ActiveStage | (SettledStage & { lines: Line<Sentence>[] }))))
export type TranslationDisplay = Base & { revision: number } & (
    | EmptyStage
    | (InputStage &
        (ActiveStage | SettledStage) & {
          lines: Line<DisplaySentence>[]
          columns: SentencePair
        })
  )

export type SessionStart = { kind: 'capture' | 'reset' } | ({ kind: 'input' } & Input)
export type SessionUpdate =
  | SessionStart
  | { kind: 'meta'; meta: Meta }
  | { kind: 'text'; text: string }
  | { kind: 'done' }
  | ({ kind: 'error' } & Failure)
  | { kind: 'abort' }
export type SessionAction = Base & SessionUpdate

export const initialSession: TranslationSession = { kind: 'idle', generation: 0 }
export const initialDisplay: TranslationDisplay = { ...initialSession, revision: 0 }

export function isBusy(state: TranslationSession | TranslationDisplay) {
  return state.kind === 'capturing' || state.kind === 'requesting' || state.kind === 'streaming'
}

export function canAbort(state: TranslationSession | TranslationDisplay) {
  return isBusy(state)
}

export function readDocument(state: SessionInput, complete: boolean) {
  const output = parseOutput(state.raw, complete, state.document)
  const lines: Line<Sentence>[] = output.untagged
    ? [
        {
          before: 'start',
          sentences: [{ id: 'all', source: state.source, target: output.translation }],
        },
      ]
    : state.document.lines.map(({ before, sentences }) => ({
        before,
        sentences: sentences.map(({ id, text }) => ({
          id,
          source: text,
          target: output.sentences[id] ?? '',
        })),
      }))
  return { lines, target: output.translation }
}

export function sessionReducer(
  state: TranslationSession,
  event: SessionAction,
): TranslationSession {
  const { generation } = event
  const fromCapture = generation === state.generation && state.kind === 'capturing'
  if (event.kind === 'capture')
    return generation > state.generation ? { kind: 'capturing', generation } : state
  if (event.kind === 'input') {
    return generation > state.generation || fromCapture
      ? {
          kind: 'requesting',
          generation,
          source: event.source,
          direction: event.direction,
          truncated: event.truncated,
          raw: '',
          meta: null,
          document: segmentDocument(event.source),
        }
      : state
  }
  if (event.kind === 'reset')
    return generation > state.generation || fromCapture ? { kind: 'idle', generation } : state
  if (generation !== state.generation) return state
  if (fromCapture && event.kind === 'abort') return { kind: 'capture-aborted', generation }
  if (state.kind !== 'requesting' && state.kind !== 'streaming') return state
  switch (event.kind) {
    case 'meta':
      return { ...state, meta: event.meta }
    case 'text':
      return { ...state, kind: 'streaming', raw: state.raw + event.text }
    case 'done': {
      const { lines, target } = readDocument(state, true)
      return target ? { ...state, kind: 'done', lines } : state
    }
    case 'error':
      return {
        ...state,
        kind: 'error',
        message: event.message,
        action: event.action,
        lines: readDocument(state, true).lines,
      }
    case 'abort':
      return { ...state, kind: 'aborted', lines: readDocument(state, true).lines }
  }
}
