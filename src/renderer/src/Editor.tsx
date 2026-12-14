import { useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { glue, type Line } from '../../shared/segment'
import type { Side } from '../../shared/ipc-requests'
import type { DisplaySentence, TranslationDisplay } from '../../shared/session'
import type { Settings } from '../../shared/settings'
import { languageNames } from './language'

type SendKey = Settings['sendKey']

function sendKeyAction(event: KeyboardEvent, sendKey: SendKey) {
  if (event.nativeEvent.isComposing || event.keyCode === 229) return 'composing'
  if (event.key !== 'Enter') return 'other'
  const sendWithEnter = sendKey === 'enter' && !event.shiftKey && !event.altKey
  const sendWithModifier = sendKey === 'mod-enter' && (event.metaKey || event.ctrlKey)
  return sendWithEnter || sendWithModifier ? 'submit' : 'enter'
}

export function formatSendKey(sendKey: SendKey) {
  return sendKey === 'enter' ? 'Enter' : '⌘↵'
}

function FadeText({ text }: { text: string }) {
  const [segments, setSegments] = useState<{ start: number; end: number; at: number }[]>([])
  const previous = useRef('')
  useLayoutEffect(() => {
    const old = previous.current
    if (text === old) return
    const next = {
      start: text.startsWith(old) ? old.length : 0,
      end: text.length,
      at: performance.now(),
    }
    setSegments((parts) => (text.startsWith(old) ? [...parts, next] : [next]))
    previous.current = text
  }, [text])
  const spans = (start: number, end: number) =>
    segments.flatMap((segment) => {
      const a = Math.max(start, segment.start),
        b = Math.min(end, segment.end)
      return a < b
        ? [
            <span
              className="new-text"
              style={{ animationDelay: `-${Math.min(200, performance.now() - segment.at)}ms` }}
              key={segment.start}
            >
              {text.slice(a, b)}
            </span>,
          ]
        : []
    })
  const nodes = []
  let offset = 0
  for (const match of text.matchAll(/https?:\/\/[^\s<>]+/g)) {
    const start = match.index
    if (start > offset) nodes.push(<span key={offset}>{spans(offset, start)}</span>)
    const url = match[0]
    nodes.push(
      <a
        key={start}
        href={url}
        onClick={(event) => {
          event.preventDefault()
          void window.yakusu.openLink(url).catch(() => console.warn('open-link-failed'))
        }}
      >
        {spans(start, start + url.length)}
      </a>,
    )
    offset = start + url.length
  }
  if (offset < text.length) nodes.push(<span key={offset}>{spans(offset, text.length)}</span>)
  return <>{nodes}</>
}

export function BilingualEditor({
  session,
  busy,
  onCopy,
}: {
  session: Extract<TranslationDisplay, { lines: Line<DisplaySentence>[] }>
  busy: boolean
  onCopy: (side: Side) => void
}) {
  const { lines, columns, direction } = session
  const [hover, setHover] = useState<string | null>(null)
  const sides: Side[] = direction.source === 'en' ? ['source', 'target'] : ['target', 'source']

  const sentenceNode = (sentence: DisplaySentence, side: Side) => {
    const hovered = hover === sentence.id
    const onHover = (on: boolean) =>
      setHover((current) => (on ? sentence.id : current === sentence.id ? null : current))
    const text = sentence[side]
    return {
      text,
      node: (
        <span
          key={sentence.id}
          className="sentence"
          data-hover={hovered || undefined}
          onMouseEnter={() => onHover(true)}
          onMouseLeave={() => onHover(false)}
        >
          {side === 'target' ? <FadeText text={text} /> : text}
        </span>
      ),
    }
  }

  const cell = (line: Line<DisplaySentence>, side: Side) => {
    const parts: (string | ReturnType<typeof sentenceNode>['node'])[] = []
    let previous = ''
    for (const sentence of line.sentences) {
      const { text, node } = sentenceNode(sentence, side)
      if (previous && text) parts.push(glue(previous, text))
      parts.push(node)
      if (text) previous = text
    }
    const pending = busy && side === 'target' && !line.sentences.some((s) => s.target)
    return (
      <div className={`pair-cell ${side}`} lang={direction[side]} key={side}>
        <div className="cell-text">{parts}</div>
        {pending && <span className="pending-line" aria-hidden="true" />}
      </div>
    )
  }

  return (
    <div className="parallel">
      <div className="pair parallel-head">
        {sides.map((side) => (
          <div className="column-head" key={side}>
            <span>{languageNames[direction[side]]}</span>
            <button
              className="column-copy"
              title="この列をコピー"
              disabled={busy || !columns[side]}
              onClick={() => onCopy(side)}
            >
              コピー
            </button>
          </div>
        ))}
      </div>
      {spacedLines(lines).map(({ line, before, empty }) => (
        <div
          className={`pair ${empty || before === 'start' ? '' : `after-${before}`}`}
          key={line.sentences[0]?.id}
        >
          {sides.map((side) => cell(line, side))}
        </div>
      ))}
    </div>
  )
}

const breakRank = { start: 0, newline: 1, blank: 2 } as const

function spacedLines(lines: Line<DisplaySentence>[]) {
  let carried: Line<DisplaySentence>['before'] = 'start'
  let seen = false
  return lines.map((line) => {
    const empty = line.sentences.every((s) => !s.source && !s.target)
    if (empty) {
      if (breakRank[line.before] > breakRank[carried]) carried = line.before
      return { line, before: line.before, empty }
    }
    const before = !seen
      ? 'start'
      : breakRank[carried] > breakRank[line.before]
        ? carried
        : line.before
    seen = true
    carried = 'start'
    return { line, before, empty }
  })
}

export function DraftEditor({
  sendKey,
  onSubmit,
  firstInput,
}: {
  sendKey: SendKey
  onSubmit: (text: string) => void
  firstInput: RefObject<HTMLTextAreaElement | null>
}) {
  const [texts, setTexts] = useState({ en: '', ja: '' })
  const submitLabel = formatSendKey(sendKey)
  const field = (lang: 'en' | 'ja', placeholder: string) => (
    <textarea
      ref={lang === 'en' ? firstInput : undefined}
      onFocus={(event) => {
        firstInput.current = event.currentTarget
      }}
      className="draft-input"
      lang={lang}
      autoFocus={lang === 'en'}
      spellCheck={false}
      value={texts[lang]}
      placeholder={placeholder}
      onChange={(event) => setTexts((current) => ({ ...current, [lang]: event.target.value }))}
      onKeyDown={(event) => {
        if (sendKeyAction(event, sendKey) === 'submit') {
          event.preventDefault()
          if (texts[lang].trim()) onSubmit(texts[lang])
        }
      }}
    />
  )
  return (
    <div className="parallel">
      <div className="pair parallel-head">
        <div className="column-head">
          <span>英語</span>
        </div>
        <div className="column-head">
          <span>日本語</span>
        </div>
      </div>
      <div className="pair">
        {field('en', `English… (${submitLabel} で日本語に)`)}
        {field('ja', `日本語… (${submitLabel} で英語に)`)}
      </div>
    </div>
  )
}
