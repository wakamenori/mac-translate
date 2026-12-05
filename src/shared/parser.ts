import type { Direction } from './session'
export type ParsedOutput = {
  direction: Direction | null
  translation: string
  explanation: string[]
}

const bullet = /^[-*・]\s+/
const bullets = (lines: string[]) =>
  lines
    .map((line) => line.trim())
    .filter((line) => bullet.test(line))
    .map((line) => line.replace(bullet, ''))

// The caller retains accumulated text. Incomplete protocol lines stay hidden until unambiguous.
// Models drift from the contract: the divider goes missing and the header loses its inner ">".
// A "---" line wins when present. Otherwise the explanation starts at the first bullet line after the translation.
// When the source text itself contains bullet lines, a bullet in the reply may be translated content, so only "---" splits.
export const hasBulletLines = (source: string) =>
  source.split('\n').some((line) => bullet.test(line.trim()))
export function parseOutput(raw: string, complete = false, sourceHasBullets = false): ParsedOutput {
  let text = raw.replace(/\r\n/g, '\n')
  let direction: Direction | null = null
  if (text.startsWith('<<refused>>')) return { direction, translation: '', explanation: [] }
  if (text === '<' || text.startsWith('<<')) {
    const end = text.indexOf('\n')
    if (end < 0 && !complete) return { direction, translation: '', explanation: [] }
    const line = end < 0 ? text : text.slice(0, end)
    const header = /^<<([\w-]+)>([\w-]+)>>\s*$/.exec(line)
    if (header?.[1] && header[2]) direction = { source: header[1], target: header[2] }
    if (header || /^<<.*>>\s*$/.test(line)) text = end < 0 ? '' : text.slice(end + 1)
  }
  if (!complete) text = text.replace(/\n-{1,3}[ \t]*$/, '')
  const lines = text.split('\n').map((line) => line.trimEnd())
  const divider = lines.findIndex((line) => line === '---')
  if (divider >= 0)
    return {
      direction,
      translation: lines.slice(0, divider).join('\n').trim(),
      explanation: bullets(lines.slice(divider + 1)),
    }
  const firstText = lines.findIndex((line) => line.trim() !== '')
  const firstBullet = lines.findIndex((line, index) => index > firstText && bullet.test(line))
  const firstLine = lines[firstText]
  if (sourceHasBullets || firstLine === undefined || firstBullet < 0 || bullet.test(firstLine))
    return { direction, translation: lines.join('\n').trim(), explanation: [] }
  return {
    direction,
    translation: lines.slice(0, firstBullet).join('\n').trim(),
    explanation: bullets(lines.slice(firstBullet)),
  }
}
