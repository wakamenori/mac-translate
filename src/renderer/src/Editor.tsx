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
import { findRevisitMatches, type RevisitHint } from '../../shared/study'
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
  const match = new RegExp(escaped, 'i').exec(text)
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
  const selectionTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const sessionRef = useRef(session)
  sessionRef.current = session

  useEffect(
    () => () => {
      if (selectionTimer.current) clearTimeout(selectionTimer.current)
    },
    [],
  )

  const onHover = (sentenceId: string, on: boolean) =>
    setHover((current) => (on ? sentenceId : current === sentenceId ? null : current))

  const requestExplain = (sentenceId: string, selection: string) => {
    void window.yakusu
      .explainSelection({ generation, sentenceId, selection })
      .catch(() => onConnectionError('解説を取得できませんでした'))
  }

  const selectInspection = (id: string | null) => {
    void window.yakusu
      .selectInspection(id)
      .catch(() => onConnectionError('表示を更新できませんでした'))
  }

  const removeStudy = (itemId: string) => {
    void window.yakusu
      .removeStudyItem({ itemId, generation })
      .catch(() => onConnectionError('記録を削除できませんでした'))
  }

  const handleReadingMouseUp = (event: MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    const mainEl = event.currentTarget
    const clickedTarget = event.target instanceof Element ? event.target : null
    if (selectionTimer.current) clearTimeout(selectionTimer.current)
    selectionTimer.current = setTimeout(() => {
      const currentSession = sessionRef.current
      const sel = window.getSelection()
      if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
        if (clickedTarget?.closest('a, button')) return
        const sentenceEl = clickedTarget?.closest('[data-sentence-id]')
        const sentenceId =
          sentenceEl instanceof HTMLElement ? sentenceEl.dataset.sentenceId : undefined
        if (!sentenceId) return
        const sentence = currentSession.lines
          .flatMap((line) => line.sentences)
          .find((s) => s.id === sentenceId)
        if (!sentence || !sentence.source.trim()) return
        const currentActive =
          currentSession.explanations.find((c) => c.id === currentSession.activeInspectionId) ??
          null
        if (
          currentActive &&
          currentActive.sentenceId === sentenceId &&
          currentActive.scope === 'sentence'
        ) {
          selectInspection(null)
          return
        }
        const existing = currentSession.explanations.find(
          (c) => c.sentenceId === sentenceId && c.scope === 'sentence' && c.status !== 'error',
        )
        if (existing) selectInspection(existing.id)
        else requestExplain(sentenceId, sentence.source)
        return
      }
      const anchorEl =
        sel.anchorNode instanceof Element ? sel.anchorNode : (sel.anchorNode?.parentElement ?? null)
      const focusEl =
        sel.focusNode instanceof Element ? sel.focusNode : (sel.focusNode?.parentElement ?? null)
      const anchorInside = Boolean(anchorEl && mainEl.contains(anchorEl))
      const focusInside = Boolean(focusEl && mainEl.contains(focusEl))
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

      requestExplain(sentenceId, normalized)
    }, 0)
  }

  const rows = spacedLines(lines)

  if (mode === 'read') {
    const activeCard = explanations.find((card) => card.id === activeInspectionId) ?? null
    const allSentences = lines.flatMap((line) => line.sentences)
    const targetSentence = activeCard
      ? (allSentences.find((s) => s.id === activeCard.sentenceId) ?? null)
      : null

    const renderInspector = (card: ExplanationCard | null) => {
      if (!card) {
        return (
          <p className="inspector-placeholder">
            わからない文を1クリックすると全体訳と重要語句・イディオムを表示します。語句をドラッグ選択すると辞書・ニュアンス・使い方の型を深掘りします。
          </p>
        )
      }
      if (card.scope === 'sentence') {
        const sentenceJa =
          targetSentence?.target.trim() || (card.status === 'ready' ? card.meaning : '')
        return (
          <div className="inspector-card" key={card.id}>
            <div className="inspector-topbar">
              <span className="inspector-kicker">文の訳と重要表現</span>
              <button
                className="inspector-close"
                title="閉じる"
                aria-label="閉じる"
                onClick={() => selectInspection(null)}
              >
                ×
              </button>
            </div>
            <p className="inspector-translation">
              {sentenceJa ? <FadeText text={sentenceJa} /> : 'ほんやく中…'}
            </p>
            {card.status === 'loading' && (
              <p className="inspector-loading">重要語句・イディオムを解析しています…</p>
            )}
            {card.status === 'error' && (
              <div className="inspector-error-box">
                <p className="inspector-error">{card.message}</p>
                <button
                  className="reading-pill"
                  onClick={() => requestExplain(card.sentenceId, card.selection)}
                >
                  もう一度
                </button>
              </div>
            )}
            {card.status === 'ready' && card.detail.scope === 'sentence' && (
              <>
                {card.detail.vocab.length > 0 && (
                  <div className="inspector-section">
                    <div className="inspector-section-title">重要語句・イディオム</div>
                    <div className="inspector-vocab-list">
                      {card.detail.vocab.map((item, idx) => (
                        <button
                          className="inspector-vocab-item"
                          key={`${item.term}-${idx}`}
                          onClick={() => requestExplain(card.sentenceId, item.term)}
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
                  </div>
                )}
                {card.detail.syntaxNote && (
                  <div className="inspector-syntax-note">
                    <div className="inspector-section-title">構文メモ</div>
                    <p>{card.detail.syntaxNote}</p>
                  </div>
                )}
                <div className="inspector-footer">
                  <span className="inspector-saved">つまずき記録に保存済み</span>
                  <button className="inspector-link" onClick={() => removeStudy(card.studyItemId)}>
                    記録を取り消す
                  </button>
                </div>
              </>
            )}
          </div>
        )
      }

      return (
        <div className="inspector-card" key={card.id}>
          <div className="inspector-topbar">
            <span className="inspector-kicker">語句・イディオム解説</span>
            <button
              className="inspector-close"
              title="閉じる"
              aria-label="閉じる"
              onClick={() => selectInspection(null)}
            >
              ×
            </button>
          </div>
          {card.status === 'loading' && (
            <>
              <div className="inspector-headword-row">
                <span className="inspector-headword" lang="en">
                  {card.selection}
                </span>
              </div>
              <p className="inspector-loading">意味・ニュアンス・使い方の型を解析しています…</p>
            </>
          )}
          {card.status === 'error' && (
            <>
              <div className="inspector-headword-row">
                <span className="inspector-headword" lang="en">
                  {card.selection}
                </span>
              </div>
              <div className="inspector-error-box">
                <p className="inspector-error">{card.message}</p>
                <button
                  className="reading-pill"
                  onClick={() => requestExplain(card.sentenceId, card.selection)}
                >
                  もう一度
                </button>
              </div>
            </>
          )}
          {card.status === 'ready' && card.detail.scope === 'phrase' && (
            <>
              <div className="inspector-headword-row">
                <span className="inspector-headword" lang="en">
                  {card.canonical}
                </span>
                <span className="vocab-pos">{card.detail.pos}</span>
              </div>
              <p className="inspector-translation">{card.meaning}</p>
              <div className="inspector-section">
                <div className="inspector-section-title">コアイメージ・ニュアンス</div>
                <p className="inspector-body">{card.detail.nuance}</p>
              </div>
              {card.detail.pattern && (
                <div className="inspector-section">
                  <div className="inspector-section-title">使い方の型・コロケーション</div>
                  <div className="inspector-pattern">{card.detail.pattern}</div>
                </div>
              )}
              {card.detail.exampleEn && (
                <div className="inspector-section">
                  <div className="inspector-section-title">応用例文</div>
                  <div className="inspector-example">
                    <p className="inspector-example-en" lang="en">
                      {card.detail.exampleEn}
                    </p>
                    {card.detail.exampleJa && (
                      <p className="inspector-example-ja">{card.detail.exampleJa}</p>
                    )}
                  </div>
                </div>
              )}
              <div className="inspector-footer">
                {targetSentence && (
                  <button
                    className="inspector-link"
                    onClick={() => requestExplain(card.sentenceId, targetSentence.source)}
                  >
                    文全体の訳と語句を見る →
                  </button>
                )}
                <button className="inspector-link" onClick={() => removeStudy(card.studyItemId)}>
                  記録を取り消す
                </button>
              </div>
            </>
          )}
        </div>
      )
    }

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
                const hovered = hover === sentence.id
                const active = activeCard?.sentenceId === sentence.id
                const activePhrase =
                  activeCard?.scope === 'phrase' && active ? activeCard.selection : null
                parts.push(
                  <span
                    key={sentence.id}
                    className="sentence"
                    data-sentence-id={sentence.id}
                    data-hover={hovered || undefined}
                    data-active={active || undefined}
                    onMouseEnter={() => onHover(sentence.id, true)}
                    onMouseLeave={() => onHover(sentence.id, false)}
                  >
                    {renderHighlightedSource(text, revisitHints, activePhrase)}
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
        <aside className="reading-side" lang="ja" aria-label="解説">
          <div className="reading-head">
            <div className="column-head">
              <span>解説</span>
            </div>
          </div>
          <div className="inspector-panel">{renderInspector(activeCard)}</div>
        </aside>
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
