import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { glue, type Line } from '../../shared/segment'
import type { Side } from '../../shared/ipc-requests'
import type { DisplaySentence, ExplanationCard, TranslationDisplay } from '../../shared/session'
import type { Settings } from '../../shared/settings'
import { findRevisitMatches, type RevisitHint, type StudyCategory } from '../../shared/study'
import { languageNames } from './language'

type SendKey = Settings['sendKey']

const categoryBadges: Record<StudyCategory, string> = {
  vocabulary: '語彙',
  idiom: '熟語',
  syntax: '構文',
}

function sendKeyAction(event: KeyboardEvent, sendKey: SendKey) {
  if (event.nativeEvent.isComposing || event.keyCode === 229) return 'composing'
  if (event.key !== 'Enter') return 'other'
  const sendWithEnter = sendKey === 'enter' && !event.shiftKey && !event.altKey
  const sendWithModifier =
    sendKey === 'mod-enter' && (event.metaKey || event.ctrlKey) && !event.shiftKey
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

function renderHighlightedSource(text: string, hints: RevisitHint[]): ReactNode {
  const matches = findRevisitMatches(text, hints)
  if (matches.length === 0) return text
  const parts: ReactNode[] = []
  let cursor = 0
  for (const match of matches) {
    if (match.start > cursor) parts.push(text.slice(cursor, match.start))
    parts.push(
      <span
        key={match.start}
        className="revisit-mark"
        title={`前回の記録 (${match.hint.canonical}): ${match.hint.meaning}`}
      >
        {text.slice(match.start, match.end)}
      </span>,
    )
    cursor = match.end
  }
  if (cursor < text.length) parts.push(text.slice(cursor))
  return parts
}

export function BilingualEditor({
  session,
  busy,
  revisitHints,
  onCopy,
  onConnectionError,
}: {
  session: Extract<TranslationDisplay, { lines: Line<DisplaySentence>[] }>
  busy: boolean
  revisitHints: RevisitHint[]
  onCopy: (side: Side) => void
  onConnectionError: (message: string) => void
}) {
  const { lines, columns, direction, generation, mode, revealedIds, explanations } = session
  const [hover, setHover] = useState<string | null>(null)
  const [activeSentenceId, setActiveSentenceId] = useState<string | null>(null)
  const [dismissedCards, setDismissedCards] = useState<string[]>([])
  const selectionTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const explanationsRef = useRef(explanations)
  explanationsRef.current = explanations

  useEffect(
    () => () => {
      if (selectionTimer.current) clearTimeout(selectionTimer.current)
    },
    [],
  )

  const isRead = mode === 'read'
  const sides: Side[] = isRead
    ? ['source', 'target']
    : direction.source === 'en'
      ? ['source', 'target']
      : ['target', 'source']

  const requestExplain = (sentenceId: string, selection: string) => {
    void window.yakusu
      .explainSelection({ generation, sentenceId, selection })
      .catch(() => onConnectionError('解説を取得できませんでした'))
  }

  const toggleReveal = (sentenceId: string) => {
    void window.yakusu
      .revealSentence({ generation, sentenceId })
      .catch(() => onConnectionError('表示を更新できませんでした'))
  }

  const handleSourceMouseUp = (event: MouseEvent<HTMLDivElement>) => {
    if (!isRead || event.button !== 0) return
    const cellEl = event.currentTarget
    const clickedTarget = event.target instanceof Element ? event.target : null
    if (selectionTimer.current) clearTimeout(selectionTimer.current)
    selectionTimer.current = setTimeout(() => {
      const sel = window.getSelection()
      if (!sel || sel.rangeCount === 0) return
      if (sel.isCollapsed) {
        if (clickedTarget?.closest('a, button')) return
        const sentenceEl = clickedTarget?.closest('[data-sentence-id]')
        const id = sentenceEl instanceof HTMLElement ? sentenceEl.dataset.sentenceId : undefined
        if (id) setActiveSentenceId((current) => (current === id ? null : id))
        return
      }
      const anchorEl =
        sel.anchorNode instanceof Element ? sel.anchorNode : (sel.anchorNode?.parentElement ?? null)
      const focusEl =
        sel.focusNode instanceof Element ? sel.focusNode : (sel.focusNode?.parentElement ?? null)
      const anchorInside = Boolean(anchorEl && cellEl.contains(anchorEl))
      const focusInside = Boolean(focusEl && cellEl.contains(focusEl))
      if (!anchorInside && !focusInside) return

      const normalized = sel.toString().trim().replace(/\s+/g, ' ')
      if (normalized.length < 2 || normalized.length > 1200 || !/\p{Letter}/u.test(normalized))
        return

      const sentenceEl =
        (anchorInside ? anchorEl?.closest('[data-sentence-id]') : null) ??
        (focusInside ? focusEl?.closest('[data-sentence-id]') : null)
      const sentenceId =
        sentenceEl instanceof HTMLElement ? sentenceEl.dataset.sentenceId : undefined
      if (!sentenceId) return

      setActiveSentenceId(sentenceId)
      const lower = normalized.toLowerCase()
      const duplicate = explanationsRef.current.some(
        (card) =>
          card.sentenceId === sentenceId &&
          card.selection.toLowerCase() === lower &&
          card.status !== 'error',
      )
      if (!duplicate) requestExplain(sentenceId, normalized)
    }, 0)
  }

  const sentenceNode = (sentence: DisplaySentence, side: Side) => {
    const hovered = hover === sentence.id
    const active = isRead && activeSentenceId === sentence.id
    const onHover = (on: boolean) =>
      setHover((current) => (on ? sentence.id : current === sentence.id ? null : current))
    const text = sentence[side]
    return {
      text,
      node: (
        <span
          key={sentence.id}
          className="sentence"
          data-sentence-id={sentence.id}
          data-hover={hovered || undefined}
          data-active={active || undefined}
          onMouseEnter={() => onHover(true)}
          onMouseLeave={() => onHover(false)}
        >
          {side === 'target' ? (
            <FadeText text={text} />
          ) : isRead ? (
            renderHighlightedSource(text, revisitHints)
          ) : (
            text
          )}
        </span>
      ),
    }
  }

  const visibleExplanations = explanations.filter((card) => !dismissedCards.includes(card.id))
  const hasNoAssistYet =
    visibleExplanations.length === 0 &&
    revealedIds.length === 0 &&
    activeSentenceId === null &&
    hover === null

  const renderCard = (card: ExplanationCard) => {
    if (card.status === 'loading') {
      return (
        <div className="study-card loading" key={card.id}>
          <div className="study-card-head">
            <span className="study-card-quote">{card.selection}</span>
          </div>
          <p className="study-card-loading">文脈と解説を整理しています…</p>
        </div>
      )
    }
    if (card.status === 'error') {
      return (
        <div className="study-card error" key={card.id}>
          <div className="study-card-head">
            <span className="study-card-quote">{card.selection}</span>
            <button
              className="study-remove-btn"
              title="閉じる"
              aria-label="閉じる"
              onClick={() => setDismissedCards((prev) => [...prev, card.id])}
            >
              ×
            </button>
          </div>
          <p className="study-error-text">{card.message}</p>
          <button
            className="reading-pill"
            onClick={() => requestExplain(card.sentenceId, card.selection)}
          >
            もう一度
          </button>
        </div>
      )
    }
    return (
      <div className="study-card" key={card.id}>
        <div className="study-card-head">
          <div className="study-card-title">
            <span className="study-canonical">{card.canonical}</span>
            <span className="study-badge">{categoryBadges[card.category]}</span>
          </div>
          <button
            className="study-remove-btn"
            title="記録から削除"
            aria-label="記録から削除"
            onClick={() => {
              void window.yakusu
                .removeStudyItem({ itemId: card.studyItemId, generation })
                .catch(() => onConnectionError('記録を削除できませんでした'))
            }}
          >
            ×
          </button>
        </div>
        <p className="study-meaning">{card.meaning}</p>
        {card.explanation !== card.meaning && (
          <p className="study-explanation">{card.explanation}</p>
        )}
      </div>
    )
  }

  const readingAssistCell = (line: Line<DisplaySentence>, isFirstRow: boolean) => {
    const lineIds = new Set(line.sentences.map((s) => s.id))
    const cards = visibleExplanations.filter((card) => lineIds.has(card.sentenceId))
    const revealed = line.sentences.filter((s) => revealedIds.includes(s.id))
    const inspected =
      line.sentences.find((s) => s.id === activeSentenceId) ??
      line.sentences.find((s) => s.id === hover) ??
      null

    return (
      <div className="pair-cell target reading-assist" lang="ja" key="target">
        {cards.map(renderCard)}
        {revealed.map((s) => (
          <div className="revealed-translation" key={`reveal-${s.id}`}>
            <p className="revealed-text">
              {s.target ? <FadeText text={s.target} /> : busy ? 'ほんやく中…' : '訳文がありません'}
            </p>
            <button className="revealed-hide-btn" onClick={() => toggleReveal(s.id)}>
              隠す
            </button>
          </div>
        ))}
        {inspected && (
          <div className="reading-actions">
            <button className="reading-pill" onClick={() => toggleReveal(inspected.id)}>
              {revealedIds.includes(inspected.id) ? '訳を隠す' : '訳を見る'}
            </button>
            <button
              className="reading-pill"
              onClick={() => requestExplain(inspected.id, inspected.source)}
            >
              この文を解説
            </button>
          </div>
        )}
        {isFirstRow && hasNoAssistYet && (
          <p className="reading-guide">
            わからない語句を選択すると訳・解説と記録 · 文をクリックで1文操作
          </p>
        )}
      </div>
    )
  }

  const cell = (line: Line<DisplaySentence>, side: Side, isFirstRow: boolean) => {
    if (isRead && side === 'target') return readingAssistCell(line, isFirstRow)
    const parts: (string | ReturnType<typeof sentenceNode>['node'])[] = []
    let previous = ''
    for (const sentence of line.sentences) {
      const { text, node } = sentenceNode(sentence, side)
      if (previous && text) parts.push(glue(previous, text))
      parts.push(node)
      if (text) previous = text
    }
    const pending = !isRead && busy && side === 'target' && !line.sentences.some((s) => s.target)
    return (
      <div
        className={`pair-cell ${side}${isRead && side === 'source' ? ' reading-source' : ''}`}
        lang={direction[side]}
        key={side}
        onMouseUp={isRead && side === 'source' ? handleSourceMouseUp : undefined}
      >
        <div className="cell-text">{parts}</div>
        {pending && <span className="pending-line" aria-hidden="true" />}
      </div>
    )
  }

  const rows = spacedLines(lines)
  const firstNonEmptyIndex = rows.findIndex((row) => !row.empty)

  return (
    <div className="parallel">
      <div className="pair parallel-head">
        {sides.map((side) =>
          isRead && side === 'target' ? (
            <div className="column-head" key={side}>
              <span>リーディング補助</span>
            </div>
          ) : (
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
          ),
        )}
      </div>
      {rows.map(({ line, before, empty }, index) => (
        <div
          className={`pair ${empty || before === 'start' ? '' : `after-${before}`}`}
          key={line.sentences[0]?.id}
        >
          {sides.map((side) => cell(line, side, index === firstNonEmptyIndex))}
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
  onSubmitRead,
  firstInput,
}: {
  sendKey: SendKey
  onSubmit: (text: string) => void
  onSubmitRead: (text: string) => void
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
        if (event.nativeEvent.isComposing || event.keyCode === 229) return
        if (
          lang === 'en' &&
          event.key === 'Enter' &&
          (event.metaKey || event.ctrlKey) &&
          event.shiftKey
        ) {
          event.preventDefault()
          if (texts.en.trim()) onSubmitRead(texts.en)
          return
        }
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
        <div className="draft-column">
          {field('en', `English… (${submitLabel} で翻訳 · ⌘⇧↵ でリーディング)`)}
          {texts.en.trim().length > 0 && (
            <div className="draft-actions">
              <button className="draft-action-btn" onClick={() => onSubmit(texts.en)}>
                <span>翻訳する</span>
                <kbd className="kbd">{submitLabel}</kbd>
              </button>
              <button className="draft-action-btn primary" onClick={() => onSubmitRead(texts.en)}>
                <span>リーディングで開く</span>
                <kbd className="kbd">⌘⇧↵</kbd>
              </button>
            </div>
          )}
        </div>
        {field('ja', `日本語… (${submitLabel} で英語に)`)}
      </div>
    </div>
  )
}
