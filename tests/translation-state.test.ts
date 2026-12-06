import { expect, it } from 'vitest'
import { TranslationState } from '../src/main/translation-state'
import type { AppEvent } from '../src/shared/ipc'
import { directionFromText } from '../src/shared/prompts'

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
    display: { kind: 'streaming', output: { translation: '' } },
  })
  const beforeVisible = events.length
  state.update(request, { kind: 'text', text: ']' })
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
  state.update(request, { kind: 'done' })
  expect(events.at(-1)).toMatchObject({
    kind: 'translation',
    display: { kind: 'done', output: { translation: '訳' + '文'.repeat(100) + 'です' } },
  })
})

it('keeps the completed translation, which can no longer be aborted', () => {
  const state = new TranslationState(() => {})
  const request = state.begin({ ...input, source: 'test' })
  state.update(request, { kind: 'text', text: '[s1] テスト' })
  state.update(request, { kind: 'done' })
  const done = state.display()
  expect(done).toMatchObject({ kind: 'done', output: { sentences: { s1: 'テスト' } } })
  expect(state.abort(request.id)).toBe(false)
  expect(state.display()).toBe(done)
  expect(state.completeOutput()?.translation).toBe('テスト')
})
