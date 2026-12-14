import {
  useEffect,
  useLayoutEffect,
  useMemo,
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
import {
  cleanCanonicalNeedle,
  findRevisitMatches,
  normalizeCanonicalKey,
  type RevisitHint,
  type SentenceVocabItem,
} from '../../shared/study'
import { languageNames } from './language'

type SendKey = Settings['sendKey']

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

function findPhraseRange(
  text: string,
  phrase: string | null,
): { start: number; end: number } | null {
  const trimmed = phrase?.trim() ?? ''
  if (!text || !trimmed) return null
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')
  const prefix = /^\w/.test(trimmed) ? '\\b' : ''
  const suffix = /\w$/.test(trimmed) ? '\\b' : ''
  const match = new RegExp(`${prefix}${escaped}${suffix}`, 'i').exec(text)
  if (!match || match[0].length === 0) return null
  return { start: match.index, end: match.index + match[0].length }
}

function renderHighlightedSource(
  text: string,
  hints: RevisitHint[],
  activePhrase: string | null,
): ReactNode {
  const matches = findRevisitMatches(text, hints)
  const phraseRange = findPhraseRange(text, activePhrase)
  if (matches.length === 0 && !phraseRange) return text
  const cutSet = new Set<number>([0, text.length])
  if (phraseRange) {
    cutSet.add(phraseRange.start)
    cutSet.add(phraseRange.end)
  }
  for (const match of matches) {
    cutSet.add(match.start)
    cutSet.add(match.end)
  }
  const cuts = [...cutSet].sort((a, b) => a - b)
  const parts: ReactNode[] = []
  for (let i = 0; i < cuts.length - 1; i++) {
    const start = cuts[i]
    const end = cuts[i + 1]
    if (start === undefined || end === undefined || end <= start) continue
    const slice = text.slice(start, end)
    const inPhrase = phraseRange !== null && start >= phraseRange.start && end <= phraseRange.end
    const revisit = matches.find((m) => start >= m.start && end <= m.end)
    if (!inPhrase && !revisit) {
      parts.push(slice)
      continue
    }
    const className = [inPhrase ? 'active-phrase-mark' : '', revisit ? 'revisit-mark' : '']
      .filter(Boolean)
      .join(' ')
    parts.push(
      <span
        key={start}
        className={className}
        {...(revisit
          ? { title: `前回の記録 (${revisit.hint.canonical}): ${revisit.hint.meaning}` }
          : {})}
      >
        {slice}
      </span>,
    )
  }
  return parts
}

function explanationContent(card: ExplanationCard | null | undefined) {
  if (card?.status === 'ready') return card
  if (card?.status === 'loading') return card.partial
  return undefined
}

function ReadingInspector({
  card,
  sentence,
  term,
  onHighlight,
  onExplain,
  onRemove,
  onClose,
}: {
  card: ExplanationCard | null
  sentence: DisplaySentence | undefined
  term: SentenceVocabItem | undefined
  onHighlight: (term: string | null) => void
  onExplain: (sentenceId: string, selection?: string) => void
  onRemove: (itemId: string) => void
  onClose: () => void
}) {
  const result = explanationContent(card)
  const detail = result?.detail
  const meaning = result?.meaning ?? term?.meaning ?? ''
  const pos = detail?.scope === 'phrase' ? detail.pos : term?.pos
  const translation = meaning || (card?.scope === 'sentence' ? sentence?.target.trim() : '')
  return (
    <aside className="reading-side" lang="ja" aria-label="解説">
      <div className="reading-head inspector-topbar">
        {card?.scope === 'phrase' && sentence ? (
          <button className="inspector-link" onClick={() => onExplain(card.sentenceId)}>
            ← 文の訳と重要語句
          </button>
        ) : (
          <span>{card ? '文の訳' : '解説'}</span>
        )}
        {card && (
          <button
            className="inspector-close"
            title="閉じる"
            aria-label="解説を閉じる"
            onClick={onClose}
          >
            ×
          </button>
        )}
      </div>
      <div
        className="inspector-panel"
        key={card?.scope === 'sentence' ? card.sentenceId : card?.id}
      >
        {!card ? (
          <div className="inspector-placeholder">
            <p>文をクリックすると、訳と重要語句が表示されます。</p>
            <p>語句を選択すると、使い方や例文を確認できます。</p>
          </div>
        ) : (
          <div className="inspector-card">
            {card.scope === 'phrase' && (
              <div className="inspector-headword-row">
                <span className="inspector-headword" lang="en">
                  {card.status === 'ready' ? card.canonical : card.selection}
                </span>
                {pos && <span className="vocab-pos">{pos}</span>}
              </div>
            )}
            {translation && (
              <p className="inspector-translation">
                {card.scope === 'sentence' ? <FadeText text={translation} /> : translation}
              </p>
            )}
            {card.status === 'error' && (
              <div className="inspector-error-box" role="alert">
                <p>{card.message}</p>
                <button
                  className="reading-pill"
                  onClick={() =>
                    onExplain(card.sentenceId, card.scope === 'phrase' ? card.selection : undefined)
                  }
                >
                  もう一度
                </button>
              </div>
            )}
            {detail?.scope === 'sentence' && (
              <>
                {detail.vocab.length > 0 && (
                  <section className="inspector-section">
                    <h2 className="inspector-section-title">重要語句・イディオム</h2>
                    <div className="inspector-vocab-list">
                      {detail.vocab.map((item) => (
                        <button
                          className="inspector-vocab-item"
                          key={item.term}
                          onMouseEnter={() => onHighlight(item.term)}
                          onMouseLeave={() => onHighlight(null)}
                          onFocus={() => onHighlight(item.term)}
                          onBlur={() => onHighlight(null)}
                          onClick={() => onExplain(card.sentenceId, item.term)}
                        >
                          <span className="vocab-head">
                            <span className="vocab-term" lang="en">
                              {item.term}
                            </span>
                            <span className="vocab-pos">{item.pos}</span>
                          </span>
                          <span className="vocab-meaning">{item.meaning}</span>
                          {item.note && <span className="vocab-note">{item.note}</span>}
                        </button>
                      ))}
                    </div>
                  </section>
                )}
                {detail.syntaxNote && (
                  <details className="inspector-syntax-note">
                    <summary>構文メモ</summary>
                    <p>{detail.syntaxNote}</p>
                  </details>
                )}
              </>
            )}
            {detail?.scope === 'phrase' && (
              <>
                {detail.nuance && detail.nuance !== meaning && (
                  <section className="inspector-section">
                    <h2 className="inspector-section-title">ニュアンスと使い分け</h2>
                    <p className="inspector-body">{detail.nuance}</p>
                  </section>
                )}
                {detail.pattern && (
                  <section className="inspector-section">
                    <h2 className="inspector-section-title">よく使う形</h2>
                    <p className="inspector-pattern">{detail.pattern}</p>
                  </section>
                )}
                {detail.exampleEn && (
                  <section className="inspector-section">
                    <h2 className="inspector-section-title">例文</h2>
                    <div className="inspector-example">
                      <p className="inspector-example-en" lang="en">
                        {detail.exampleEn}
                      </p>
                      {detail.exampleJa && (
                        <p className="inspector-example-ja">{detail.exampleJa}</p>
                      )}
                    </div>
                  </section>
                )}
              </>
            )}
            {card.status === 'loading' && (
              <p className="inspector-loading" role="status">
                {card.scope === 'phrase'
                  ? '語句を調べています…'
                  : translation
                    ? '重要語句を調べています…'
                    : '訳と重要語句を調べています…'}
              </p>
            )}
            {card.status === 'ready' && (
              <div className="inspector-footer">
                <span>学習ログに保存済み</span>
                <button className="inspector-link" onClick={() => onRemove(card.studyItemId)}>
                  記録を取り消す
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </aside>
  )
}

const doubleClickDelay = 500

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
  const { lines, columns, direction, generation, mode, activeInspectionId, explanations } = session
  const [hover, setHover] = useState<string | null>(null)
  const [highlight, setHighlight] = useState<string | null>(null)
  const [preview, setPreview] = useState<Extract<ExplanationCard, { status: 'loading' }> | null>(
    null,
  )
  const selectedCard = explanations.find((card) => card.id === activeInspectionId) ?? null
  const selectedSentence = selectedCard?.scope === 'sentence' ? selectedCard.sentenceId : null
  const activeCard = preview ?? selectedCard
  const documentHints = useMemo(() => {
    if (mode !== 'read' || !revisitHints.length) return []
    const text = normalizeCanonicalKey(columns.source)
    return revisitHints.filter((hint) =>
      text.includes(cleanCanonicalNeedle(hint.canonical).toLowerCase()),
    )
  }, [columns.source, mode, revisitHints])
  useEffect(() => setHighlight(null), [activeCard?.id, mode])

  const onHover = (sentenceId: string, on: boolean) =>
    setHover((current) => (on ? sentenceId : current === sentenceId ? null : current))

  const requestExplain = (sentenceId: string, selection?: string) => {
    void window.yakusu.explainSelection({ generation, sentenceId, selection }).catch(() => {
      setPreview((current) => (current?.sentenceId === sentenceId ? null : current))
      onConnectionError('解説を取得できませんでした')
    })
  }

  const selectInspection = (id: string | null) => {
    setPreview(null)
    void window.yakusu
      .selectInspection(id)
      .catch(() => onConnectionError('表示を更新できませんでした'))
  }

  useEffect(() => {
    if (!preview) return
    if (mode !== 'read' || selectedSentence === preview.sentenceId) {
      setPreview(null)
      return
    }
    const timer = setTimeout(() => {
      requestExplain(preview.sentenceId)
    }, doubleClickDelay)
    const onMouseDown = (event: globalThis.MouseEvent) => {
      if (event.detail > 1) setPreview(null)
    }
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') selectInspection(null)
    }
    document.addEventListener('mousedown', onMouseDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('mousedown', onMouseDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [preview, mode, selectedSentence])

  const removeStudy = (itemId: string) => {
    void window.yakusu
      .removeStudyItem({ itemId, generation })
      .catch(() => onConnectionError('記録を削除できませんでした'))
  }

  const handleReadingMouseUp = (event: MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    const target = event.target instanceof Element ? event.target : null
    if (target?.closest('a, button')) return
    const sel = window.getSelection()
    if (sel && !sel.isCollapsed && sel.rangeCount) {
      setPreview(null)
      const range = sel.getRangeAt(0)
      if (!event.currentTarget.contains(range.commonAncestorContainer)) return
      const start = range.startContainer
      const element = start instanceof Element ? start : start.parentElement
      const sentenceId = element?.closest<HTMLElement>('[data-sentence-id]')?.dataset.sentenceId
      const normalized = sel.toString().trim().replace(/\s+/g, ' ')
      if (sentenceId && normalized.length >= 2 && /\p{Letter}/u.test(normalized))
        requestExplain(sentenceId, normalized)
      return
    }
    const sentenceId = target?.closest<HTMLElement>('[data-sentence-id]')?.dataset.sentenceId
    if (!sentenceId) return
    if (activeCard?.sentenceId === sentenceId && activeCard.scope === 'sentence') {
      selectInspection(null)
      return
    }
    const existing = explanations.find(
      (card) =>
        card.sentenceId === sentenceId && card.scope === 'sentence' && card.status !== 'error',
    )
    if (existing) {
      selectInspection(existing.id)
      return
    }
    const sentence = lines.flatMap((line) => line.sentences).find((s) => s.id === sentenceId)
    if (!sentence) return
    setPreview({
      id: sentenceId,
      sentenceId,
      scope: 'sentence',
      selection: sentence.source,
      status: 'loading',
    })
  }

  const rows = spacedLines(lines)

  if (mode === 'read') {
    const targetSentence = activeCard
      ? lines.flatMap((line) => line.sentences).find((s) => s.id === activeCard.sentenceId)
      : undefined
    const captured = new Set(
      explanations.flatMap((card) => (card.status === 'ready' ? [card.studyItemId] : [])),
    )
    const hints = documentHints.filter((hint) => !captured.has(hint.itemId))
    const parent =
      activeCard?.scope === 'phrase'
        ? explanations.find(
            (card) => card.scope === 'sentence' && card.sentenceId === activeCard.sentenceId,
          )
        : undefined
    const detail = explanationContent(parent)?.detail
    const term =
      detail?.scope === 'sentence'
        ? detail.vocab.find((item) => item.term === activeCard?.selection)
        : undefined

    return (
      <div className="reading-layout">
        <div className="reading-main" onMouseUp={handleReadingMouseUp}>
          <div className="reading-head">
            <div className="column-head">
              <span>{languageNames[direction.source]}</span>
              <button
                className="column-copy"
                title="この列をコピー"
                disabled={busy || !columns.source}
                onClick={() => onCopy('source')}
              >
                コピー
              </button>
            </div>
          </div>
          {rows
            .filter((row) => !row.empty)
            .map(({ line, before }) => {
              const parts: ReactNode[] = []
              let previous = ''
              for (const sentence of line.sentences) {
                const text = sentence.source
                if (previous && text) parts.push(glue(previous, text))
                const active = activeCard?.sentenceId === sentence.id
                const activePhrase =
                  activeCard?.scope === 'phrase' ? activeCard.selection : highlight
                parts.push(
                  <span
                    key={sentence.id}
                    className="sentence"
                    data-sentence-id={sentence.id}
                    data-active={active || undefined}
                  >
                    {renderHighlightedSource(text, hints, active ? activePhrase : null)}
                  </span>,
                )
                if (text) previous = text
              }
              return (
                <p
                  className={`reading-para${before === 'start' ? '' : ` after-${before}`}`}
                  lang={direction.source}
                  key={line.sentences[0]?.id}
                >
                  {parts}
                </p>
              )
            })}
        </div>
        <ReadingInspector
          card={activeCard}
          sentence={targetSentence}
          term={term}
          onHighlight={setHighlight}
          onExplain={requestExplain}
          onRemove={removeStudy}
          onClose={() => selectInspection(null)}
        />
      </div>
    )
  }

  const sides: Side[] = direction.source === 'en' ? ['source', 'target'] : ['target', 'source']

  const sentenceNode = (sentence: DisplaySentence, side: Side) => {
    const hovered = hover === sentence.id
    const text = sentence[side]
    return {
      text,
      node: (
        <span
          key={sentence.id}
          className="sentence"
          data-sentence-id={sentence.id}
          data-hover={hovered || undefined}
          onMouseEnter={() => onHover(sentence.id, true)}
          onMouseLeave={() => onHover(sentence.id, false)}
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
      {rows.map(({ line, before, empty }) => (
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
