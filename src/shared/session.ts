import type { Direction, IPCRequest, Side } from './ipc-requests'
import type { channels } from './ipc'
import { parseOutput, refusal } from './parser'
import { segmentDocument, type Line, type SourceDocument } from './segment'

export type Meta = { model: string; fallback: boolean }
type Failure = { message: string; retryable: boolean; missingKeys: boolean }
type Input = { source: string; direction: Direction; truncated: boolean }
type Base = { generation: number }
type InputStage = Input & { meta: Meta | null }
type ActiveStage = { kind: 'requesting' | 'streaming' }
type SettledStage = { kind: 'aborted' | 'done' } | ({ kind: 'error' } & Failure)
type EmptyStage = { kind: 'idle' | 'capturing' | 'capture-aborted' }

export type SentencePair = Record<Side, string>
type SentenceWork =
  | { kind: 'translating'; side: Side; input: string; text: string }
  | { kind: 'error'; message: string }
type Sentence = SentencePair & { id: string; work?: SentenceWork }
type SessionSentence = Sentence & { undo?: { pair: SentencePair; side: Side } }
export type DisplaySentence = Sentence & { undoSide?: Side }

type SessionInput = InputStage & { raw: string; document: SourceDocument }
export type TranslationSession = Base &
  (
    | EmptyStage
    | (SessionInput & (ActiveStage | (SettledStage & { lines: Line<SessionSentence>[] })))
  )
export type TranslationDisplay = Base & { revision: number } & (
    | EmptyStage
    | (InputStage &
        (ActiveStage | SettledStage) & {
          lines: Line<DisplaySentence>[]
          columns: SentencePair
        })
  )

type EditRequest = IPCRequest<typeof channels.sentence>
type SentenceAddress = IPCRequest<typeof channels.undo>
type EditUpdate =
  | { kind: 'sentence-text'; sentenceId: string; text: string }
  | { kind: 'apply'; sentenceId: string; refusedMessage: string }
  | { kind: 'edit-error'; sentenceId: string; message: string }
type EditCommand = ({ kind: 'edit' } & EditRequest) | ({ kind: 'undo' } & SentenceAddress)

export type SessionStart = { kind: 'capture' | 'reset' } | ({ kind: 'input' } & Input)
export type SessionUpdate =
  | SessionStart
  | EditUpdate
  | { kind: 'meta'; meta: Meta }
  | { kind: 'text'; text: string }
  | { kind: 'done' }
  | ({ kind: 'error' } & Failure)
  | { kind: 'abort' }
export type SessionAction = Base & (SessionUpdate | EditCommand)

export const initialSession: TranslationSession = { kind: 'idle', generation: 0 }
export const initialDisplay: TranslationDisplay = { ...initialSession, revision: 0 }
export const otherSide = { source: 'target', target: 'source' } as const satisfies Record<
  Side,
  Side
>

export function isBusy(state: TranslationSession | TranslationDisplay) {
  return state.kind === 'capturing' || state.kind === 'requesting' || state.kind === 'streaming'
}

export function canAbort(state: TranslationSession | TranslationDisplay) {
  return (
    isBusy(state) ||
    ('lines' in state &&
      state.lines.some((line) => line.sentences.some((s) => s.work?.kind === 'translating')))
  )
}

export function readDocument(state: SessionInput, complete: boolean) {
  const output = parseOutput(state.raw, complete, state.document)
  const lines: Line<SessionSentence>[] = output.untagged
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

function applied(sentence: SessionSentence, pair: SentencePair, side: Side): SessionSentence {
  const { id, source, target } = sentence
  return { id, ...pair, undo: { pair: { source, target }, side } }
}

function reduceSentence(
  sentence: SessionSentence,
  action: EditCommand | EditUpdate,
): SessionSentence {
  const { id, undo, work } = sentence
  if (action.kind === 'edit') {
    if (work?.kind === 'translating' || (!sentence.source && !sentence.target)) return sentence
    const side = otherSide[action.side]
    return action.text.trim()
      ? { ...sentence, work: { kind: 'translating', side, input: action.text, text: '' } }
      : applied(sentence, { source: '', target: '' }, side)
  }
  if (action.kind === 'undo')
    return undo && work?.kind !== 'translating' ? { id, ...undo.pair } : sentence
  if (work?.kind !== 'translating') return sentence
  switch (action.kind) {
    case 'sentence-text':
      return { ...sentence, work: { ...work, text: work.text + action.text } }
    case 'edit-error':
      return { ...sentence, work: { kind: 'error', message: action.message } }
    case 'apply': {
      const text = work.text.trim()
      if (!text || text.startsWith(refusal))
        return { ...sentence, work: { kind: 'error', message: action.refusedMessage } }
      const pair: SentencePair = { source: '', target: '' }
      pair[work.side] = text
      pair[otherSide[work.side]] = work.input.trim()
      return applied(sentence, pair, work.side)
    }
  }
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
  if ('lines' in state) {
    if (event.kind === 'abort') {
      if (!canAbort(state)) return state
      const lines = state.lines.map((line) => ({
        ...line,
        sentences: line.sentences.map((sentence) => {
          const { work, ...settled } = sentence
          return work?.kind === 'translating' ? settled : sentence
        }),
      }))
      return { ...state, lines }
    }
    if (!('sentenceId' in event)) return state
    const lineIndex = state.lines.findIndex((line) =>
      line.sentences.some((sentence) => sentence.id === event.sentenceId),
    )
    const line = state.lines[lineIndex]
    if (!line) return state
    const sentenceIndex = line.sentences.findIndex(({ id }) => id === event.sentenceId)
    const sentence = line.sentences[sentenceIndex]
    if (!sentence) return state
    const next = reduceSentence(sentence, event)
    if (next === sentence) return state
    const sentences = line.sentences.with(sentenceIndex, next)
    return { ...state, lines: state.lines.with(lineIndex, { ...line, sentences }) }
  }
  if ('sentenceId' in event || (state.kind !== 'requesting' && state.kind !== 'streaming'))
    return state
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
        retryable: event.retryable,
        missingKeys: event.missingKeys,
        lines: readDocument(state, true).lines,
      }
    case 'abort':
      return { ...state, kind: 'aborted', lines: readDocument(state, true).lines }
  }
}
