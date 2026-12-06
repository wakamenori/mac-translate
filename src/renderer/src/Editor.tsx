import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type RefObject,
} from 'react'
import type { ParsedOutput } from '../../shared/parser'
import {
  glue,
  joinText,
  lineSeparator,
  segmentDocument,
  type LineBreak,
} from '../../shared/segment'
import type { Direction } from '../../shared/session'
import type { Settings } from '../../shared/settings'
import { isEnglish, languageName } from './language'

export type Side = 'source' | 'target'
type Pair = Record<Side, string>
type Sentence = Pair & { id: string }
type Line = { before: LineBreak; sentences: Sentence[] }
type Draft = { side: Side; text: string }
type Flight = { request: number; side: Side; text: string; draft: Draft }
type Undo = { pair: Pair; side: Side }
type SendKey = Settings['sendKey']
export type EditorHandle = { text: (side: Side) => string }

const other = { source: 'target', target: 'source' } as const satisfies Record<Side, Side>
const breakRank = { start: 0, newline: 1, blank: 2 } satisfies Record<LineBreak, number>
const stronger = (a: LineBreak | null, b: LineBreak) => (a && breakRank[a] >= breakRank[b] ? a : b)
const without = <T,>(record: Record<string, T>, key: string) => {
  const { [key]: _removed, ...rest } = record
  return rest
}
function sendKeyAction(event: KeyboardEvent, sendKey: SendKey, editor: 'draft' | 'sentence') {
  if (event.nativeEvent.isComposing || event.keyCode === 229) return 'composing'
  if (event.key !== 'Enter') return 'other'
  const sendWithEnter = sendKey === 'enter' && !event.shiftKey && !event.altKey
  const sendWithModifier =
    (sendKey === 'mod-enter' || editor === 'sentence') && (event.metaKey || event.ctrlKey)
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

function baseLines(source: string, output: ParsedOutput): Line[] {
  if (output.untagged)
    return [{ before: 'start', sentences: [{ id: 'all', source, target: output.translation }] }]
  return segmentDocument(source).lines.map((line) => ({
    before: line.before,
    sentences: line.sentences.map((sentence) => ({
      id: sentence.id,
      source: sentence.text,
      target: output.sentences[sentence.id] ?? '',
    })),
  }))
}

function columnText(lines: Line[], side: Side) {
  let out = ''
  let pending: LineBreak | null = null
  for (const line of lines) {
    pending = stronger(pending, line.before)
    const text = line.sentences
      .map((sentence) => sentence[side].trim())
      .filter(Boolean)
      .reduce((joined, part) => (joined ? joinText(joined, part) : part), '')
    if (!text) continue
    out = out ? out + lineSeparator[pending] + text : text
    pending = null
  }
  return out
}

function caretOffset(element: HTMLElement, x: number, y: number) {
  const position = document.caretPositionFromPoint(x, y)
  if (!position || !element.contains(position.offsetNode)) return null
  const range = document.createRange()
  range.setStart(element, 0)
  range.setEnd(position.offsetNode, position.offset)
  return range.toString().length
}

function SentenceInput({
  value,
  caret,
  state,
  hover,
  onInput,
  onKeyDown,
  onBlur,
  onHover,
}: {
  value: string
  caret: number | null
  state: string | undefined
  hover: boolean
  onInput: (value: string) => void
  onKeyDown: (event: KeyboardEvent<HTMLSpanElement>) => void
  onBlur: () => void
  onHover: (on: boolean) => void
}) {
  const span = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const el = span.current
    if (!el) return
    el.textContent = value
    el.focus({ preventScroll: true })
    const at = Math.min(caret ?? value.length, value.length)
    const range = document.createRange()
    if (el.firstChild) range.setStart(el.firstChild, at)
    else range.setStart(el, 0)
    range.collapse(true)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
  }, [])
  useLayoutEffect(() => {
    const el = span.current
    if (el && el.textContent !== value) el.textContent = value
  }, [value])
  return (
    <span
      ref={span}
      className="sentence"
      contentEditable="plaintext-only"
      suppressContentEditableWarning
      spellCheck={false}
      data-state={state}
      data-hover={hover || undefined}
      onInput={(event) => {
        const el = event.currentTarget
        const text = el.textContent ?? ''
        if (text.includes('\n')) el.textContent = text.replace(/\r?\n/g, ' ')
        onInput(el.textContent ?? '')
      }}
      onKeyDown={onKeyDown}
      onBlur={onBlur}
      onMouseEnter={() => onHover(true)}
      onMouseLeave={() => onHover(false)}
    />
  )
}

export function BilingualEditor({
  source,
  output,
  direction,
  busy,
  sendKey,
  handle,
  onCopy,
}: {
  source: string
  output: ParsedOutput
  direction: Direction | null
  busy: boolean
  sendKey: SendKey
  handle: RefObject<EditorHandle | null>
  onCopy: (side: Side) => void
}) {
  const base = useMemo(() => baseLines(source, output), [source, output])
  const [applied, setApplied] = useState<Record<string, Pair>>({})
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const [flights, setFlights] = useState<Record<string, Flight>>({})
  const [undo, setUndo] = useState<Record<string, Undo>>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [hover, setHover] = useState<string | null>(null)
  const [focus, setFocus] = useState<{ id: string; side: Side; caret: number | null } | null>(null)
  const nextRequest = useRef(0)
  const latestRequest = useRef<Record<string, number>>({})

  const lines = useMemo(() => {
    const visible: Line[] = []
    let carried: LineBreak | null = null
    for (const line of base) {
      const sentences = line.sentences
        .map((sentence) => ({ ...sentence, ...applied[sentence.id] }))
        .filter((sentence) => !applied[sentence.id] || sentence.source || sentence.target)
      carried = stronger(carried, line.before)
      if (!sentences.length) continue
      visible.push({ before: visible.length ? carried : 'start', sentences })
      carried = null
    }
    return visible
  }, [base, applied])
  const sentences = useMemo(() => lines.flatMap((line) => line.sentences), [lines])

  useLayoutEffect(() => {
    handle.current = { text: (side) => columnText(lines, side) }
  })
  useLayoutEffect(
    () => () => {
      handle.current = null
    },
    [handle],
  )
  useEffect(
    () =>
      window.yakusu.subscribe((event) => {
        if (event.kind !== 'sentence') return
        setFlights((current) => {
          const entry = Object.entries(current).find(([, f]) => f.request === event.id)
          return entry ? { ...current, [entry[0]]: { ...entry[1], text: event.text } } : current
        })
      }),
    [],
  )

  const translationFirst = isEnglish(direction?.target) && !isEnglish(direction?.source)
  const columns: Side[] = translationFirst ? ['target', 'source'] : ['source', 'target']
  const editable = !busy && direction !== null

  const reflect = async (id: string) => {
    const draft = drafts[id]
    const index = sentences.findIndex((sentence) => sentence.id === id)
    const sentence = sentences[index]
    if (!draft || !sentence || !direction) return
    const text = draft.text.trim()
    const target = other[draft.side]
    const previous = { source: sentence.source, target: sentence.target }
    setDrafts((current) => without(current, id))
    setErrors((current) => without(current, id))
    if (!text) {
      setApplied((current) => ({ ...current, [id]: { source: '', target: '' } }))
      return
    }
    const request = ++nextRequest.current
    latestRequest.current[id] = request
    setFlights((current) => ({ ...current, [id]: { request, side: target, text: '', draft } }))
    const context = (list: Sentence[]) =>
      list
        .filter((s) => s[draft.side].trim() && s[target].trim())
        .map((s) => ({ source: s[draft.side], target: s[target] }))
    const result = await window.yakusu
      .translateSentence({
        id: request,
        direction:
          draft.side === 'source'
            ? direction
            : { source: direction.target, target: direction.source },
        text,
        before: context(sentences.slice(Math.max(0, index - 2), index)),
        after: context(sentences.slice(index + 1, index + 3)),
      })
      .catch(() => ({ ok: false as const, message: '送信できませんでした' }))
    if (latestRequest.current[id] !== request) return
    setFlights((current) => without(current, id))
    if (result.ok) {
      const pair = { ...previous }
      pair[draft.side] = text
      pair[target] = result.text
      setApplied((current) => ({ ...current, [id]: pair }))
      setUndo((current) => ({ ...current, [id]: { pair: previous, side: target } }))
    } else {
      setDrafts((current) => (current[id] ? current : { ...current, [id]: draft }))
      setErrors((current) => ({ ...current, [id]: result.message }))
    }
  }
  const reflectAll = (ids: string[]) => {
    for (const id of ids) reflect(id).catch(() => console.warn('reflect-failed'))
  }

  const restore = (id: string) => {
    const entry = undo[id]
    if (!entry) return
    setApplied((current) => ({ ...current, [id]: entry.pair }))
    setUndo((current) => without(current, id))
    setDrafts((current) => without(current, id))
  }

  const edit = (sentence: Sentence, side: Side, value: string) => {
    setErrors((current) => without(current, sentence.id))
    setDrafts((current) =>
      value === sentence[side]
        ? without(current, sentence.id)
        : { ...current, [sentence.id]: { side, text: value } },
    )
  }

  const keyDown = (sentence: Sentence, side: Side) => (event: KeyboardEvent<HTMLSpanElement>) => {
    const action = sendKeyAction(event, sendKey, 'sentence')
    if (action === 'composing') return
    if (action === 'submit' || action === 'enter') {
      event.preventDefault()
      if (action === 'submit') reflectAll([sentence.id])
    } else if (event.key === 'Escape' && drafts[sentence.id]) {
      event.preventDefault()
      event.currentTarget.textContent = sentence[side]
      setDrafts((current) => without(current, sentence.id))
      setErrors((current) => without(current, sentence.id))
    }
  }

  const startEditing = (id: string, side: Side) => (event: MouseEvent<HTMLSpanElement>) => {
    if (event.button !== 0 || (event.target instanceof Element && event.target.closest('a'))) return
    event.preventDefault()
    setFocus({ id, side, caret: caretOffset(event.currentTarget, event.clientX, event.clientY) })
  }

  const submitLabel = formatSendKey(sendKey)

  const sentenceNode = (sentence: Sentence, side: Side) => {
    const draft = drafts[sentence.id]
    const flight = flights[sentence.id]
    const writing = flight?.side === side
    const locked = Boolean(flight) || (draft !== undefined && draft.side !== side)
    const dirty = draft?.side === side
    const value = flight && !writing ? flight.draft.text : dirty ? draft.text : sentence[side]
    const state = writing
      ? 'writing'
      : dirty
        ? 'dirty'
        : locked
          ? 'stale'
          : undo[sentence.id]?.side === side
            ? 'fresh'
            : undefined
    const hovered = hover === sentence.id
    const onHover = (on: boolean) =>
      setHover((current) => (on ? sentence.id : current === sentence.id ? null : current))
    const text = writing ? flight.text : value
    if (focus?.id === sentence.id && focus.side === side && editable && !locked)
      return {
        text,
        node: (
          <SentenceInput
            key={sentence.id}
            value={value}
            caret={focus.caret}
            state={state}
            hover={hovered}
            onInput={(next) => edit(sentence, side, next)}
            onKeyDown={keyDown(sentence, side)}
            onBlur={() => setFocus(null)}
            onHover={onHover}
          />
        ),
      }
    const canEdit = editable && !locked
    return {
      text,
      node: (
        <span
          key={sentence.id}
          className="sentence"
          data-state={state}
          data-hover={hovered || undefined}
          tabIndex={canEdit ? 0 : undefined}
          onMouseDown={canEdit ? startEditing(sentence.id, side) : undefined}
          onFocus={() => canEdit && setFocus({ id: sentence.id, side, caret: null })}
          onMouseEnter={() => onHover(true)}
          onMouseLeave={() => onHover(false)}
        >
          {side === 'target' && !dirty ? <FadeText text={text} /> : text}
        </span>
      ),
    }
  }

  const cell = (line: Line, side: Side) => {
    const parts: (string | ReturnType<typeof sentenceNode>['node'])[] = []
    let previous = ''
    for (const sentence of line.sentences) {
      const { text, node } = sentenceNode(sentence, side)
      if (previous && text) parts.push(glue(previous, text))
      parts.push(node)
      if (text) previous = text
    }
    const dirty = line.sentences.filter((s) => drafts[s.id]?.side === side).map((s) => s.id)
    const undoable = line.sentences
      .filter((s) => undo[s.id]?.side === side && !flights[s.id])
      .map((s) => s.id)
    const error = dirty.map((id) => errors[id]).find(Boolean)
    const pending = busy && side === 'target' && !line.sentences.some((s) => s.target)
    const toward = direction ? languageName(direction[other[side]]) : ''
    return (
      <div className={`pair-cell ${side}`} lang={direction?.[side] ?? undefined} key={side}>
        <div className="cell-text">{parts}</div>
        {pending && <span className="pending-line" aria-hidden="true" />}
        {dirty.length > 0 && (
          <button
            className="reflect-btn"
            onMouseDown={(event) => {
              event.preventDefault()
              reflectAll(dirty)
            }}
          >
            {side === columns[0] ? `${toward}へ →` : `← ${toward}へ`}
            <kbd className="kbd">{submitLabel}</kbd>
          </button>
        )}
        {error && <p className="cell-error">{error}</p>}
        {undoable.length > 0 && (
          <button
            className="undo-btn"
            title="直前の訳に戻す"
            aria-label="直前の訳に戻す"
            onClick={() => undoable.forEach(restore)}
          >
            ↺
          </button>
        )}
      </div>
    )
  }

  return (
    <div className="parallel">
      <div className="pair parallel-head">
        {columns.map((side) => (
          <div className="column-head" key={side}>
            <span>
              {direction ? languageName(direction[side]) : side === 'source' ? '原文' : '訳'}
            </span>
            <button
              className="column-copy"
              title="この列をコピー"
              disabled={busy || !columnText(lines, side)}
              onClick={() => onCopy(side)}
            >
              コピー
            </button>
          </div>
        ))}
      </div>
      {lines.map((line) => (
        <div
          className={`pair ${line.before === 'start' ? '' : `after-${line.before}`}`}
          key={line.sentences[0]?.id}
        >
          {columns.map((side) => cell(line, side))}
        </div>
      ))}
    </div>
  )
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
        if (sendKeyAction(event, sendKey, 'draft') === 'submit') {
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
