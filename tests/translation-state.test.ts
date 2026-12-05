import { expect, it } from 'vitest'
import { TranslationState } from '../src/main/translation-state'
import type { AppEvent } from '../src/shared/ipc'

const input = { kind: 'input', source: 'A sentence.', truncated: false } as const
const direction = { source: 'en', target: 'ja' }

it('publishes input before async work and cancels only the targeted generation', () => {
  const events: AppEvent[] = []
  const state = new TranslationState((event) => events.push(event))
  const capture = state.begin({ kind: 'capture' })
  const request = state.begin(input)
  expect(events.at(-1)).toMatchObject({
    kind: 'translation',
    display: { kind: 'requesting', source: input.source },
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
  state.update(request, { kind: 'text', text: '<<en>' })
  expect(events.at(-1)).toMatchObject({
    kind: 'translation',
    display: { kind: 'streaming', output: { translation: '' } },
  })
  const beforeVisible = events.length
  state.update(request, { kind: 'text', text: 'ja>>\n' })
  for (let i = 0; i < 100; i++) state.update(request, { kind: 'text', text: ' ' })
  expect(events).toHaveLength(beforeVisible)
  state.update(request, { kind: 'text', text: '訳' })
  expect(events.at(-1)).toMatchObject({
    kind: 'translation',
    display: { output: { translation: '訳' } },
  })
  const first = events.length
  const firstRevision = state.display().revision
  for (let i = 0; i < 100; i++) state.update(request, { kind: 'text', text: '文' })
  expect(events.slice(first)).toEqual([{ kind: 'translationPending', revision: firstRevision + 1 }])
  const display = state.display()
  expect(display).toMatchObject({ output: { translation: '訳' + '文'.repeat(100) } })
  expect(display).not.toHaveProperty('raw')
  state.update(request, { kind: 'text', text: 'です' })
  expect(events.at(-1)).toEqual({ kind: 'translationPending', revision: display.revision + 1 })
  state.update(request, { kind: 'done', lookup: false, direction })
  expect(events.at(-1)).toMatchObject({
    kind: 'translation',
    display: { kind: 'done', output: { translation: '訳' + '文'.repeat(100) + 'です' } },
  })
})

it('keeps the completed translation after cancelling its dictionary lookup', () => {
  const state = new TranslationState(() => {})
  const request = state.begin({ ...input, source: 'test' })
  state.update(request, { kind: 'text', text: 'テスト' })
  state.update(request, { kind: 'done', lookup: true, direction })
  expect(state.display()).toMatchObject({ kind: 'done', dictionary: { kind: 'loading' } })
  expect(state.abort(request.id)).toBe(true)
  const aborted = state.display()
  state.update(request, { kind: 'dictionary', result: { kind: 'failed', message: 'Late' } })
  expect(state.display()).toBe(aborted)
  expect(aborted).toMatchObject({
    kind: 'done',
    output: { translation: 'テスト' },
    dictionary: { kind: 'idle' },
  })
  expect(state.completeOutput()?.translation).toBe('テスト')
})
