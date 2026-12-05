import type { z } from 'zod'
import type { keyPhraseSchema } from './keyphrase-schema'

export type Direction = { source: string; target: string }
export type Meta = { direction: Direction | null; model: string; fallback: boolean }
export type StreamEvent = { generation: number } & (
  | { kind: 'meta'; meta: Meta }
  | { kind: 'text'; text: string }
  | { kind: 'done' }
  | { kind: 'error'; message: string; retryable: boolean; missingKeys: boolean }
)
type Base = { generation: number }
type Input = Base & { source: string; truncated: boolean }
type Output = Input & { raw: string; meta: Meta | null }
export type TranslationSession =
  | (Base & { kind: 'idle' })
  | (Base & { kind: 'capturing' })
  | (Input & { kind: 'requesting'; raw: ''; meta: Meta | null })
  | (Output & { kind: 'streaming' | 'done' | 'aborted' })
  | (Output & { kind: 'error'; message: string; retryable: boolean; missingKeys: boolean })
export type SessionAction =
  | { kind: 'capture'; generation: number }
  | { kind: 'input'; generation: number; source: string; truncated: boolean }
  | { kind: 'reset'; generation: number }
  | { kind: 'abort'; generation: number }
  | StreamEvent
export const initialSession: TranslationSession = { kind: 'idle', generation: 0 }
export function sessionReducer(
  state: TranslationSession,
  event: SessionAction,
): TranslationSession {
  if (event.generation < state.generation) return state
  if (event.kind === 'capture') return { kind: 'capturing', generation: event.generation }
  if (event.kind === 'input')
    return {
      kind: 'requesting',
      generation: event.generation,
      source: event.source,
      truncated: event.truncated,
      raw: '',
      meta: null,
    }
  if (event.kind === 'reset') return { kind: 'idle', generation: event.generation }
  if (event.kind === 'abort' && event.generation === state.generation && state.kind === 'capturing')
    return {
      kind: 'aborted',
      generation: state.generation,
      source: '',
      truncated: false,
      raw: '',
      meta: null,
    }
  if (event.generation !== state.generation || !('raw' in state)) return state
  if (state.kind === 'aborted' || state.kind === 'error' || state.kind === 'done') return state
  switch (event.kind) {
    case 'meta':
      return { ...state, meta: event.meta }
    case 'text':
      return { ...state, kind: 'streaming', raw: state.raw + event.text }
    case 'done':
      return { ...state, kind: 'done' }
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
  }
}
export type KeyPhrase = z.infer<typeof keyPhraseSchema>
export type KeyPhraseState = { generation: number } & (
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'ready'; value: KeyPhrase }
  | { kind: 'failed'; message: string }
)
