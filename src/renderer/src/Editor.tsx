import {
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type RefObject,
} from 'react'
import { glue, type Line } from '../../shared/segment'
import type { Side } from '../../shared/ipc-requests'
import { otherSide, type DisplaySentence, type TranslationDisplay } from '../../shared/session'
import type { Settings } from '../../shared/settings'
import { languageNames } from './language'

type Draft = { side: Side; text: string; showError?: boolean }
type SendKey = Settings['sendKey']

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
  session,
  busy,
  sendKey,
  onCopy,
  onConnectionError,
}: {
  session: Extract<TranslationDisplay, { lines: Line<DisplaySentence>[] }>
  busy: boolean
  sendKey: SendKey
  onCopy: (side: Side) => void
  onConnectionError: () => void
}) {
  const { lines, columns, direction, generation } = session
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const [hover, setHover] = useState<string | null>(null)
  const [focus, setFocus] = useState<{ id: string; side: Side; caret: number | null } | null>(null)
  const sides: Side[] = direction.source === 'en' ? ['source', 'target'] : ['target', 'source']

  const reflect = (sentenceId: string) => {
    const draft = drafts[sentenceId]
    if (!draft) return
    setDrafts((current) => without(current, sentenceId))
    const restoreDraft = (showError: boolean) =>
      setDrafts((current) =>
        current[sentenceId] ? current : { ...current, [sentenceId]: { ...draft, showError } },
      )
    void window.yakusu
      .translateSentence({ generation, sentenceId, side: draft.side, text: draft.text })
      .then((result) => {
        if (result === 'restore-draft') restoreDraft(true)
      })
      .catch(() => {
        restoreDraft(false)
        onConnectionError()
      })
  }

  const restore = (sentenceId: string) => {
    setDrafts((current) => without(current, sentenceId))
    void window.yakusu.undoSentence({ generation, sentenceId }).catch(onConnectionError)
  }

  const edit = (sentence: DisplaySentence, side: Side, value: string) => {
    setDrafts((current) =>
      value === sentence[side]
        ? without(current, sentence.id)
        : { ...current, [sentence.id]: { side, text: value } },
    )
  }

  const keyDown =
    (sentence: DisplaySentence, side: Side) => (event: KeyboardEvent<HTMLSpanElement>) => {
      const action = sendKeyAction(event, sendKey, 'sentence')
      if (action === 'composing') return
      if (action === 'submit' || action === 'enter') {
        event.preventDefault()
        if (action === 'submit') reflect(sentence.id)
      } else if (
        event.key === 'Escape' &&
        document.activeElement === event.currentTarget &&
        drafts[sentence.id]?.side === side
      ) {
        event.preventDefault()
        event.currentTarget.textContent = sentence[side]
        setDrafts((current) => without(current, sentence.id))
      }
    }

  const startEditing = (id: string, side: Side) => (event: MouseEvent<HTMLSpanElement>) => {
    if (event.button !== 0 || (event.target instanceof Element && event.target.closest('a'))) return
    event.preventDefault()
    setFocus({ id, side, caret: caretOffset(event.currentTarget, event.clientX, event.clientY) })
  }

  const submitLabel = formatSendKey(sendKey)

  const sentenceNode = (sentence: DisplaySentence, side: Side) => {
    const draft = drafts[sentence.id]
    const flight = sentence.work?.kind === 'translating' ? sentence.work : undefined
    const writing = flight?.side === side
    const locked = Boolean(flight) || (draft !== undefined && draft.side !== side)
    const dirty = draft?.side === side
    const value = flight && !writing ? flight.input : dirty ? draft.text : sentence[side]
    const state = writing
      ? 'writing'
      : dirty
        ? 'dirty'
        : locked
          ? 'stale'
          : sentence.undoSide === side
            ? 'fresh'
            : undefined
    const hovered = hover === sentence.id
    const onHover = (on: boolean) =>
      setHover((current) => (on ? sentence.id : current === sentence.id ? null : current))
    const text = writing ? flight.text : value
    const canEdit = !busy && !locked
    if (focus?.id === sentence.id && focus.side === side && canEdit)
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
          {!dirty && (side === 'target' || writing || state === 'fresh') ? (
            <FadeText text={text} />
          ) : (
            text
          )}
        </span>
      ),
    }
  }

  const cell = (line: Line<DisplaySentence>, side: Side) => {
    const parts: (string | ReturnType<typeof sentenceNode>['node'])[] = []
    let previous = ''
    for (const sentence of line.sentences) {
      if (sentence.undoSide && !sentence.source && !sentence.target) continue
      const { text, node } = sentenceNode(sentence, side)
      if (previous && text) parts.push(glue(previous, text))
      parts.push(node)
      if (text) previous = text
    }
    const dirty = line.sentences.filter(
      (s) => drafts[s.id]?.side === side && s.work?.kind !== 'translating',
    )
    const undoable = line.sentences.filter(
      (s) => s.undoSide === side && s.work?.kind !== 'translating',
    )
    const error = dirty.find((s) => drafts[s.id]?.showError && s.work?.kind === 'error')?.work
    const pending = busy && side === 'target' && !line.sentences.some((s) => s.target)
    const toward = languageNames[direction[otherSide[side]]]
    return (
      <div className={`pair-cell ${side}`} lang={direction[side]} key={side}>
        <div className="cell-text">{parts}</div>
        {pending && <span className="pending-line" aria-hidden="true" />}
        {dirty.length > 0 && (
          <button
            className="reflect-btn"
            onMouseDown={(event) => {
              event.preventDefault()
              dirty.forEach(({ id }) => reflect(id))
            }}
          >
            {side === sides[0] ? `${toward}へ →` : `← ${toward}へ`}
            <kbd className="kbd">{submitLabel}</kbd>
          </button>
        )}
        {error?.kind === 'error' && <p className="cell-error">{error.message}</p>}
        {undoable.length > 0 && (
          <button
            className="undo-btn"
            title="直前の訳に戻す"
            aria-label="直前の訳に戻す"
            onClick={() => undoable.forEach(({ id }) => restore(id))}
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
          className={`pair ${empty ? 'empty' : before === 'start' ? '' : `after-${before}`}`}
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
