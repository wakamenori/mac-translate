import { joinText, lineSeparator, type LineBreak, type SourceDocument } from './segment'
export type ParsedOutput = {
  sentences: Record<string, string>
  translation: string
  untagged: boolean
}

export const emptyOutput: ParsedOutput = {
  sentences: {},
  translation: '',
  untagged: false,
}
const tagged = /^\[s(\d+)\]\s?(.*)$/
const unfinishedTag = /^\[[^\]]*$/
const refusal = '<<refused>>'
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

export function parseOutput(
  raw: string,
  complete: boolean,
  document: SourceDocument,
): ParsedOutput {
  const content = raw.trimStart()
  if (content.startsWith(refusal) || (!complete && refusal.startsWith(content))) return emptyOutput
  const lines = raw.replace(/\r\n/g, '\n').split('\n')
  if (!complete && unfinishedTag.test(lines[lines.length - 1] ?? '')) lines.pop()
  const sentences: Record<string, string> = {}
  const untaggedLines: string[] = []
  let current: string | null = null
  for (const line of lines.map((l) => l.trimEnd())) {
    const match = tagged.exec(line.trimStart())
    if (match?.[1]) {
      current = `s${match[1]}`
      sentences[current] = match[2] ?? ''
    } else if (current && line.trim()) sentences[current] += '\n' + line.trim()
    else if (!current) untaggedLines.push(line)
  }
  if (current === null) {
    const translation = untaggedLines.join('\n').trim()
    return { sentences, translation, untagged: Boolean(translation) }
  }
  return { sentences, translation: assemble(document, sentences), untagged: false }
}
