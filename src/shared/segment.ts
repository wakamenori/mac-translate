export type Sentence = { id: string; text: string }
export type LineBreak = 'start' | 'newline' | 'blank'
export type SourceLine = { before: LineBreak; sentences: Sentence[] }
export type SourceDocument = { lines: SourceLine[] }

const listItem = /^\s*([-*・•]|\d+[.)])\s+/
const sentenceEnd = /[.!?。！？:：]["'”’）)]*\s*$/
const cjk = /[　-ヿ㐀-鿿가-힯＀-￯]/
const lowercaseLatin = /^(?=\p{Script=Latin})\p{Lowercase_Letter}/u

const hasCjkBoundary = (before: string, after: string) =>
  cjk.test(before.slice(-1)) && cjk.test(after[0] ?? '')
export const glue = (before: string, after: string) => (hasCjkBoundary(before, after) ? '' : ' ')
export const joinText = (before: string, after: string) => before + glue(before, after) + after

const isHardWrapped = (previous: string, line: string) =>
  !listItem.test(line) &&
  !sentenceEnd.test(previous) &&
  (lowercaseLatin.test(line) ||
    (hasCjkBoundary(previous, line) && Array.from(previous).length >= 20))

function sourceLines(text: string) {
  const lines: { before: LineBreak; text: string }[] = []
  let previousLine = ''
  let blank = false
  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim()
    if (!line) {
      blank = lines.length > 0
      continue
    }
    const previous = lines.at(-1)
    if (previous && !blank && isHardWrapped(previousLine, line))
      previous.text = joinText(previous.text, line)
    else lines.push({ before: !previous ? 'start' : blank ? 'blank' : 'newline', text: line })
    previousLine = line
    blank = false
  }
  return lines
}

export function segmentDocument(text: string): SourceDocument {
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'sentence' })
  let n = 0
  return {
    lines: sourceLines(text).map(({ before, text }) => ({
      before,
      sentences: Array.from(segmenter.segment(text), (part) => part.segment.trim())
        .filter(Boolean)
        .map((sentence) => ({ id: `s${++n}`, text: sentence })),
    })),
  }
}

export const lineSeparator = { start: '', newline: '\n', blank: '\n\n' } satisfies Record<
  LineBreak,
  string
>

export function taggedInput(document: SourceDocument) {
  return document.lines
    .map(
      ({ before, sentences }) =>
        lineSeparator[before] + sentences.map((s) => `[${s.id}] ${s.text}`).join('\n'),
    )
    .join('')
}
