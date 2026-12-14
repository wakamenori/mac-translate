import { expect, it } from 'vitest'
import { TranslationState } from '../src/main/translation-state'
import type { AppEvent } from '../src/shared/ipc'
import { directionFromText } from '../src/shared/prompts'
import { canAbort } from '../src/shared/session'

const input = {
  kind: 'input',
  source: 'A sentence.',
  direction: { source: 'en', target: 'ja' },
  truncated: false,
} as const

it('publishes input before async work and cancels only the targeted generation', () => {
  const events: AppEvent[] = []
  const state = new TranslationState((event) => events.push(event))
  const capture = state.begin({ kind: 'capture' })
  const source = 'はい'
  const request = state.begin({ ...input, source, direction: directionFromText(source) })
  expect(events.at(-1)).toMatchObject({
    kind: 'translation',
    display: { kind: 'requesting', source, direction: { source: 'ja', target: 'en' }, meta: null },
  })
  expect(capture.signal.aborted).toBe(true)
  state.update(capture, { ...input, source: 'Old selection' })
  expect(state.abort(capture.id)).toBe(false)
  expect(request.signal.aborted).toBe(false)
  expect(state.abort(request.id)).toBe(true)
  const aborted = state.display()
  state.update(request, { kind: 'text', text: 'Late' })
  expect(state.display()).toBe(aborted)
})

it('publishes the first useful output immediately, then coalesces unread stream updates', () => {
  const events: AppEvent[] = []
  const state = new TranslationState((event) => events.push(event))
  const request = state.begin(input)
  state.update(request, { kind: 'text', text: '[s1' })
  expect(events.at(-1)).toMatchObject({
    kind: 'translation',
    display: { kind: 'streaming', columns: { target: '' } },
  })
  const beforeVisible = events.length
  state.update(request, { kind: 'text', text: ']' })
  for (let i = 0; i < 100; i++) state.update(request, { kind: 'text', text: ' ' })
  expect(events).toHaveLength(beforeVisible)
  state.update(request, { kind: 'text', text: '訳' })
  expect(events.at(-1)).toMatchObject({
    kind: 'translation',
    display: { columns: { target: '訳' } },
  })
  const first = events.length
  const firstRevision = state.display().revision
  for (let i = 0; i < 100; i++) state.update(request, { kind: 'text', text: '文' })
  expect(events.slice(first)).toEqual([{ kind: 'translationPending', revision: firstRevision + 1 }])
  const display = state.display()
  expect(display).toMatchObject({ columns: { target: '訳' + '文'.repeat(100) } })
  expect(display).not.toHaveProperty('raw')
  state.update(request, { kind: 'text', text: 'です' })
  expect(events.at(-1)).toEqual({ kind: 'translationPending', revision: display.revision + 1 })
  state.update(request, { kind: 'done' })
  expect(events.at(-1)).toMatchObject({
    kind: 'translation',
    display: { kind: 'done', columns: { target: '訳' + '文'.repeat(100) + 'です' } },
  })
})

it('keeps the completed translation, which can no longer be aborted', () => {
  const state = new TranslationState(() => {})
  const request = state.begin({ ...input, source: 'test' })
  state.update(request, { kind: 'text', text: '[s1] テスト' })
  state.update(request, { kind: 'done' })
  const done = state.display()
  expect(done).toMatchObject({ kind: 'done', columns: { source: 'test', target: 'テスト' } })
  expect(state.abort(request.id)).toBe(false)
  expect(state.display()).toBe(done)
})

it('separates a one-word sentence from a lookup of that word and ignores a partial reference', () => {
  const state = new TranslationState(() => {})
  const request = state.begin({ ...input, mode: 'read', source: 'Nevertheless' })
  state.update(request, { kind: 'text', text: '[s1] それで' })
  const sentence = state.beginExplain(request.id, 's1')
  expect(sentence).toMatchObject({ scope: 'sentence', sentenceTranslation: '' })
  state.update(request, { kind: 'text', text: 'も' })
  state.update(request, { kind: 'done' })
  const word = state.beginExplain(request.id, 's1', 'Nevertheless')
  expect(word).toMatchObject({ scope: 'phrase', sentenceTranslation: 'それでも' })
  expect(state.display()).toMatchObject({ activeInspectionId: word?.cardId })
  expect(state.beginExplain(request.id, 's1')).toBeUndefined()
  expect(state.display()).toMatchObject({ activeInspectionId: sentence?.cardId })
})

it('manages reading mode, single-slot active inspection, deduplication, removal, and abort while done', () => {
  const state = new TranslationState(() => {})
  const capture = state.begin({ kind: 'capture', mode: 'read' })
  state.update(capture, {
    kind: 'input',
    source: 'First sentence. Second sentence with a subtle caveat.',
    direction: { source: 'en', target: 'ja' },
    truncated: false,
  })
  state.update(capture, {
    kind: 'text',
    text: '[s1] 一つ目の文。\n[s2] 微妙な注意点を含む二つ目の文。',
  })
  state.update(capture, { kind: 'done' })

  expect(state.display()).toMatchObject({
    kind: 'done',
    mode: 'read',
    activeInspectionId: null,
    explanations: [],
  })

  const job = state.beginExplain(capture.id, 's2', ' subtle caveat ')
  expect(job).toMatchObject({
    id: capture.id,
    scope: 'phrase',
    selection: 'subtle caveat',
    sentence: 'Second sentence with a subtle caveat.',
    sentenceTranslation: '微妙な注意点を含む二つ目の文。',
    before: ['First sentence.'],
    after: [],
  })
  if (!job) throw new Error('Expected explain job')
  expect(state.display()).toMatchObject({ activeInspectionId: job.cardId })
  expect(canAbort(state.display())).toBe(true)

  const studyItemId = '00000000-0000-4000-8000-000000000010'
  state.completeExplain(job, {
    sentenceId: 's2',
    selection: job.selection,
    studyItemId,
    meaning: '微妙な注意点',
    canonical: 'subtle caveat',
    category: 'idiom',
    explanation: '見落としやすい条件を指します。',
    detail: {
      scope: 'phrase',
      pos: '名詞句',
      nuance: '見落としやすい条件を指します。',
      pattern: 'have a subtle caveat',
      exampleEn: 'It has a subtle caveat.',
      exampleJa: 'それには微妙な注意点がある。',
    },
  })
  expect(canAbort(state.display())).toBe(false)
  expect(state.display()).toMatchObject({
    activeInspectionId: job.cardId,
    explanations: [
      {
        id: job.cardId,
        scope: 'phrase',
        status: 'ready',
        studyItemId,
        canonical: 'subtle caveat',
      },
    ],
  })

  state.selectInspection(capture.id, null)
  expect(state.display()).toMatchObject({ activeInspectionId: null })
  expect(state.beginExplain(capture.id, 's2', 'SUBTLE CAVEAT')).toBeUndefined()
  expect(state.display()).toMatchObject({
    activeInspectionId: job.cardId,
    explanations: [{ id: job.cardId }],
  })

  state.removeExplanation({ studyItemId })
  expect(state.display()).toMatchObject({ activeInspectionId: null, explanations: [] })

  const pendingExplain = state.beginExplain(capture.id, 's1')
  if (!pendingExplain) throw new Error('Expected second explain job')
  expect(pendingExplain.scope).toBe('sentence')
  expect(state.display()).toMatchObject({ activeInspectionId: pendingExplain.cardId })
  expect(state.abort(capture.id)).toBe(true)
  expect(pendingExplain.signal.aborted).toBe(true)
  expect(state.display()).toMatchObject({
    kind: 'done',
    activeInspectionId: null,
    explanations: [],
  })

  state.setMode(capture.id, 'translate')
  expect(state.display()).toMatchObject({ mode: 'translate' })
})
