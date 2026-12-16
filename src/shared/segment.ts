type Sentence = { id: string; text: string }
type LineBreak = 'start' | 'newline' | 'blank'
export type Line<T> = { before: LineBreak; sentences: T[] }
export type SourceDocument = { lines: Line<Sentence>[] }
export const documentCharacterLimit = 10_000

export function limitDocument(text: string) {
  if (text.length <= documentCharacterLimit) return text
  return Array.from(text).slice(0, documentCharacterLimit).join('')
}

const listItem = /^\s*([-*・•]|\d+[.)])\s+/
const sentenceEnd = /[.!?。！？:：]["'”’）)]*\s*$/
const cjk = /[　-ヿ㐀-鿿가-힯＀-￯]/
const lowercaseLatin = /^(?=\p{Script=Latin})\p{Lowercase_Letter}/u

const hasCjkBoundary = (before: string, after: string) =>
  cjk.test(before.slice(-1)) && cjk.test(after[0] ?? '')
export const glue = (before: string, after: string): string =>
  hasCjkBoundary(before, after) ? '' : ' '

function joinParts(parts: string[], separator = glue) {
  let text = ''
  for (const part of parts) {
    if (part) text += (text ? separator(text, part) : '') + part
  }
  return text
}

const isHardWrapped = (previous: string, line: string) =>
  !listItem.test(line) &&
  !sentenceEnd.test(previous) &&
  (lowercaseLatin.test(line) ||
    (hasCjkBoundary(previous, line) && Array.from(previous).length >= 20))

function sourceLines(text: string) {
  const lines: { before: LineBreak; parts: string[] }[] = []
  let previousLine = ''
  let blank = false
  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim()
    if (!line) {
      blank = lines.length > 0
      continue
    }
    const previous = lines.at(-1)
    if (previous && !blank && isHardWrapped(previousLine, line)) previous.parts.push(line)
    else lines.push({ before: !previous ? 'start' : blank ? 'blank' : 'newline', parts: [line] })
    previousLine = line
    blank = false
  }
  return lines
}

export function segmentDocument(text: string): SourceDocument {
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'sentence' })
  let n = 0
  return {
    lines: sourceLines(text).map(({ before, parts }) => ({
      before,
      sentences: Array.from(segmenter.segment(joinParts(parts)), (part) => part.segment.trim())
        .filter(Boolean)
        .map((sentence) => ({ id: `s${++n}`, text: sentence })),
    })),
  }
}

const lineSeparator = { start: '', newline: '\n', blank: '\n\n' } satisfies Record<
  LineBreak,
  string
>

export function joinLines<T>(lines: Line<T>[], text: (sentence: T) => string, separator = glue) {
  let joined = ''
  let pending = ''
  for (const line of lines) {
    const between = lineSeparator[line.before]
    if (between.length > pending.length) pending = between
    const part = joinParts(line.sentences.map(text), separator)
    if (!part) continue
    joined += (joined ? pending : '') + part
    pending = ''
  }
  return joined
}

export function taggedInput(document: SourceDocument) {
  return joinLines(
    document.lines,
    ({ id, text }) => `[${id}] ${text}`,
    () => '\n',
  )
}
