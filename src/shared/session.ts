import type { Direction, Side } from './ipc-requests'
import { parseOutput } from './parser'
import { segmentDocument, type Line, type SourceDocument } from './segment'
import type { StudyCategory } from './study'

export type Meta = { model: string; fallback: boolean }
export type Failure = { message: string; action: 'retry' | 'settings' | 'usage' | 'none' }
export type SessionMode = 'translate' | 'read'
export type ExplanationCard =
  | { id: string; sentenceId: string; selection: string; status: 'loading' }
  | {
      id: string
      sentenceId: string
      selection: string
      status: 'ready'
      studyItemId: string
      meaning: string
      canonical: string
      category: StudyCategory
      explanation: string
    }
  | { id: string; sentenceId: string; selection: string; status: 'error'; message: string }

type StartInput = { mode?: SessionMode; source: string; direction: Direction; truncated: boolean }
type Base = { generation: number }
type InputStage = {
  mode: SessionMode
  source: string
  direction: Direction
  truncated: boolean
  meta: Meta | null
  revealedIds: string[]
  explanations: ExplanationCard[]
}
type ActiveStage = { kind: 'requesting' | 'streaming' }
type SettledStage = { kind: 'aborted' | 'done' } | ({ kind: 'error' } & Failure)
type EmptyStage =
  | { kind: 'idle' }
  | { kind: 'capturing'; mode: SessionMode }
  | { kind: 'capture-aborted'; mode: SessionMode }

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

export type SessionStart =
  | { kind: 'capture'; mode?: SessionMode }
  | { kind: 'reset' }
  | ({ kind: 'input' } & StartInput)

export type ReadingAction =
  | { kind: 'mode'; mode: SessionMode }
  | { kind: 'toggle-reveal'; sentenceId: string }
  | { kind: 'explain-start'; card: Extract<ExplanationCard, { status: 'loading' }> }
  | { kind: 'explain-done'; id: string; card: Extract<ExplanationCard, { status: 'ready' }> }
  | { kind: 'explain-error'; id: string; message: string }
  | { kind: 'explain-remove'; studyItemId?: string; cardId?: string }

export type SessionUpdate =
  | SessionStart
  | ReadingAction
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
  return (
    isBusy(state) ||
    ('explanations' in state && state.explanations.some((card) => card.status === 'loading'))
  )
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

function reduceReadingState<T extends InputStage>(state: T, event: ReadingAction): T {
  switch (event.kind) {
    case 'mode':
      return state.mode === event.mode ? state : { ...state, mode: event.mode }
    case 'toggle-reveal': {
      const revealedIds = state.revealedIds.includes(event.sentenceId)
        ? state.revealedIds.filter((id) => id !== event.sentenceId)
        : [...state.revealedIds, event.sentenceId]
      return { ...state, revealedIds }
    }
    case 'explain-start': {
      const lower = event.card.selection.toLowerCase()
      const filtered = state.explanations.filter(
        (card) =>
          !(
            card.status === 'error' &&
            card.sentenceId === event.card.sentenceId &&
            card.selection.toLowerCase() === lower
          ),
      )
      return { ...state, explanations: [...filtered, event.card] }
    }
    case 'explain-done': {
      const index = state.explanations.findIndex(
        (card) => card.id === event.id && card.status === 'loading',
      )
      if (index < 0) return state
      return { ...state, explanations: state.explanations.with(index, event.card) }
    }
    case 'explain-error': {
      const index = state.explanations.findIndex(
        (card) => card.id === event.id && card.status === 'loading',
      )
      const current = state.explanations[index]
      if (!current) return state
      const failed: ExplanationCard = {
        id: current.id,
        sentenceId: current.sentenceId,
        selection: current.selection,
        status: 'error',
        message: event.message,
      }
      return { ...state, explanations: state.explanations.with(index, failed) }
    }
    case 'explain-remove': {
      const explanations = state.explanations.filter((card) => {
        if (event.cardId !== undefined && card.id === event.cardId) return false
        if (
          event.studyItemId !== undefined &&
          card.status === 'ready' &&
          card.studyItemId === event.studyItemId
        )
          return false
        return true
      })
      return explanations.length === state.explanations.length ? state : { ...state, explanations }
    }
  }
}

function isReadingAction(event: SessionAction): event is Base & ReadingAction {
  return (
    event.kind === 'mode' ||
    event.kind === 'toggle-reveal' ||
    event.kind === 'explain-start' ||
    event.kind === 'explain-done' ||
    event.kind === 'explain-error' ||
    event.kind === 'explain-remove'
  )
}

export function sessionReducer(
  state: TranslationSession,
  event: SessionAction,
): TranslationSession {
  const { generation } = event
  const fromCapture = generation === state.generation && state.kind === 'capturing'
  if (event.kind === 'capture')
    return generation > state.generation
      ? { kind: 'capturing', generation, mode: event.mode ?? 'translate' }
      : state
  if (event.kind === 'input') {
    if (generation > state.generation || fromCapture) {
      const mode = event.mode ?? (fromCapture ? state.mode : 'translate')
      return {
        kind: 'requesting',
        generation,
        mode,
        source: event.source,
        direction: event.direction,
        truncated: event.truncated,
        raw: '',
        meta: null,
        revealedIds: [],
        explanations: [],
        document: segmentDocument(event.source),
      }
    }
    return state
  }
  if (event.kind === 'reset')
    return generation > state.generation || fromCapture ? { kind: 'idle', generation } : state
  if (generation !== state.generation) return state
  if (fromCapture && event.kind === 'abort')
    return { kind: 'capture-aborted', generation, mode: state.mode }
  if (isReadingAction(event)) {
    return 'source' in state ? reduceReadingState(state, event) : state
  }
  if ('lines' in state) {
    if (event.kind === 'abort') {
      const explanations = state.explanations.filter((card) => card.status !== 'loading')
      return explanations.length === state.explanations.length ? state : { ...state, explanations }
    }
    return state
  }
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
      return {
        ...state,
        kind: 'aborted',
        explanations: state.explanations.filter((card) => card.status !== 'loading'),
        lines: readDocument(state, true).lines,
      }
  }
}
