import { describe, expect, it } from 'vitest'
import { emptyOutput, parseOutput } from '../src/shared/parser'
import { segmentDocument, taggedInput } from '../src/shared/segment'
import { parseSSE, type SSEState } from '../src/shared/sse'
import { buildExplainPrompt, buildPrompt, directionFromText } from '../src/shared/prompts'
import { channels } from '../src/shared/ipc'
import { requestSchemas } from '../src/shared/ipc-requests'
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
    expect(lines('- a long item that\n  wraps here\n- next')).toEqual([
      ['start', ['- a long item that wraps here']],
      ['newline', ['- next']],
    ])
  })
  it('joins CJK text after a line of at least 20 characters', () => {
    const short = '日本語の文章が途中で折り返される例です'
    const long = `${short}が`
    const next = 'ここで続きます。'
    expect(lines(`${long}\n${next}`)).toEqual([['start', [`${long}${next}`]]])
    expect(lines(`${short}\n${next}`)).toEqual([
      ['start', [short]],
      ['newline', [next]],
    ])
    expect(lines(`${long}\n短い続き\n第２章`)).toEqual([
      ['start', [`${long}短い続き`]],
      ['newline', ['第２章']],
    ])
    expect(lines(`${long}\nIntroduction`)).toEqual([
      ['start', [long]],
      ['newline', ['Introduction']],
    ])
  })
  it('keeps headings and breaks after sentence-ending punctuation', () => {
    expect(lines('Introduction\nThe meeting was moved.\nplease take note.')).toEqual([
      ['start', ['Introduction']],
      ['newline', ['The meeting was moved.']],
      ['newline', ['please take note.']],
    ])
    expect(lines('はじめに\n折り返しの例について説明する文章です。\n次の行です。')).toEqual([
      ['start', ['はじめに']],
      ['newline', ['折り返しの例について説明する文章です。']],
      ['newline', ['次の行です。']],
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
  const raw = '[s1] こんにちは。\n[s2] お元気ですか？\n[s3] さようなら。'
  const expected = {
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
    expect(parseOutput('[s1] こんにちは。\n[s', false, document).sentences).toEqual({
      s1: 'こんにちは。',
    })
  })
  it('hides the refusal marker throughout the stream and at completion', () => {
    const refusal = '<<refused>>'
    for (let i = 0; i <= refusal.length; i++) {
      expect(parseOutput(refusal.slice(0, i), false, document)).toEqual(emptyOutput)
    }
    expect(parseOutput(refusal, true, document)).toEqual(emptyOutput)
  })
  it('joins individually tagged English sentences with spaces', () => {
    const ja = segmentDocument('今日は晴れ。明日は雨。散歩しよう。')
    expect(
      parseOutput('[s1] Sunny today.\n[s2] Rain tomorrow.\n[s3] Let us walk.', true, ja),
    ).toMatchObject({
      sentences: { s1: 'Sunny today.', s2: 'Rain tomorrow.', s3: 'Let us walk.' },
      translation: 'Sunny today. Rain tomorrow. Let us walk.',
    })
  })
  it('treats ranges as untagged text', () => {
    const range = '[s1-s10000000] こんにちは。'
    expect(parseOutput(range, true, document)).toEqual({
      sentences: {},
      translation: range,
      untagged: true,
    })
    expect(parseOutput('[s1-s2] こんにちは。\n[s3] さようなら。', true, document)).toEqual({
      sentences: { s3: 'さようなら。' },
      translation: 'さようなら。',
      untagged: false,
    })
  })
  it('copies the source line breaks into the assembled translation', () => {
    const source = segmentDocument('One.\nTwo.\n\nThree.\nFour.')
    expect(
      parseOutput('[s1] 一。\n[s2] 二。\n[s3] 三。\n[s4] 四。', true, source).translation,
    ).toBe('一。\n二。\n\n三。\n四。')
    expect(parseOutput('[s1] 一。\n[s4] 四。', true, source).translation).toBe('一。\n\n四。')
  })
  it('falls back to the whole reply when the model ignores the ids', () => {
    const reply = 'こんにちは。お元気ですか？'
    expect(parseOutput(reply, true, document)).toEqual({
      sentences: {},
      translation: reply,
      untagged: true,
    })
    expect(parseOutput('[s1] 一行目\n続き', true, document).sentences.s1).toBe('一行目\n続き')
  })
  it('treats the old direction header as plain text', () => {
    const reply = '<<en>ja>>\nこんにちは。'
    expect(parseOutput(reply, true, document)).toEqual({
      sentences: {},
      translation: reply,
      untagged: true,
    })
  })
})
it('translates text containing kana or kanji into English', () => {
  for (const input of ['はい', 'ネコ', 'ｶﾅ', '猫', '𠮷', 'Open 設定']) {
    expect(directionFromText(input)).toEqual({ source: 'ja', target: 'en' })
  }
})
it('translates other text into Japanese', () => {
  for (const input of ['hi', 'English text.', '“42!”', 'Bonjour']) {
    expect(directionFromText(input)).toEqual({ source: 'en', target: 'ja' })
  }
})
it('uses the word or prose instructions and asks for one line per sentence id', () => {
  const prompt = buildPrompt('good morning', { source: 'en', target: 'ja' })
  expect(prompt).toContain('Translate from en into ja.')
  expect(prompt).toContain('exactly one "[sN] translation" line per source sentence')
  expect(prompt).toContain('Give the single best equivalent')
  expect(prompt).not.toContain('<<source>target>>')
  expect(prompt).not.toContain('[sN-sM]')
  for (const input of ['This is a sentence.', 'hello '.repeat(100)]) {
    expect(buildPrompt(input, { source: 'en', target: 'ja' })).toContain(
      'Use a natural, faithful translation.',
    )
  }
})
it('validates complete settings and falls back safely', () => {
  expect(loadSettings({ ...defaultSettings, sendKey: 'wrong' })).toEqual(defaultSettings)
  expect(loadSettings({ ...defaultSettings, appearance: 'dark' }).appearance).toBe('dark')
})
it('reduces sessions, ignores stale generations and terminal events', () => {
  const requesting = sessionReducer(initialSession, {
    kind: 'input',
    generation: 2,
    source: 'hello',
    direction: { source: 'en', target: 'ja' },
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
  } satisfies Parameters<typeof sessionReducer>[1]
  expect(sessionReducer(aborted, done)).toBe(aborted)
  const error = sessionReducer(requesting, {
    kind: 'error',
    generation: 2,
    message: 'offline',
    action: 'retry',
  })
  expect(error).toMatchObject({ kind: 'error', source: 'hello', action: 'retry' })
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
  const input = {
    kind: 'input',
    generation: 1,
    source: 'stale',
    direction: { source: 'en', target: 'ja' },
    truncated: false,
  } satisfies Parameters<typeof sessionReducer>[1]
  const capturing = sessionReducer(initialSession, { kind: 'capture', generation: 1 })
  const aborted = sessionReducer(capturing, { kind: 'abort', generation: 1 })
  expect(aborted.kind).toBe('capture-aborted')
  expect(sessionReducer(aborted, input)).toBe(aborted)
  const next = sessionReducer(aborted, { kind: 'capture', generation: 2 })
  expect(sessionReducer(next, input)).toEqual(next)
})

it('validates copy side and reading mode IPC requests', () => {
  expect(requestSchemas[channels.copy].parse('target')).toBe('target')
  expect(requestSchemas[channels.copy].safeParse('text from the renderer').success).toBe(false)
  expect(
    requestSchemas[channels.explain].parse({
      generation: 1,
      sentenceId: 's2',
      selection: '  subtle caveat  ',
    }),
  ).toEqual({
    generation: 1,
    sentenceId: 's2',
    selection: 'subtle caveat',
  })
  expect(
    requestSchemas[channels.explain].safeParse({
      generation: 1,
      sentenceId: 's2',
      selection: '   ',
    }).success,
  ).toBe(false)
  expect(requestSchemas[channels.mode].parse({ generation: 1, mode: 'read' })).toEqual({
    generation: 1,
    mode: 'read',
  })
  expect(requestSchemas[channels.inspect].parse('e1')).toBe('e1')
  expect(requestSchemas[channels.inspect].parse(null)).toBeNull()
  expect(requestSchemas[channels.inspect].safeParse('').success).toBe(false)
})

it('builds distinct rich explanation prompts for phrase selections and full sentences', () => {
  const phrase = buildExplainPrompt({
    scope: 'phrase',
    direction: { source: 'en', target: 'ja' },
    selection: 'at the expense of',
    sentence: 'Speed came at the expense of clarity.',
    sentenceTranslation: '明快さを犠牲にして速度が優先された。',
    before: ['We shipped early.'],
    after: [],
  })
  expect(phrase.system).toContain('[meaning]')
  expect(phrase.system).toContain('[nuance]')
  expect(phrase.system).toContain('[pattern]')
  expect(phrase.system).toContain('[example_en]')
  expect(phrase.system).toContain('vocabulary | idiom | syntax')
  expect(phrase.input).toContain('Selected part:\nat the expense of')
  expect(phrase.input).toContain('Context before:\nWe shipped early.')

  const full = buildExplainPrompt({
    scope: 'sentence',
    direction: { source: 'en', target: 'ja' },
    selection: 'Speed came at the expense of clarity.',
    sentence: 'Speed came at the expense of clarity.',
    sentenceTranslation: '',
    before: [],
    after: [],
  })
  expect(full.system).toContain('[item]')
  expect(full.system).toContain('[syntax]')
  expect(full.system).toContain('idiom | vocabulary | syntax')
  expect(full.input).not.toContain('Selected part:')
})
