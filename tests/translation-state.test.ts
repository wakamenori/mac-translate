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

function translated(emit: (event: AppEvent) => void = () => {}) {
  const state = new TranslationState(emit)
  const { id: generation, signal } = state.begin({ ...input, source: 'One.\nTwo.\n\nThree.' })
  const request = { id: generation, signal }
  state.update(request, { kind: 'text', text: '[s1] 一。\n[s2] 二。\n[s3] 三。' })
  state.update(request, { kind: 'done' })
  return { state, generation }
}

it('publishes reverse edits with context from the committed document and undoes the applied pair', () => {
  const events: AppEvent[] = []
  const { state, generation } = translated((event) => events.push(event))
  const sentenceId = 's2'
  const request = state.edit({ generation, sentenceId, side: 'target', text: ' 二つ。 ' })
  expect(request).toMatchObject({
    direction: { source: 'ja', target: 'en' },
    text: '二つ。',
    before: [{ source: '一。', target: 'One.' }],
    after: [{ source: '三。', target: 'Three.' }],
  })
  if (!request) throw new Error('Expected a retranslation')
  expect(state.edit({ generation, sentenceId, side: 'target', text: '重複' })).toBeUndefined()
  expect(events.at(-1)).toMatchObject({
    kind: 'translation',
    display: { columns: { source: 'One.\nTwo.\n\nThree.', target: '一。\n二。\n\n三。' } },
  })
  state.update(request, { kind: 'sentence-text', sentenceId, text: 'Two' })
  expect(events.at(-1)).toMatchObject({
    kind: 'translation',
    display: {
      lines: [
        expect.anything(),
        {
          sentences: [
            { id: sentenceId, work: { kind: 'translating', side: 'source', text: 'Two' } },
          ],
        },
        expect.anything(),
      ],
    },
  })
  state.update(request, { kind: 'sentence-text', sentenceId, text: ' items.' })
  state.update(request, { kind: 'apply', sentenceId, refusedMessage: 'refused' })
  expect(events.at(-1)).toMatchObject({
    kind: 'translation',
    display: {
      columns: { source: 'One.\nTwo items.\n\nThree.', target: '一。\n二つ。\n\n三。' },
      lines: [
        expect.anything(),
        { sentences: [{ id: sentenceId, undoSide: 'source' }] },
        expect.anything(),
      ],
    },
  })
  expect(
    state.edit({ generation, sentenceId: 's3', side: 'source', text: 'Third.' })?.before,
  ).toEqual([
    { source: 'One.', target: '一。' },
    { source: 'Two items.', target: '二つ。' },
  ])
  state.undo({ generation, sentenceId })
  expect(state.display()).toMatchObject({
    columns: { source: 'One.\nTwo.\n\nThree.', target: '一。\n二。\n\n三。' },
  })
})

it('removes an emptied sentence from both copied columns and keeps its undo', () => {
  const { state, generation } = translated()
  const sentenceId = 's2'
  expect(state.edit({ generation, sentenceId, side: 'source', text: '  ' })).toBeUndefined()
  expect(state.display()).toMatchObject({
    columns: { source: 'One.\n\nThree.', target: '一。\n\n三。' },
    lines: [
      expect.anything(),
      { sentences: [{ id: sentenceId, source: '', target: '', undoSide: 'target' }] },
      expect.anything(),
    ],
  })
  state.undo({ generation, sentenceId })
  expect(state.display()).toMatchObject({
    columns: { source: 'One.\nTwo.\n\nThree.', target: '一。\n二。\n\n三。' },
  })
})

it('keeps failed edits out of the copied text and publishes their errors', () => {
  const { state, generation } = translated()
  const sentenceId = 's1'
  const request = state.edit({ generation, sentenceId, side: 'source', text: 'First.' })
  if (!request) throw new Error('Expected a retranslation')
  state.update(request, { kind: 'sentence-text', sentenceId, text: '<<refused>>' })
  state.update(request, { kind: 'apply', sentenceId, refusedMessage: 'Cannot translate' })
  expect(state.editFailed(sentenceId)).toBe(true)
  expect(state.display()).toMatchObject({
    columns: { source: 'One.\nTwo.\n\nThree.', target: '一。\n二。\n\n三。' },
    lines: [
      { sentences: [{ id: sentenceId, work: { kind: 'error', message: 'Cannot translate' } }] },
      expect.anything(),
      expect.anything(),
    ],
  })
  expect(state.edit({ generation, sentenceId, side: 'source', text: 'First one.' })).toBeDefined()
  expect(state.editFailed(sentenceId)).toBe(false)
})

it('aborts every retranslation in the generation and ignores late chunks after a retry', () => {
  const { state, generation } = translated()
  const sentenceId = 's1'
  const request = state.edit({ generation, sentenceId, side: 'source', text: 'First.' })
  const another = state.edit({ generation, sentenceId: 's2', side: 'source', text: 'Second.' })
  if (!request || !another) throw new Error('Expected two retranslations')
  expect(canAbort(state.display())).toBe(true)
  expect(state.abort(generation - 1)).toBe(false)
  expect(state.abort(generation)).toBe(true)
  expect(request.signal.aborted).toBe(true)
  expect(another.signal.aborted).toBe(true)
  expect(canAbort(state.display())).toBe(false)
  const retry = state.edit({ generation, sentenceId, side: 'source', text: 'First again.' })
  if (!retry) throw new Error('Expected a retry')
  expect(retry.signal.aborted).toBe(false)
  expect(state.restoresCancelledDraft(request)).toBe(false)
  expect(state.restoresCancelledDraft(another)).toBe(true)
  const pending = state.display()
  state.update(request, { kind: 'sentence-text', sentenceId, text: 'old' })
  state.update(request, { kind: 'apply', sentenceId, refusedMessage: 'refused' })
  expect(state.display()).toBe(pending)
})

it('drops stale sentence requests and aborts a waiting edit when a new session starts', () => {
  const { state, generation } = translated()
  const sentenceId = 's1'
  const request = state.edit({ generation, sentenceId, side: 'source', text: 'First.' })
  if (!request) throw new Error('Expected a retranslation')
  const next = state.begin(input)
  expect(request.signal.aborted).toBe(true)
  state.update(next, { kind: 'text', text: '[s1] 新しい。' })
  state.update(next, { kind: 'done' })
  const display = state.display()
  expect(state.edit({ generation, sentenceId, side: 'source', text: '' })).toBeUndefined()
  state.undo({ generation, sentenceId })
  state.update(request, { kind: 'apply', sentenceId, refusedMessage: 'refused' })
  expect(state.display()).toBe(display)
  expect(display).toMatchObject({ columns: { source: 'A sentence.', target: '新しい。' } })
})

it('keeps a cancelled draft away from a sentence deleted or undone after the abort', () => {
  const { state, generation } = translated()
  const sentenceId = 's1'
  const first = state.edit({ generation, sentenceId, side: 'source', text: 'First.' })
  if (!first) throw new Error('Expected a retranslation')
  state.update(first, { kind: 'sentence-text', sentenceId, text: '一つ目。' })
  state.update(first, { kind: 'apply', sentenceId, refusedMessage: 'refused' })
  const cancelled = state.edit({ generation, sentenceId, side: 'source', text: 'First again.' })
  if (!cancelled) throw new Error('Expected a second retranslation')
  expect(state.abort(generation)).toBe(true)
  expect(state.restoresCancelledDraft(cancelled)).toBe(true)
  state.undo({ generation, sentenceId })
  expect(state.restoresCancelledDraft(cancelled)).toBe(false)

  const other = state.edit({ generation, sentenceId: 's2', side: 'source', text: 'Second.' })
  if (!other) throw new Error('Expected a retranslation of s2')
  expect(state.abort(generation)).toBe(true)
  expect(state.edit({ generation, sentenceId: 's2', side: 'source', text: '' })).toBeUndefined()
  expect(state.restoresCancelledDraft(other)).toBe(false)
})
