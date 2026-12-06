import { joinLines, type SourceDocument } from './segment'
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
  return {
    sentences,
    translation: joinLines(document.lines, ({ id }) => sentences[id]?.trim() ?? ''),
    untagged: false,
  }
}
