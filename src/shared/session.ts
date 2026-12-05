import type { z } from 'zod'
import type { keyPhraseSchema } from './keyphrase-schema'
import type { ParsedOutput } from './parser'

export type Direction = { source: string; target: string }
export type Meta = { direction: Direction | null; model: string; fallback: boolean }
export type KeyPhrase = z.infer<typeof keyPhraseSchema>
type DictionaryResult = { kind: 'ready'; value: KeyPhrase } | { kind: 'failed'; message: string }
type Dictionary = { kind: 'idle' } | { kind: 'loading' } | DictionaryResult
type Failure = { message: string; retryable: boolean; missingKeys: boolean }
type Input = { source: string; truncated: boolean }
type Base = { generation: number }
type InputStage = Input & { meta: Meta | null } & (
    | { kind: 'requesting' | 'streaming' | 'aborted' }
    | { kind: 'done'; dictionary: Dictionary }
    | ({ kind: 'error' } & Failure)
  )
type EmptyStage = { kind: 'idle' | 'capturing' | 'capture-aborted' }

export type TranslationSession = Base & (EmptyStage | (InputStage & { raw: string }))
export type TranslationDisplay = Base & { revision: number } & (
    | EmptyStage
    | (InputStage & { output: ParsedOutput })
  )

export type SessionStart = { kind: 'capture' | 'reset' } | ({ kind: 'input' } & Input)
export type SessionUpdate =
  | SessionStart
  | { kind: 'meta'; meta: Meta }
  | { kind: 'text'; text: string }
  | { kind: 'done'; lookup: boolean; direction: Direction }
  | { kind: 'dictionary'; result: DictionaryResult }
  | ({ kind: 'error' } & Failure)
  | { kind: 'abort' }
export type SessionAction = Base & SessionUpdate

export const initialSession: TranslationSession = { kind: 'idle', generation: 0 }
export const initialDisplay: TranslationDisplay = { ...initialSession, revision: 0 }

export function canAbort(state: TranslationSession | TranslationDisplay) {
  return (
    state.kind === 'capturing' ||
    state.kind === 'requesting' ||
    state.kind === 'streaming' ||
    (state.kind === 'done' && state.dictionary.kind === 'loading')
  )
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
          truncated: event.truncated,
          raw: '',
          meta: null,
        }
      : state
  }
  if (event.kind === 'reset')
    return generation > state.generation || fromCapture ? { kind: 'idle', generation } : state
  if (generation !== state.generation) return state
  if (fromCapture && event.kind === 'abort') return { kind: 'capture-aborted', generation }
  if (state.kind === 'done' && state.dictionary.kind === 'loading') {
    if (event.kind === 'abort') return { ...state, dictionary: { kind: 'idle' } }
    if (event.kind === 'dictionary') return { ...state, dictionary: event.result }
  }
  if (state.kind !== 'requesting' && state.kind !== 'streaming') return state
  switch (event.kind) {
    case 'meta':
      return { ...state, meta: event.meta }
    case 'text':
      return { ...state, kind: 'streaming', raw: state.raw + event.text }
    case 'done':
      return {
        ...state,
        kind: 'done',
        dictionary: { kind: event.lookup ? 'loading' : 'idle' },
        meta: state.meta && { ...state.meta, direction: event.direction },
      }
    case 'error':
      return {
        ...state,
        kind: 'error',
        message: event.message,
        retryable: event.retryable,
        missingKeys: event.missingKeys,
      }
    case 'abort':
      return { ...state, kind: 'aborted' }
    case 'dictionary':
      return state
  }
}
