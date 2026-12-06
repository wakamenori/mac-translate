import { describe, expect, it } from 'vitest'
import { emptyOutput, parseOutput } from '../src/shared/parser'
import { segmentDocument, taggedInput } from '../src/shared/segment'
import { parseSSE, type SSEState } from '../src/shared/sse'
import {
  buildPrompt,
  buildSentencePrompt,
  decideDirection,
  fallbackDirection,
} from '../src/shared/prompts'
import { defaultSettings } from '../src/shared/settings'
import { loadSettings } from '../src/shared/settings-schema'
import { initialSession, sessionReducer } from '../src/shared/session'

const lines = (text: string) =>
  segmentDocument(text).lines.map(({ before, sentences }) => [before, sentences.map((s) => s.text)])

describe('sentence segmentation', () => {
  it('splits lines and sentences and numbers them in reading order', () => {
    expect(segmentDocument('One. Two?\n\nThree!').lines).toEqual([
      {
        before: 'start',
        sentences: [
          { id: 's1', text: 'One.' },
          { id: 's2', text: 'Two?' },
        ],
      },
      { before: 'blank', sentences: [{ id: 's3', text: 'Three!' }] },
    ])
    expect(segmentDocument('今日は晴れ。明日は雨。').lines[0]?.sentences).toHaveLength(2)
  })
  it('joins a break that falls mid-sentence, as hard-wrapped text has', () => {
    expect(lines('The meeting was\nmoved to Friday.')).toEqual([
      ['start', ['The meeting was moved to Friday.']],
    ])
    expect(lines('会議は\n金曜に移った。')).toEqual([['start', ['会議は金曜に移った。']]])
    expect(lines('- a long item that\n  wraps here\n- next')).toEqual([
      ['start', ['- a long item that wraps here']],
      ['newline', ['- next']],
    ])
  })
  it('keeps every other line break apart from a blank line, and collapses runs of blank lines', () => {
    expect(lines('Buy:\n- apples\n- oranges')).toEqual([
      ['start', ['Buy:']],
      ['newline', ['- apples']],
      ['newline', ['- oranges']],
    ])
    expect(lines('Intro line.\nSuppose this. Then that.\n\n\n\nWhere next?')).toEqual([
      ['start', ['Intro line.']],
      ['newline', ['Suppose this.', 'Then that.']],
      ['blank', ['Where next?']],
    ])
    expect(lines('\n\nThe end of\n\nthe line')).toEqual([
      ['start', ['The end of']],
      ['blank', ['the line']],
    ])
  })
  it('tags the input sentence by sentence, keeping blank lines', () => {
    expect(taggedInput(segmentDocument('One. Two.\nThree.\n\nFour.'))).toBe(
      '[s1] One.\n[s2] Two.\n[s3] Three.\n\n[s4] Four.',
    )
  })
})
describe('output protocol', () => {
  const document = segmentDocument('Hello. How are you?\n\nBye.')
  const raw = '<<en>ja>>\n[s1] こんにちは。\n[s2] お元気ですか？\n[s3] さようなら。'
  const expected = {
    direction: { source: 'en', target: 'ja' },
    sentences: { s1: 'こんにちは。', s2: 'お元気ですか？', s3: 'さようなら。' },
    translation: 'こんにちは。お元気ですか？\n\nさようなら。',
    untagged: false,
  }
  it('is correct at every split including UTF-8 byte boundaries', () => {
    const bytes = new TextEncoder().encode(raw)
    for (let split = 0; split <= bytes.length; split++) {
      const decoder = new TextDecoder()
      const a = decoder.decode(bytes.slice(0, split), { stream: true })
      const partial = parseOutput(a, false, document)
      for (const value of Object.values(partial.sentences))
        expect(Object.values(expected.sentences).some((full) => full.startsWith(value))).toBe(true)
      const b = a + decoder.decode(bytes.slice(split))
      expect(parseOutput(b, true, document)).toEqual(expected)
    }
  })
  it('hides an unfinished tag while streaming', () => {
    expect(parseOutput('<<en>ja>>\n[s1] こんにちは。\n[s', false, document).sentences).toEqual({
      s1: 'こんにちは。',
    })
    expect(parseOutput('<<en>', false, document)).toEqual(emptyOutput)
    expect(parseOutput('<<refused>>', true, document)).toEqual(emptyOutput)
  })
  it('joins Latin sentences with spaces and gives merged sentences an empty translation', () => {
    const ja = segmentDocument('今日は晴れ。明日は雨。散歩しよう。')
    expect(
      parseOutput('<<ja>en>>\n[s1-s2] Sunny today, rain tomorrow.\n[s3] Let us walk.', true, ja),
    ).toMatchObject({
      sentences: { s1: 'Sunny today, rain tomorrow.', s2: '', s3: 'Let us walk.' },
      translation: 'Sunny today, rain tomorrow. Let us walk.',
    })
  })
  it('copies the source line breaks into the assembled translation', () => {
    const source = segmentDocument('One.\nTwo.\n\nThree.\nFour.')
    expect(
      parseOutput('<<en>ja>>\n[s1] 一。\n[s2] 二。\n[s3] 三。\n[s4] 四。', true, source)
        .translation,
    ).toBe('一。\n二。\n\n三。\n四。')
    expect(parseOutput('<<en>ja>>\n[s1] 一。\n[s4] 四。', true, source).translation).toBe(
      '一。\n\n四。',
    )
  })
  it('falls back to the whole reply when the model ignores the ids, and tolerates a mangled header', () => {
    expect(parseOutput('<<enja>>\nこんにちは。お元気ですか？', true, document)).toEqual({
      direction: null,
      sentences: {},
      translation: 'こんにちは。お元気ですか？',
      untagged: true,
    })
    expect(parseOutput('[s1] 一行目\n続き', true, document).sentences.s1).toBe('一行目\n続き')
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
  expect(fallbackDirection('ephemeral', defaultSettings, null)).toEqual({
    source: 'en',
    target: 'ja',
  })
  expect(fallbackDirection('はい', defaultSettings, null)).toEqual({ source: 'ja', target: 'en' })
  expect(
    fallbackDirection('Bonjour', defaultSettings, { language: 'fr', confidence: 0.4 }),
  ).toEqual({
    source: 'fr',
    target: 'ja',
  })
})
it('uses the word or prose instructions and asks for one line per sentence id', () => {
  const prompt = buildPrompt('good morning', defaultSettings, { source: 'en', target: 'ja' })
  expect(prompt).toContain('Translate from en into ja.')
  expect(prompt).toContain('[sN]')
  expect(prompt).toContain('Give the single best equivalent')
  expect(buildPrompt('hi', defaultSettings, null)).toContain('Detect the source language.')
  for (const input of ['This is a sentence.', 'hello '.repeat(100)]) {
    expect(buildPrompt(input, defaultSettings, null)).toContain(
      'Use a natural, faithful translation.',
    )
  }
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

describe('sentence retranslation prompt', () => {
  it('names the direction and lists neighbouring pairs before the sentence', () => {
    const prompt = buildSentencePrompt({
      direction: { source: 'ja', target: 'en' },
      text: '金曜の朝までに送りたい。',
      before: [{ source: '下書きを見てほしい。', target: 'Please look at the draft.' }],
      after: [],
    })
    expect(prompt.system).toContain('from ja into en')
    expect(prompt.input).toBe(
      'Before:\n下書きを見てほしい。\n=> Please look at the draft.\n\nTranslate:\n金曜の朝までに送りたい。',
    )
  })
})
