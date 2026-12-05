import { describe, expect, it } from 'vitest'
import { hasBulletLines, parseOutput } from '../src/shared/parser'
import { parseSSE, type SSEState } from '../src/shared/sse'
import { buildPrompt, decideDirection, guessDirection, inputKind } from '../src/shared/prompts'
import { defaultSettings } from '../src/shared/settings'
import { loadSettings } from '../src/shared/settings-schema'
import { initialSession, sessionReducer } from '../src/shared/session'

describe('output protocol', () => {
  const raw = '<<en>ja>>\nこんにちは\n---\n- あいさつです\n- 自然な表現です'
  it('is correct at every split including UTF-8 byte boundaries', () => {
    const bytes = new TextEncoder().encode(raw)
    for (let split = 0; split <= bytes.length; split++) {
      const decoder = new TextDecoder()
      const a = decoder.decode(bytes.slice(0, split), { stream: true })
      parseOutput(a)
      const b = a + decoder.decode(bytes.slice(split))
      expect(parseOutput(b)).toEqual({
        direction: { source: 'en', target: 'ja' },
        translation: 'こんにちは',
        explanation: ['あいさつです', '自然な表現です'],
      })
    }
  })
  it('accepts missing headers and explanations', () => {
    expect(parseOutput('hello', true).translation).toBe('hello')
    expect(parseOutput('hello\n---\n- test').explanation).toEqual(['test'])
    expect(parseOutput('<<en>ja>>\n訳文', true).translation).toBe('訳文')
    expect(parseOutput('<<refused>>', true).translation).toBe('')
  })
  it('reads replies the live model actually sent, which drop the divider or mangle the header', () => {
    expect(
      parseOutput(
        '<<en>ja>>\n委員会は決定を延期した。\n\n- 「postponed」は延期です。\n- 「audit」は監査です。',
        true,
      ),
    ).toEqual({
      direction: { source: 'en', target: 'ja' },
      translation: '委員会は決定を延期した。',
      explanation: ['「postponed」は延期です。', '「audit」は監査です。'],
    })
    expect(parseOutput('<<enja>>\nはかない\n- すぐに消える様子。', true)).toEqual({
      direction: null,
      translation: 'はかない',
      explanation: ['すぐに消える様子。'],
    })
    expect(
      parseOutput('<<ja>en>>\nThank you for your hard work.  \n- 労いの表現です。  ', true),
    ).toEqual({
      direction: { source: 'ja', target: 'en' },
      translation: 'Thank you for your hard work.',
      explanation: ['労いの表現です。'],
    })
  })
  it('keeps a translated list in the translation when a divider follows it', () => {
    expect(parseOutput('<<en>ja>>\n- りんご\n- みかん\n---\n- 箇条書きを保ちました', true)).toEqual(
      {
        direction: { source: 'en', target: 'ja' },
        translation: '- りんご\n- みかん',
        explanation: ['箇条書きを保ちました'],
      },
    )
  })
  it('shows the translation while the explanation is still arriving without a divider', () => {
    expect(parseOutput('<<en>ja>>\n訳文です。\n\n- 解説の途中')).toEqual({
      direction: { source: 'en', target: 'ja' },
      translation: '訳文です。',
      explanation: ['解説の途中'],
    })
    expect(parseOutput('<<enja>>')).toEqual({ direction: null, translation: '', explanation: [] })
  })
  it('leaves a translated list whole when the source was a list and the model sent no divider', () => {
    const source = 'Buy:\n- apples\n- oranges'
    expect(hasBulletLines(source)).toBe(true)
    expect(hasBulletLines('no list here - just a dash')).toBe(false)
    expect(
      parseOutput('<<en>ja>>\n買うもの:\n- りんご\n- みかん', true, hasBulletLines(source))
        .translation,
    ).toBe('買うもの:\n- りんご\n- みかん')
  })
  it('hides partial control lines', () => {
    expect(parseOutput('<<en>')).toEqual({ direction: null, translation: '', explanation: [] })
    expect(parseOutput('hello\n--').translation).toBe('hello')
  })
})
it('decides direction only when sufficiently confident', () => {
  expect(decideDirection('こんにちは', defaultSettings, { language: 'ja', confidence: 1 })).toEqual(
    { source: 'ja', target: 'en' },
  )
  expect(decideDirection('hello', defaultSettings, { language: 'en', confidence: 0.9 })).toEqual({
    source: 'en',
    target: 'ja',
  })
  expect(decideDirection('hi', defaultSettings, { language: 'en', confidence: 1 })).toBeNull()
  expect(decideDirection('hello', defaultSettings, { language: 'en', confidence: 0.89 })).toBeNull()
})
it('guesses a direction for the label from script, then detection, then English', () => {
  expect(guessDirection('ephemeral', defaultSettings, null)).toEqual({ source: 'en', target: 'ja' })
  expect(guessDirection('はい', defaultSettings, null)).toEqual({ source: 'ja', target: 'en' })
  expect(guessDirection('Bonjour', defaultSettings, { language: 'fr', confidence: 0.4 })).toEqual({
    source: 'fr',
    target: 'ja',
  })
})
it('selects prompts by length and direction', () => {
  expect(inputKind('good morning')).toBe('word')
  expect(inputKind('This is a sentence.')).toBe('sentence')
  expect(inputKind('hello '.repeat(100))).toBe('long')
  expect(buildPrompt('こんにちは', defaultSettings, { source: 'ja', target: 'en' }).mode).toBe(
    'writing',
  )
  expect(buildPrompt('hello', defaultSettings, { source: 'en', target: 'ja' }).mode).toBe('reading')
  expect(buildPrompt('hi', defaultSettings, null).mode).toBe('auto')
})
it('validates complete settings and falls back safely', () => {
  expect(loadSettings({ ...defaultSettings, sendKey: 'wrong' })).toEqual(defaultSettings)
  expect(loadSettings({ ...defaultSettings, yourLanguage: '../../secret' })).toEqual(
    defaultSettings,
  )
  expect(loadSettings({ ...defaultSettings, appearance: 'dark' }).appearance).toBe('dark')
})
it('reduces sessions, ignores stale generations and terminal events', () => {
  const requesting = sessionReducer(initialSession, {
    kind: 'input',
    generation: 2,
    source: 'hello',
    truncated: false,
  })
  expect(sessionReducer(requesting, { kind: 'text', generation: 1, text: 'old' })).toEqual(
    requesting,
  )
  const streaming = sessionReducer(requesting, { kind: 'text', generation: 2, text: 'new' })
  expect(streaming.kind).toBe('streaming')
  const aborted = sessionReducer(streaming, { kind: 'abort', generation: 2 })
  expect(aborted.kind).toBe('aborted')
  const done = {
    kind: 'done',
    generation: 2,
    lookup: false,
    direction: { source: 'en', target: 'ja' },
  } satisfies Parameters<typeof sessionReducer>[1]
  expect(sessionReducer(aborted, done)).toBe(aborted)
  const error = sessionReducer(requesting, {
    kind: 'error',
    generation: 2,
    message: 'offline',
    retryable: true,
    missingKeys: false,
  })
  expect(error).toMatchObject({ kind: 'error', source: 'hello', retryable: true })
  expect(sessionReducer(streaming, done).kind).toBe('done')
})
it('parses SSE split at every character with comments, CRLF and multiline data', () => {
  const raw = ': ping\r\ndata: {"text":"あ"}\r\n\r\ndata: a\ndata: b\n\ndata: [DONE]\n\n'
  for (let split = 0; split <= raw.length; split++) {
    let state: SSEState = { buffer: '', data: [] }
    const a = parseSSE(state, raw.slice(0, split))
    state = a.state
    const b = parseSSE(state, raw.slice(split))
    expect([...a.messages, ...b.messages]).toEqual(['{"text":"あ"}', 'a\nb', '[DONE]'])
  }
})
it('aborts capture before text is available and drops its delayed response', () => {
  const capturing = sessionReducer(initialSession, { kind: 'capture', generation: 1 })
  const aborted = sessionReducer(capturing, { kind: 'abort', generation: 1 })
  expect(aborted.kind).toBe('capture-aborted')
  expect(
    sessionReducer(aborted, { kind: 'input', generation: 1, source: 'stale', truncated: false }),
  ).toBe(aborted)
  const next = sessionReducer(aborted, { kind: 'capture', generation: 2 })
  expect(
    sessionReducer(next, { kind: 'input', generation: 1, source: 'stale', truncated: false }),
  ).toEqual(next)
})
