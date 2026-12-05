import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { atom, useAtom } from 'jotai'
import {
  channels,
  type AppSettings,
  type AppSnapshot,
  type Bridge,
  type AppEvent,
} from '../../shared/ipc'
import { canAbort, initialDisplay, type TranslationDisplay } from '../../shared/session'
import type { ParsedOutput } from '../../shared/parser'
import {
  applySettingsPatch,
  defaultSettings,
  type KeyUpdates,
  type Settings,
  type SettingsPatch,
} from '../../shared/settings'

declare global {
  interface Window {
    yakusu: Bridge
  }
}
const emptyOutput: ParsedOutput = { direction: null, translation: '', explanation: [] }
const settingsAtom = atom<Settings>(defaultSettings)
const inputAtom = atom('')
const displayLanguage = new Intl.DisplayNames(['ja'], { type: 'language' })
function languageName(code: string) {
  try {
    return displayLanguage.of(code) ?? code
  } catch {
    return code
  }
}
const languages = [
  'ja',
  'en',
  'zh',
  'zh-TW',
  'ko',
  'es',
  'fr',
  'de',
  'it',
  'pt',
  'ru',
  'ar',
  'hi',
  'vi',
  'th',
  'id',
  'uk',
]
function formatShortcut(accelerator: string) {
  return accelerator
    .replaceAll('Command', '⌘')
    .replaceAll('Control', '⌃')
    .replaceAll('Alt', '⌥')
    .replaceAll('Shift', '⇧')
    .replaceAll('+', ' ')
}
function selectedText(): string {
  const focused = document.activeElement
  if (focused instanceof HTMLInputElement && focused.type === 'password') return ''
  if (focused instanceof HTMLTextAreaElement || focused instanceof HTMLInputElement)
    return focused.value.slice(focused.selectionStart ?? 0, focused.selectionEnd ?? 0)
  return window.getSelection()?.toString() ?? ''
}
function Icon({ name, size = 15 }: { name: 'settings' | 'copy' | 'close'; size?: number }) {
  const paths = {
    settings:
      'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8M12 3v2m0 14v2M3 12h2m14 0h2M5.6 5.6 7 7m10 10 1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4',
    copy: 'M8 8h12v12H8zM16 8V4H4v12h4',
    close: 'm6 6 12 12M6 18 18 6',
  }
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  )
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
          void window.yakusu
            .invoke(channels.link, url)
            .catch(() => console.warn('open-link-failed'))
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

export function App() {
  const [session, setSession] = useState(initialDisplay)
  const [settings, setSettings] = useAtom(settingsAtom)
  const [input, setInput] = useAtom(inputAtom)
  const [snapshot, setSnapshot] = useState<AppSettings | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const [visible, setVisible] = useState(!document.hidden)
  const [connectionError, setConnectionError] = useState('')
  const textarea = useRef<HTMLTextAreaElement>(null)
  const latest = useRef(initialDisplay)
  const published = useRef(initialDisplay)
  const lastEscape = useRef<{ generation: number; time: number } | null>(null)
  const pendingRevision = useRef(0)
  const flushTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const parsed = 'output' in session ? session.output : emptyOutput
  const phrase = session.kind === 'done' ? session.dictionary : null
  const direction = parsed.direction ?? ('meta' in session ? session.meta?.direction : null)
  const busy =
    session.kind === 'capturing' || session.kind === 'requesting' || session.kind === 'streaming'
  const cancellable = canAbort(session)
  const clearFlush = () => {
    if (flushTimer.current) clearTimeout(flushTimer.current)
    flushTimer.current = null
  }
  const publish = () => {
    const next = latest.current
    const previous = published.current
    if (document.hidden || next === previous) return
    published.current = next
    setSession(next)
    if ('source' in next && (next.generation !== previous.generation || !('source' in previous)))
      setInput(next.source)
    if (next.generation !== previous.generation) {
      if (copyTimer.current) clearTimeout(copyTimer.current)
      copyTimer.current = null
      setCopied(false)
    }
  }
  const accept = (next: TranslationDisplay) => {
    if (next.revision <= latest.current.revision) return
    latest.current = next
    if (pendingRevision.current <= next.revision) clearFlush()
    publish()
  }
  const applySnapshot = ({ translation, ...settingsSnapshot }: AppSnapshot) => {
    setSnapshot(settingsSnapshot)
    setSettings(settingsSnapshot.settings)
    accept(translation)
  }
  useEffect(() => {
    const refresh = async () => applySnapshot(await window.yakusu.invoke(channels.get, undefined))
    const fetchDisplay = () => {
      clearFlush()
      if (!document.hidden)
        void window.yakusu
          .invoke(channels.display, undefined)
          .then(accept)
          .catch(() => console.warn('translation-display-failed'))
    }
    const unsubscribe = window.yakusu.subscribe((event: AppEvent) => {
      switch (event.kind) {
        case 'translation':
          accept(event.display)
          break
        case 'translationPending':
          pendingRevision.current = Math.max(pendingRevision.current, event.revision)
          if (!document.hidden && event.revision > latest.current.revision && !flushTimer.current) {
            flushTimer.current = setTimeout(fetchDisplay, 100)
          }
          break
        case 'settings':
          void refresh().catch(() => console.warn('settings-refresh-failed'))
          break
        case 'copied':
          setCopied(true)
          if (copyTimer.current) clearTimeout(copyTimer.current)
          copyTimer.current = setTimeout(() => setCopied(false), 1600)
          break
        case 'openSettings':
          setSettingsOpen(true)
          break
        case 'shortcutRecordingEnded':
          break
        case 'focusInput':
          if (event.clear) {
            setInput('')
            textarea.current?.setSelectionRange(0, 0)
          }
          textarea.current?.focus({ preventScroll: true })
          break
        case 'selection':
          void window.yakusu
            .invoke(channels.selection, { id: event.id, text: selectedText() })
            .catch(() => console.warn('selection-reply-failed'))
          break
      }
    })
    void refresh().catch(() =>
      setConnectionError('アプリに接続できませんでした。開き直してください'),
    )
    const visibility = () => {
      setVisible(!document.hidden)
      if (document.hidden) {
        clearFlush()
        lastEscape.current = null
        if (copyTimer.current) clearTimeout(copyTimer.current)
        copyTimer.current = null
        setCopied(false)
      } else {
        fetchDisplay()
        publish()
        textarea.current?.focus({ preventScroll: true })
      }
    }
    document.addEventListener('visibilitychange', visibility)
    return () => {
      unsubscribe()
      document.removeEventListener('visibilitychange', visibility)
      clearFlush()
      if (copyTimer.current) clearTimeout(copyTimer.current)
    }
  }, [])
  useLayoutEffect(() => {
    const el = textarea.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(112, Math.max(22, el.scrollHeight))}px`
  }, [input])
  useEffect(() => {
    document.documentElement.dataset.appearance = settings.appearance
  }, [settings.appearance])
  useEffect(() => {
    if (session.kind === 'error' && session.missingKeys) setSettingsOpen(true)
  }, [session.kind])
  useEffect(() => {
    lastEscape.current = null
  }, [settingsOpen])
  const copy = () => {
    if (!parsed.translation) return
    void window.yakusu
      .invoke(channels.copy, undefined)
      .then(() => {
        setCopied(true)
        if (copyTimer.current) clearTimeout(copyTimer.current)
        copyTimer.current = setTimeout(() => setCopied(false), 1600)
      })
      .catch(() => setConnectionError('コピーできませんでした'))
  }
  const abortTranslation = (generation: number) => {
    void window.yakusu
      .invoke(channels.abort, generation)
      .catch(() => setConnectionError('翻訳を中断できませんでした'))
  }
  useEffect(() => {
    const keydown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return
      if (event.key === 'Escape') {
        if (event.repeat) return
        if (settingsOpen) {
          lastEscape.current = null
          setSettingsOpen(false)
          return
        }
        const state = latest.current
        if (!canAbort(state)) {
          lastEscape.current = null
          return
        }
        const time = performance.now()
        const previous = lastEscape.current
        if (previous?.generation === state.generation && time - previous.time < 500) {
          lastEscape.current = null
          abortTranslation(state.generation)
        } else {
          lastEscape.current = { generation: state.generation, time }
        }
      }
      if (
        event.metaKey &&
        event.key.toLowerCase() === 'c' &&
        !selectedText() &&
        parsed.translation
      ) {
        event.preventDefault()
        copy()
      }
    }
    document.addEventListener('keydown', keydown)
    return () => document.removeEventListener('keydown', keydown)
  }, [parsed.translation, settingsOpen])
  const submit = (text: string) => {
    void window.yakusu
      .invoke(channels.start, text)
      .catch(() => setConnectionError('送信できませんでした'))
  }
  const translateText = (text: string) => {
    if (!text.trim()) return
    setInput(text)
    submit(text)
  }
  const send = () => {
    if (input.trim()) submit(input)
  }
  const submitKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.key !== 'Enter') return
    if (
      settings.sendKey === 'enter'
        ? !event.shiftKey && !event.altKey && !event.ctrlKey
        : event.metaKey
    ) {
      event.preventDefault()
      send()
    }
  }
  const sendShortcutLabel = settings.sendKey === 'enter' ? 'Enter' : '⌘↵'
  const quickShortcutLabel = formatShortcut(snapshot?.shortcuts.quick.accelerator ?? 'Command+U')
  const statusDotClass = busy
    ? 'status-dot working'
    : session.kind === 'done' && parsed.translation
      ? 'status-dot ready'
      : 'status-dot idle'
  const missingPermissions = Boolean(
    snapshot && (!snapshot.permissions.accessibility || !snapshot.permissions.postEvent),
  )

  return (
    <div className={`app ${visible ? '' : 'hidden-app'}`}>
      <header className="header">
        <div className="direction-bar">
          {direction ? (
            <>
              <strong>{languageName(direction.source)}</strong>
              <span className="dir-arrow" aria-hidden="true">
                →
              </span>
              <strong>{languageName(direction.target)}</strong>
            </>
          ) : session.kind === 'idle' ? (
            <>
              <span>{languageName(settings.yourLanguage)}</span>
              <span className="dir-arrow" aria-hidden="true">
                ⇄
              </span>
              <span>{languageName(settings.translationLanguage)}</span>
            </>
          ) : busy ? (
            <>
              <span className="working-dot" aria-hidden="true" />
              <span>翻訳の準備中</span>
            </>
          ) : (
            <strong>翻訳</strong>
          )}
        </div>
        <div className="header-actions">
          <button
            className="header-btn"
            title="訳文をコピー ⌘C"
            aria-label="訳文をコピー"
            disabled={!parsed.translation}
            onClick={copy}
          >
            <Icon name="copy" size={14} />
            <span>コピー</span>
            <kbd className="kbd">⌘C</kbd>
          </button>
          <button
            className="header-icon-btn"
            title="設定 ⌘,"
            aria-label="設定"
            onClick={() => setSettingsOpen(true)}
          >
            <Icon name="settings" size={15} />
          </button>
        </div>
      </header>

      <div className="progress-track" aria-hidden="true">
        <div className={`progress-bar ${busy ? 'active' : ''}`} />
      </div>

      <section className="source-strip" aria-label="翻訳する文章">
        <span className="source-tag">原文</span>
        <textarea
          ref={textarea}
          id="source"
          className="source-input"
          rows={1}
          autoFocus
          value={input}
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={submitKey}
          placeholder={`ここに直接入力して翻訳 (${sendShortcutLabel})…`}
          spellCheck={false}
        />
        <button
          className="translate-btn"
          title="翻訳する"
          aria-label="翻訳する"
          disabled={!input.trim()}
          onClick={send}
        >
          <span>翻訳</span>
          <kbd className="kbd">{sendShortcutLabel}</kbd>
        </button>
      </section>

      {missingPermissions && (
        <button className="permission-banner" onClick={() => setSettingsOpen(true)}>
          選択した文章をショートカットで翻訳するには、アクセシビリティ権限を許可してください →
        </button>
      )}

      <main className="canvas" aria-label="翻訳の結果" aria-busy={busy}>
        {connectionError && (
          <p role="alert" className="error-card">
            {connectionError}
          </p>
        )}

        {session.kind === 'idle' ? (
          <div className="empty">
            <div className="empty-mark" aria-hidden="true">
              訳
            </div>
            <h1>ことばを、すっと。</h1>
            <p>
              上部に文章を入力するか、ほかのアプリで
              <br />
              テキストを選んでショートカットを押してください。
            </p>
            <kbd className="empty-kbd">{quickShortcutLabel}</kbd>
          </div>
        ) : (
          <div className="reading-flow" key={session.generation}>
            {'truncated' in session && session.truncated && (
              <p className="notice">10,000字を超えたため、先頭の部分を翻訳しています</p>
            )}

            <div className="translation-block">
              <div className="translation" lang={direction?.target}>
                <FadeText text={parsed.translation} />
              </div>
              {!parsed.translation && busy && (
                <div className="skeleton-lines" aria-hidden="true">
                  <div className="skeleton-line" />
                  <div className="skeleton-line short" />
                </div>
              )}
            </div>

            {parsed.explanation.length > 0 && (
              <section className="notes-section" aria-label="注釈・ニュアンス">
                <h2 className="notes-title">注釈・ニュアンス</h2>
                <ul className="explanation">
                  {parsed.explanation.map((line, index) => (
                    <li key={index}>
                      <span className="note-num" aria-hidden="true">
                        {String(index + 1).padStart(2, '0')}
                      </span>
                      <span className="note-text">
                        <FadeText text={line} />
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {phrase && phrase.kind !== 'idle' && (
              <section className="dict-section" aria-label="キーフレーズ">
                {phrase.kind === 'loading' ? (
                  <p className="muted small">キーフレーズを調べています…</p>
                ) : phrase.kind === 'failed' ? (
                  <p className="muted small">{phrase.message}</p>
                ) : (
                  <>
                    <div className="dict-head">
                      <span className="dict-word">{phrase.value.term}</span>
                      {phrase.value.phonetic && (
                        <span className="dict-ipa">{phrase.value.phonetic}</span>
                      )}
                      {phrase.value.partOfSpeech && (
                        <span className="dict-pos">{phrase.value.partOfSpeech}</span>
                      )}
                    </div>
                    <p className="dict-meaning">{phrase.value.meaning}</p>
                    {phrase.value.example && (
                      <div className="dict-example">
                        <div>{phrase.value.example}</div>
                        {phrase.value.exampleTranslation && (
                          <div className="dict-example-ja">{phrase.value.exampleTranslation}</div>
                        )}
                      </div>
                    )}
                    {phrase.value.synonyms.length > 0 && (
                      <div className="dict-synonyms">
                        <span className="dict-syn-label">類語</span>
                        {phrase.value.synonyms.map((syn, idx) => (
                          <span key={syn} className="dict-syn-item">
                            {idx > 0 && (
                              <span className="dict-syn-sep" aria-hidden="true">
                                ·
                              </span>
                            )}
                            <button className="syn-btn" onClick={() => translateText(syn)}>
                              {syn}
                            </button>
                          </span>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </section>
            )}

            {session.kind === 'error' && (
              <div role="alert" className="error-card">
                <p>{session.message}</p>
                {session.missingKeys ? (
                  <button className="error-action-btn" onClick={() => setSettingsOpen(true)}>
                    設定をひらく
                  </button>
                ) : (
                  session.retryable && (
                    <button className="error-action-btn" onClick={() => submit(session.source)}>
                      もう一度
                    </button>
                  )
                )}
              </div>
            )}

            {'meta' in session && session.meta?.fallback && (
              <p className="provider-note">OpenAIで翻訳しています</p>
            )}
          </div>
        )}
      </main>

      <footer className="footer">
        <div className="footer-left">
          <span className={statusDotClass} aria-hidden="true" />
          {busy ? (
            <span className="footer-status working">
              {session.kind === 'streaming' ? 'ほんやく中' : '考えています'}
            </span>
          ) : session.kind === 'aborted' || session.kind === 'capture-aborted' ? (
            <span className="footer-status">中断しました</span>
          ) : session.kind === 'done' && parsed.translation ? (
            <button className="footer-copy-btn" onClick={copy}>
              <span>コピー</span>
              <kbd className="kbd">⌘C</kbd>
            </button>
          ) : (
            <span className="footer-status">
              選択なしで <kbd className="kbd">⌘C</kbd> で訳文をコピー
            </span>
          )}
        </div>
        <div className="footer-right">
          {cancellable ? (
            <button className="abort-btn" onClick={() => abortTranslation(session.generation)}>
              <span>中断する</span>
              <kbd className="kbd">Esc ×2</kbd>
            </button>
          ) : (
            <span className="footer-hint">上部を編集してそのまま再翻訳できます</span>
          )}
        </div>
      </footer>

      {copied && (
        <div className="copy-toast" role="status">
          訳文をコピーしました
        </div>
      )}

      {settingsOpen && snapshot && (
        <SettingsPanel
          snapshot={{ ...snapshot, settings }}
          onClose={() => {
            setSettingsOpen(false)
            textarea.current?.focus({ preventScroll: true })
          }}
          onSave={applySnapshot}
        />
      )}
    </div>
  )
}

function SettingsPanel({
  snapshot,
  onClose,
  onSave,
}: {
  snapshot: AppSettings
  onClose: () => void
  onSave: (value: AppSnapshot) => void
}) {
  const [changes, setChanges] = useState<SettingsPatch>({})
  const draft = applySettingsPatch(snapshot.settings, changes)
  const [groq, setGroq] = useState(''),
    [openai, setOpenai] = useState('')
  const [recording, setRecording] = useState<keyof Settings['shortcuts'] | null>(null)
  const recordingId = useRef<string | null>(null)
  const [message, setMessage] = useState(''),
    [saving, setSaving] = useState(false)
  const change = <K extends Exclude<keyof Settings, 'shortcuts'>>(key: K, value: Settings[K]) =>
    setChanges((current) => ({ ...current, [key]: value }))
  const endRecording = () => {
    const id = recordingId.current
    if (id === null) return
    recordingId.current = null
    void window.yakusu.invoke(channels.recording, { id, active: false }).catch(() => {})
  }
  useLayoutEffect(() => {
    const unsubscribe = window.yakusu.subscribe((event) => {
      if (event.kind !== 'shortcutRecordingEnded' || event.id !== recordingId.current) return
      recordingId.current = null
      setRecording(null)
    })
    return () => {
      unsubscribe()
      endRecording()
    }
  }, [])
  const startRecording = (key: keyof Settings['shortcuts']) => {
    const id = crypto.randomUUID()
    recordingId.current = id
    setRecording(key)
    void window.yakusu.invoke(channels.recording, { id, active: true }).catch(() => {
      if (recordingId.current !== id) return
      recordingId.current = null
      setRecording(null)
      setMessage('ショートカットの記録を開始できませんでした')
    })
  }
  const finishRecording = () => {
    endRecording()
    setRecording(null)
  }
  const record = (event: KeyboardEvent, key: keyof Settings['shortcuts']) => {
    if (recording !== key) return
    event.preventDefault()
    event.stopPropagation()
    if (['Meta', 'Control', 'Shift', 'Alt'].includes(event.key)) return
    if (event.key === 'Escape') {
      finishRecording()
      return
    }
    const modifiers = [
      event.metaKey ? 'Command' : '',
      event.ctrlKey ? 'Control' : '',
      event.altKey ? 'Alt' : '',
      event.shiftKey ? 'Shift' : '',
    ].filter(Boolean)
    if (!modifiers.length) {
      setMessage('⌘などの修飾キーと組み合わせてください')
      return
    }
    const keyName = event.code.startsWith('Key')
      ? event.code.slice(3)
      : event.code.startsWith('Digit')
        ? event.code.slice(5)
        : event.key === ' '
          ? 'Space'
          : event.key.startsWith('Arrow')
            ? event.key.slice(5)
            : event.key
    setChanges((current) => ({
      ...current,
      shortcuts: { ...current.shortcuts, [key]: [...modifiers, keyName].join('+') },
    }))
    finishRecording()
  }
  const save = async () => {
    setSaving(true)
    setMessage('')
    try {
      const keys: KeyUpdates = {
        ...(groq.trim() ? { groq } : {}),
        ...(openai.trim() ? { openai } : {}),
      }
      const next = await window.yakusu.invoke(channels.settings, { settings: changes, keys })
      onSave(next)
      setChanges({})
      setGroq('')
      setOpenai('')
      setMessage('保存しました')
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="settings-backdrop" onClick={onClose}>
      <aside
        className="settings-panel"
        aria-label="設定"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="settings-header">
          <h1>設定</h1>
          <button
            className="header-icon-btn"
            title="設定を閉じる"
            aria-label="設定を閉じる"
            onClick={onClose}
          >
            <Icon name="close" size={16} />
          </button>
        </div>
        <div className="settings-body" inert={saving}>
          <h2>ことば</h2>
          {(['yourLanguage', 'translationLanguage'] as const).map((key, index) => (
            <label className="setting-row" key={key}>
              {index === 0 ? 'あなたの言語' : '翻訳言語'}
              <select value={draft[key]} onChange={(event) => change(key, event.target.value)}>
                {!languages.includes(draft[key]) && (
                  <option value={draft[key]}>{languageName(draft[key])}</option>
                )}
                {languages.map((code) => (
                  <option key={code} value={code}>
                    {languageName(code)}
                  </option>
                ))}
              </select>
            </label>
          ))}

          <h2>ショートカット</h2>
          {(['quick', 'open'] as const).map((key, index) => (
            <div className="shortcut-setting" key={key}>
              <label className="setting-row">
                {index === 0 ? 'クイック翻訳' : 'アプリを開く'}
                <button
                  className={`shortcut-btn ${recording === key ? 'recording' : ''}`}
                  onClick={(event) => {
                    event.currentTarget.focus()
                    startRecording(key)
                  }}
                  onBlur={() => {
                    if (recording === key) finishRecording()
                  }}
                  onKeyDown={(event) => record(event, key)}
                >
                  {recording === key ? 'キーを押してください' : draft.shortcuts[key]}
                </button>
              </label>
              <small className={snapshot.shortcuts[key].registered ? 'muted' : 'warning'}>
                {snapshot.shortcuts[key].registered
                  ? '登録済み'
                  : '登録できません。ほかのアプリと重なっていないか確認してください'}
                {snapshot.shortcuts[key].accelerator !== draft.shortcuts[key]
                  ? `　今回の起動: ${snapshot.shortcuts[key].accelerator}`
                  : ''}
              </small>
            </div>
          ))}

          <h2>使いかた</h2>
          <label className="setting-row">
            Enterで送信
            <input
              type="checkbox"
              checked={draft.sendKey === 'enter'}
              onChange={(event) => change('sendKey', event.target.checked ? 'enter' : 'mod-enter')}
            />
          </label>
          <label className="setting-row">
            ログイン時に起動
            <input
              type="checkbox"
              checked={draft.launchAtLogin}
              onChange={(event) => change('launchAtLogin', event.target.checked)}
            />
          </label>
          {snapshot.loginItemPending && (
            <p className="small warning" role="status">
              ログイン時の起動設定を反映できませんでした。次回の起動時に再試行します。
            </p>
          )}
          <label className="setting-row">
            外観
            <select
              value={draft.appearance}
              onChange={(event) => {
                const value = event.target.value
                if (value === 'system' || value === 'light' || value === 'dark')
                  change('appearance', value)
              }}
            >
              <option value="system">システム</option>
              <option value="light">ライト</option>
              <option value="dark">ダーク</option>
            </select>
          </label>

          <h2>APIキー</h2>
          <p className="muted small">
            キーはMacの暗号化機能で保存します。文章は翻訳先のプロバイダへ直接送ります。
          </p>
          <label className="key-field">
            Groq <span>{snapshot.keys.groq ? '設定済み' : '未設定'}</span>
            <input
              type="password"
              autoComplete="off"
              value={groq}
              onChange={(event) => setGroq(event.target.value)}
              placeholder="新しいキーを入力"
            />
          </label>
          <label className="key-field">
            OpenAI <span>{snapshot.keys.openai ? '設定済み' : '未設定'}</span>
            <input
              type="password"
              autoComplete="off"
              value={openai}
              onChange={(event) => setOpenai(event.target.value)}
              placeholder="予備のキーを入力"
            />
          </label>

          <h2>選択した文章を使う</h2>
          <p className="small muted">
            {snapshot.permissions.accessibility && snapshot.permissions.postEvent
              ? 'アクセシビリティの権限は有効です。'
              : 'システム設定の「デバイスの制御とデータへのアクセス」でYakusuを許可してください。'}
            <br />
            この権限は、翻訳する文章のコピーにだけ使います。
          </p>
          <button
            className="secondary-button"
            onClick={() => {
              void window.yakusu
                .invoke(channels.permissions, undefined)
                .catch(() => setMessage('システム設定を開けませんでした'))
            }}
          >
            システム設定をひらく
          </button>
        </div>
        <footer className="settings-footer">
          <span role="status">{message}</span>
          <button
            className="primary-button"
            onClick={() => {
              void save().catch(() => setMessage('保存できませんでした。もう一度お試しください'))
            }}
            disabled={saving}
          >
            {saving ? '保存中…' : '保存する'}
          </button>
        </footer>
      </aside>
    </div>
  )
}
