import type { Direction } from './session'
import { joinText, lineSeparator, type LineBreak, type SourceDocument } from './segment'
export type ParsedOutput = {
  direction: Direction | null
  sentences: Record<string, string>
  translation: string
  untagged: boolean
}

export const emptyOutput: ParsedOutput = {
  direction: null,
  sentences: {},
  translation: '',
  untagged: false,
}
const tagged = /^\[s(\d+)(?:\s*[-–]\s*s?(\d+))?\]\s?(.*)$/
const unfinishedTag = /^\[[^\]]*$/
const breakRank = { start: 0, newline: 1, blank: 2 } satisfies Record<LineBreak, number>

function assemble(document: SourceDocument, sentences: Record<string, string>) {
  let out = ''
  let breakSinceLastText: LineBreak = 'start'
  for (const line of document.lines) {
    if (breakRank[line.before] > breakRank[breakSinceLastText]) breakSinceLastText = line.before
    const text = line.sentences
      .map(({ id }) => sentences[id]?.trim() ?? '')
      .filter(Boolean)
      .reduce((text, part) => (text ? joinText(text, part) : part), '')
    if (!text) continue
    out += (out ? lineSeparator[breakSinceLastText] : '') + text
    breakSinceLastText = 'start'
  }
  return out
}

// The caller retains accumulated text. Incomplete protocol lines stay hidden until unambiguous.
// Models drift from the contract: the header loses its inner ">", or the ids go missing altogether.
export function parseOutput(
  raw: string,
  complete: boolean,
  document: SourceDocument,
): ParsedOutput {
  let text = raw.replace(/\r\n/g, '\n')
  let direction: Direction | null = null
  if (text.startsWith('<<refused>>')) return emptyOutput
  if (text === '<' || text.startsWith('<<')) {
    const end = text.indexOf('\n')
    if (end < 0 && !complete) return emptyOutput
    const line = end < 0 ? text : text.slice(0, end)
    const header = /^<<([\w-]+)>([\w-]+)>>\s*$/.exec(line)
    if (header?.[1] && header[2]) direction = { source: header[1], target: header[2] }
    if (header || /^<<.*>>\s*$/.test(line)) text = end < 0 ? '' : text.slice(end + 1)
  }
  const lines = text.split('\n')
  if (!complete && unfinishedTag.test(lines[lines.length - 1] ?? '')) lines.pop()
  const sentences: Record<string, string> = {}
  const loose: string[] = []
  let current: string | null = null
  for (const line of lines.map((l) => l.trimEnd())) {
    const match = tagged.exec(line.trimStart())
    if (match?.[1]) {
      const first = Number(match[1])
      const last = match[2] ? Number(match[2]) : first
      current = `s${first}`
      sentences[current] = match[3] ?? ''
      for (let n = first + 1; n <= last; n++) sentences[`s${n}`] = ''
    } else if (current && line.trim()) sentences[current] += '\n' + line.trim()
    else if (!current) loose.push(line)
  }
  if (current === null) {
    const translation = loose.join('\n').trim()
    return { direction, sentences, translation, untagged: Boolean(translation) }
  }
  return { direction, sentences, translation: assemble(document, sentences), untagged: false }
}
