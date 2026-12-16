import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { atom, useAtom } from 'jotai'
import type { AppSettings, AppSnapshot, Bridge, AppEvent } from '../../shared/ipc'
import { canAbort, initialDisplay, isBusy, type TranslationDisplay } from '../../shared/session'
import type { Side } from '../../shared/ipc-requests'
import { BilingualEditor, DraftEditor, formatSendKey } from './Editor'
import { ChatGPTSettings, UsageLink } from './ChatGPTSettings'
import { languageNames } from './language'
import {
  applySettingsPatch,
  defaultSettings,
  sameTranslation,
  type KeyUpdates,
  type Settings,
  type SettingsPatch,
} from '../../shared/settings'

declare global {
  interface Window {
    yakusu: Bridge
  }
}
const settingsAtom = atom<Settings>(defaultSettings)
const shortcutLabels: Record<keyof Settings['shortcuts'], string> = {
  quick: 'クイック翻訳',
  read: 'リーディング',
  open: 'アプリを開く',
}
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
    settings: 'M21 4h-7M10 4H3M21 12h-9M8 12H3M21 20h-5M12 20H3M14 2v4M8 10v4M16 18v4',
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
function needsSetup({ settings, keys }: AppSettings) {
  return settings.translation.kind === 'api' && !keys.openai && !keys.groq
}

function sourceViewport(canvas: HTMLElement) {
  const reader = canvas.querySelector<HTMLElement>('.reading-main')
  const viewport = reader ?? canvas
  const top =
    reader?.querySelector('.reading-head')?.getBoundingClientRect().bottom ??
    canvas.getBoundingClientRect().top
  const sentences = canvas.querySelectorAll<HTMLElement>(
    '.reading-main .sentence, .pair-cell.source .sentence',
  )
  return { viewport, top, sentences }
}

export function App() {
  const [session, setSession] = useState(initialDisplay)
  const [settings, setSettings] = useAtom(settingsAtom)
  const [snapshot, setSnapshot] = useState<AppSettings | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [toast, setToast] = useState('')
  const [visible, setVisible] = useState(!document.hidden)
  const [connectionError, setConnectionError] = useState('')
  const draftInput = useRef<HTMLTextAreaElement>(null)
  const canvas = useRef<HTMLElement>(null)
  const readingPosition = useRef<{
    generation: number
    sentenceId: string
    offset: number
    height: number
  } | null>(null)
  const latest = useRef(initialDisplay)
  const published = useRef(initialDisplay)
  const lastEscape = useRef<{ generation: number; time: number } | null>(null)
  const pendingRevision = useRef(0)
  const flushTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const targetText = 'columns' in session ? session.columns.target : ''
  const busy = isBusy(session)
  const showToast = (message: string, duration = 1800) => {
    setToast(message)
    if (toastTimer.current) clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToast(''), duration)
  }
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
    if (next.generation !== previous.generation) {
      if (toastTimer.current) clearTimeout(toastTimer.current)
      toastTimer.current = null
      setToast('')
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
    const refresh = async () => applySnapshot(await window.yakusu.getApp())
    const fetchDisplay = () => {
      clearFlush()
      if (!document.hidden)
        void window.yakusu
          .getTranslationDisplay()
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
        case 'study':
          setSnapshot((current) => current && { ...current, study: event.study })
          break
        case 'chatgptAccounts':
          setSnapshot((current) => current && { ...current, chatgptAccounts: event.accounts })
          break
        case 'copied':
          showToast('訳文をコピーしました', 1600)
          break
        case 'openSettings':
          setSettingsOpen(true)
          break
        case 'shortcutRecordingEnded':
          break
        case 'focusInput':
          draftInput.current?.focus({ preventScroll: true })
          break
        case 'selection':
          void window.yakusu
            .replySelection({ id: event.id, text: selectedText() })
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
        if (toastTimer.current) clearTimeout(toastTimer.current)
        toastTimer.current = null
        setToast('')
      } else {
        fetchDisplay()
        publish()
        draftInput.current?.focus({ preventScroll: true })
      }
    }
    document.addEventListener('visibilitychange', visibility)
    return () => {
      unsubscribe()
      document.removeEventListener('visibilitychange', visibility)
      clearFlush()
      if (toastTimer.current) clearTimeout(toastTimer.current)
    }
  }, [])
  useEffect(() => {
    document.documentElement.dataset.appearance = settings.appearance
  }, [settings.appearance])
  useEffect(() => {
    if (!snapshot || !needsSetup(snapshot) || snapshot.chatgptAccounts?.length !== 0) return
    const key = 'translation-setup-shown'
    if (!localStorage.getItem(key)) {
      localStorage.setItem(key, 'shown')
      setSettingsOpen(true)
    }
  }, [snapshot])
  useEffect(() => {
    if (session.kind === 'error' && session.action === 'settings') setSettingsOpen(true)
  }, [session.kind, session.generation])
  useEffect(() => {
    lastEscape.current = null
    if (!settingsOpen) draftInput.current?.focus({ preventScroll: true })
  }, [settingsOpen])
  const copy = (side: Side = 'target') => {
    void window.yakusu
      .copyTranslation(side)
      .catch(() => setConnectionError('コピーできませんでした'))
  }
  const abortTranslation = (generation: number) => {
    void window.yakusu
      .abortTranslation(generation)
      .catch(() => setConnectionError('翻訳を中断できませんでした'))
  }
  const mode = 'source' in session ? session.mode : null
  const copyLabel = mode === 'read' ? '全文訳をコピー' : '訳文をコピー'
  useLayoutEffect(() => {
    if (!canvas.current || !mode) return
    const { viewport, top, sentences } = sourceViewport(canvas.current)
    const position = readingPosition.current
    readingPosition.current = null
    const anchor =
      position?.generation === session.generation &&
      Array.from(sentences).find((node) => node.dataset.sentenceId === position.sentenceId)
    if (!anchor) {
      viewport.scrollTop = 0
      return
    }
    const rect = anchor.getBoundingClientRect()
    const offset =
      position.offset < 0 ? (position.offset * rect.height) / position.height : position.offset
    viewport.scrollTop += rect.top - top - offset
  }, [mode, session.generation])
  const toggleMode = () => {
    const current = latest.current
    if (!('source' in current)) return
    if (canvas.current) {
      const { viewport, top, sentences } = sourceViewport(canvas.current)
      const anchor =
        viewport.scrollTop > 0 &&
        Array.from(sentences).find((node) => node.getBoundingClientRect().bottom > top)
      readingPosition.current = null
      if (anchor && anchor.dataset.sentenceId) {
        const rect = anchor.getBoundingClientRect()
        readingPosition.current = {
          generation: current.generation,
          sentenceId: anchor.dataset.sentenceId,
          offset: rect.top - top,
          height: rect.height,
        }
      }
    }
    const mode = current.mode === 'read' ? 'translate' : 'read'
    void window.yakusu
      .setTranslationMode({ generation: current.generation, mode })
      .catch(() => setConnectionError('表示を切り替えられませんでした'))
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
          if (
            'activeInspectionId' in state &&
            state.activeInspectionId !== null &&
            state.mode === 'read'
          ) {
            void window.yakusu
              .selectInspection(null)
              .catch(() => setConnectionError('表示を更新できませんでした'))
          }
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
      if (settingsOpen) return
      if (event.metaKey && event.key.toLowerCase() === 'n' && 'source' in latest.current) {
        event.preventDefault()
        startOver()
      }
      if (
        event.metaKey &&
        !event.shiftKey &&
        !event.altKey &&
        !event.ctrlKey &&
        event.key.toLowerCase() === 'l' &&
        'source' in latest.current
      ) {
        event.preventDefault()
        toggleMode()
      }
      if (
        event.metaKey &&
        event.key.toLowerCase() === 'c' &&
        !selectedText() &&
        'columns' in latest.current &&
        latest.current.columns.target
      ) {
        event.preventDefault()
        copy()
      }
    }
    document.addEventListener('keydown', keydown)
    return () => document.removeEventListener('keydown', keydown)
  }, [settingsOpen])
  const startOver = () => {
    submit('')
  }
  const submit = (text: string) => {
    void window.yakusu
      .startTranslation(text)
      .catch(() => setConnectionError('送信できませんでした'))
  }
  const submitRead = (text: string) => {
    void window.yakusu.startReading(text).catch(() => setConnectionError('送信できませんでした'))
  }
  const copyCoachPrompt = () => {
    void window.yakusu
      .runStudyAction('copy-prompt')
      .then((res) => showToast(res.message))
      .catch(() => setConnectionError('プロンプトをコピーできませんでした'))
  }
  const sendShortcutLabel = formatSendKey(settings.sendKey)
  const quickShortcutLabel = formatShortcut(snapshot?.shortcuts.quick.accelerator ?? 'Command+U')
  const readShortcutLabel = formatShortcut(
    snapshot?.shortcuts.read.accelerator ?? 'Command+Shift+U',
  )
  const method = settings.translation
  const planReady =
    method.kind === 'chatgpt' &&
    snapshot?.chatgptAccounts?.some((a) => a.id === method.accountId && a.status === 'ready')
  const statusDotClass = busy
    ? 'status-dot working'
    : session.kind === 'done' && targetText
      ? 'status-dot ready'
      : 'status-dot idle'
  const missingPermissions = Boolean(
    snapshot && (!snapshot.permissions.accessibility || !snapshot.permissions.postEvent),
  )

  return (
    <div className={`app ${visible ? '' : 'hidden-app'}`}>
      <header className="header" inert={settingsOpen}>
        <div className="direction-bar">
          {'direction' in session ? (
            <>
              <strong>{languageNames[session.direction.source]}</strong>
              <span className="dir-arrow" aria-hidden="true">
                →
              </span>
              <strong>
                {session.mode === 'read' ? 'リーディング' : languageNames[session.direction.target]}
              </strong>
            </>
          ) : (
            <>
              <span>{languageNames.en}</span>
              <span className="dir-arrow" aria-hidden="true">
                ⇄
              </span>
              <span>{languageNames.ja}</span>
            </>
          )}
        </div>
        <div className="header-actions">
          {snapshot && needsSetup(snapshot) && (
            <button className="header-btn" onClick={() => setSettingsOpen(true)}>
              翻訳方法を設定
            </button>
          )}
          {method.kind === 'chatgpt' &&
            (planReady ? (
              <UsageLink className="header-btn plan-usage">ChatGPTプラン · 使用量</UsageLink>
            ) : (
              <button className="header-btn" onClick={() => setSettingsOpen(true)}>
                ChatGPTの連携を確認
              </button>
            ))}
          {snapshot && snapshot.study.learningCount > 0 && (
            <button
              className="header-btn study-review-btn"
              title="記録したつまずき表現からAI復習プロンプトをコピー"
              onClick={copyCoachPrompt}
            >
              <span>AI復習 ({snapshot.study.learningCount})</span>
            </button>
          )}
          {'source' in session && (
            <button
              className={`header-btn ${session.mode === 'read' ? 'mode-active' : ''}`}
              title={session.mode === 'read' ? '全文訳を表示 ⌘L' : '日本語を隠してリーディング ⌘L'}
              onClick={toggleMode}
            >
              <span>{session.mode === 'read' ? '全文訳を表示' : 'リーディング'}</span>
              <kbd className="kbd">⌘L</kbd>
            </button>
          )}
          {'source' in session && (
            <button className="header-btn" title="新しい文章を入力 ⌘N" onClick={startOver}>
              <span>新しい文章</span>
              <kbd className="kbd">⌘N</kbd>
            </button>
          )}
          <button
            className="header-btn"
            title={`${copyLabel} ⌘C`}
            aria-label={copyLabel}
            disabled={!targetText}
            onClick={() => copy()}
          >
            <Icon name="copy" size={14} />
            <span>{mode === 'read' ? copyLabel : 'コピー'}</span>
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

      {missingPermissions && (
        <button
          className="permission-banner"
          disabled={settingsOpen}
          onClick={() => setSettingsOpen(true)}
        >
          選択した文章をショートカットで翻訳するには、アクセシビリティ権限を許可してください →
        </button>
      )}

      <main
        ref={canvas}
        className="canvas"
        aria-label="翻訳の結果"
        aria-busy={busy}
        inert={settingsOpen}
      >
        {connectionError && (
          <p role="alert" className="error-card">
            {connectionError}
          </p>
        )}

        {!('source' in session) ? (
          session.kind !== 'capturing' && (
            <div className="reading-flow">
              <DraftEditor
                sendKey={settings.sendKey}
                onSubmit={submit}
                onSubmitRead={submitRead}
                firstInput={draftInput}
              />
              <p className="draft-hint">
                ほかのアプリで文章を選んで <kbd className="kbd">{quickShortcutLabel}</kbd>{' '}
                で全文対訳、<kbd className="kbd">{readShortcutLabel}</kbd>{' '}
                で日本語を隠してリーディングを開けます
              </p>
            </div>
          )
        ) : (
          <div className="reading-flow" key={session.generation}>
            {'truncated' in session && session.truncated && (
              <p className="notice">10,000字を超えたため、先頭の部分を翻訳しています</p>
            )}

            <BilingualEditor
              session={session}
              busy={busy}
              revisitHints={snapshot?.study.revisitHints ?? []}
              onCopy={copy}
              onConnectionError={setConnectionError}
            />

            {session.kind === 'error' && (
              <div role="alert" className="error-card">
                <p>{session.message}</p>
                {session.action === 'settings' && (
                  <button className="error-action-btn" onClick={() => setSettingsOpen(true)}>
                    設定をひらく
                  </button>
                )}
                {session.action === 'usage' && (
                  <UsageLink className="error-action-btn">使用量を確認</UsageLink>
                )}
                {session.action !== 'none' && (
                  <button
                    className="error-action-btn"
                    onClick={() =>
                      session.mode === 'read' ? submitRead(session.source) : submit(session.source)
                    }
                  >
                    もう一度
                  </button>
                )}
              </div>
            )}

            {'meta' in session && session.meta?.fallback && (
              <p className="provider-note">Groqで翻訳しています</p>
            )}
          </div>
        )}
      </main>

      <footer className="footer" inert={settingsOpen}>
        <div className="footer-left">
          <span className={statusDotClass} aria-hidden="true" />
          {busy ? (
            <span className="footer-status working">
              {session.kind === 'streaming' ? 'ほんやく中' : '考えています'}
            </span>
          ) : session.kind === 'aborted' || session.kind === 'capture-aborted' ? (
            <span className="footer-status">中断しました</span>
          ) : session.kind === 'done' && mode === 'read' && targetText ? (
            <span className="footer-status">全文訳の準備ができました</span>
          ) : session.kind === 'done' && targetText ? (
            <button className="footer-copy-btn" onClick={() => copy()}>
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
          {canAbort(session) ? (
            <button className="abort-btn" onClick={() => abortTranslation(session.generation)}>
              <span>中断する</span>
              <kbd className="kbd">Esc ×2</kbd>
            </button>
          ) : (
            <span className="footer-hint">
              {'source' in session
                ? session.mode === 'read'
                  ? '文をクリック · 単語をダブルクリック · 語句をドラッグで選択'
                  : '選択なしで ⌘C で訳文をコピー · ⌘L でリーディング'
                : `入力して ${sendShortcutLabel} で翻訳`}
            </span>
          )}
        </div>
      </footer>

      {toast && (
        <div className="copy-toast" role="status">
          {toast}
        </div>
      )}

      {settingsOpen && snapshot && (
        <SettingsPanel
          snapshot={{ ...snapshot, settings }}
          onClose={() => setSettingsOpen(false)}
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
  const [method, setMethod] = useState<Settings['translation'] | null>(
    needsSetup(snapshot) && snapshot.chatgptAccounts ? null : snapshot.settings.translation,
  )
  const usingPlan = method?.kind !== 'api'
  const changeMethod = method && !sameTranslation(method, snapshot.settings.translation)
  const canSave =
    method &&
    (method.kind === 'api' ||
      snapshot.chatgptAccounts?.some((a) => a.id === method.accountId && a.status === 'ready') ||
      (!changeMethod && Object.keys(changes).length > 0))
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
    void window.yakusu.setShortcutRecording({ id, active: false }).catch(() => {})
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
    void window.yakusu.setShortcutRecording({ id, active: true }).catch(() => {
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
    if (!method || !canSave) return
    setSaving(true)
    setMessage('')
    try {
      const keys: KeyUpdates = {
        ...(groq.trim() ? { groq } : {}),
        ...(openai.trim() ? { openai } : {}),
      }
      const next = await window.yakusu.saveSettings({
        settings: changeMethod ? { ...changes, translation: method } : changes,
        keys: usingPlan ? {} : keys,
      })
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
          <h2 id="translation-method">翻訳方法</h2>
          <div
            className="translation-method"
            role="radiogroup"
            aria-labelledby="translation-method"
          >
            <label>
              <input
                type="radio"
                name="method"
                value="api"
                checked={!usingPlan}
                onChange={() => {
                  setMethod({ kind: 'api' })
                  setMessage('')
                }}
              />
              APIキー
            </label>
            <label>
              <input
                type="radio"
                name="method"
                value="chatgpt"
                checked={usingPlan}
                onChange={() => {
                  setMethod(
                    snapshot.settings.translation.kind === 'chatgpt'
                      ? snapshot.settings.translation
                      : null,
                  )
                  setMessage('')
                }}
              />
              ChatGPTプラン
            </label>
          </div>
          {usingPlan ? (
            <ChatGPTSettings
              accounts={snapshot.chatgptAccounts}
              saved={snapshot.settings.translation}
              selection={method}
              onSelect={setMethod}
            />
          ) : (
            <>
              <p className="method-copy">
                OpenAIを優先し、利用できないときは設定済みのGroqに送信します。APIの利用料はChatGPTプランと別です。
              </p>
              <label className="key-field">
                OpenAI <span>{snapshot.keys.openai ? '設定済み' : '未設定'}</span>
                <input
                  type="password"
                  autoComplete="off"
                  value={openai}
                  onChange={(event) => setOpenai(event.target.value)}
                  placeholder="新しいキーを入力"
                />
              </label>
              <label className="key-field">
                Groq <span>{snapshot.keys.groq ? '設定済み' : '未設定'}</span>
                <input
                  type="password"
                  autoComplete="off"
                  value={groq}
                  onChange={(event) => setGroq(event.target.value)}
                  placeholder="予備のキーを入力"
                />
              </label>
            </>
          )}

          <h2>ショートカット</h2>
          {(['quick', 'read', 'open'] as const).map((key) => (
            <div className="shortcut-setting" key={key}>
              <label className="setting-row">
                {shortcutLabels[key]}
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

          <h2>英語学習とAI連携</h2>
          <p className="small muted">
            つまずき記録: 学習中 {snapshot.study.learningCount}件 · 定着済み{' '}
            {snapshot.study.masteredCount}件
          </p>
          <div className="study-settings-actions">
            <button
              className="secondary-button"
              onClick={() => {
                void window.yakusu
                  .runStudyAction('copy-prompt')
                  .then((res) => setMessage(res.message))
                  .catch(() => setMessage('プロンプトをコピーできませんでした'))
              }}
            >
              AI復習プロンプトをコピー
            </button>
            <button
              className="secondary-button"
              onClick={() => {
                void window.yakusu
                  .runStudyAction('copy-mcp')
                  .then((res) => setMessage(res.message))
                  .catch(() => setMessage('MCP設定をコピーできませんでした'))
              }}
            >
              MCP設定をコピー
            </button>
            <button
              className="secondary-button"
              onClick={() => {
                void window.yakusu
                  .runStudyAction('open-log')
                  .then((res) => setMessage(res.message))
                  .catch(() => setMessage('学習ログを開けませんでした'))
              }}
            >
              学習ログを表示
            </button>
          </div>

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
                .openPermissions()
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
            disabled={saving || !canSave}
          >
            {saving ? '保存中…' : '保存する'}
          </button>
        </footer>
      </aside>
    </div>
  )
}
