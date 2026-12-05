import {
  app,
  BrowserWindow,
  Menu,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  nativeTheme,
  shell,
  powerMonitor,
  screen,
  session as electronSession,
} from 'electron'
import { spawn } from 'node:child_process'
import { appendFile, readFile, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { parseEnv } from 'node:util'
import { z } from 'zod'
import { HelperClient } from './helper'
import { SettingsStore } from './settings'
import { ProviderError, ProviderService } from './provider'
import { buildPrompt, decideDirection, guessDirection, inputKind } from '../shared/prompts'
import { hasBulletLines, parseOutput } from '../shared/parser'
import {
  initialSession,
  sessionReducer,
  type SessionAction,
  type TranslationSession,
  type KeyPhraseState,
  type Meta,
} from '../shared/session'
import { channels, type AppEvent, type AppSnapshot, type IPCContract } from '../shared/ipc'
import type { ShortcutStatus, Permissions } from '../shared/settings'
import { keyUpdatesSchema, settingsUpdateSchema } from '../shared/settings-schema'

app.setName('Yakusu')
app.commandLine.appendSwitch('disable-features', 'MediaRouter')
let quitting = false
let window: BrowserWindow
let store: SettingsStore
let appliedLoginItem: boolean | undefined
let helper: HelperClient
let provider: ProviderService
let generation = 0
let session: TranslationSession = initialSession
let phrase: KeyPhraseState = { kind: 'idle', generation: 0 }
let controller: AbortController | null = null
let capturing = false
let permissions: Permissions = { accessibility: false, postEvent: false }
let shortcuts: ShortcutStatus = {
  quick: { accelerator: '', registered: false },
  open: { accelerator: '', registered: false },
}
let shortcutRecording: { id: string; visibilityCheck: ReturnType<typeof setInterval> } | null = null
type Trace = {
  generation: number
  started: number
  at: string
  times: Record<string, number>
  captureReason?: string
  model?: string
  inputChars?: number
  outputChars?: number
  result?: string
}
let trace: Trace | null = null
const traceEnabled = process.env.YAKUSU_TRACE === '1'
const userData = app.getPath('userData')
const writeDiagnostic = (event: string) =>
  appendFile(join(userData, 'app.log'), `${new Date().toISOString()} ${event}\n`, {
    mode: 0o600,
  })
const log = (event: string) => {
  void writeDiagnostic(event).catch(() => {})
}
function emit(event: AppEvent) {
  const contents = window && !window.isDestroyed() ? window.webContents : undefined
  if (contents && !contents.isDestroyed() && !contents.isCrashed())
    contents.send(channels.event, event)
}
function action(value: SessionAction) {
  session = sessionReducer(session, value)
  emit({ kind: 'session', action: value })
}
function keyPhrase(state: KeyPhraseState) {
  if (state.generation !== generation) return
  phrase = state
  emit({ kind: 'keyPhrase', state })
}
function mark(name: string, current = trace) {
  if (current) current.times[name] ??= performance.now() - current.started
}
function finish(result: string, current = trace) {
  if (!current || current.result) return
  mark('done', current)
  current.result = result
  if (current.generation === session.generation && 'raw' in session)
    current.outputChars = session.raw.length
  if (traceEnabled) {
    const { started: _started, ...record } = current
    void appendFile(join(userData, 'trace.jsonl'), JSON.stringify(record) + '\n', {
      mode: 0o600,
    }).catch(() => {})
  }
}
function abort() {
  controller?.abort()
  controller = null
  action({ kind: 'abort', generation })
  if (phrase.kind === 'loading') keyPhrase({ kind: 'idle', generation })
  finish('aborted')
}
function begin(capture: boolean, started = performance.now()) {
  abort()
  generation++
  trace = { generation, started, at: new Date().toISOString(), times: {} }
  controller = new AbortController()
  keyPhrase({ kind: 'idle', generation })
  if (capture) action({ kind: 'capture', generation })
  return { id: generation, signal: controller.signal, current: trace }
}
function bringForward(clear = false) {
  if (window.isDestroyed()) return
  ensureOnScreen()
  if (window.isMinimized()) window.restore()
  window.show()
  app.focus({ steal: true })
  window.focus()
  mark('windowShown')
  emit({ kind: 'focusInput', clear })
}
function ensureOnScreen() {
  if (window.isDestroyed()) return
  const bounds = window.getBounds()
  if (
    screen.getAllDisplays().some((display) => {
      const a = display.workArea
      return (
        bounds.x < a.x + a.width - 80 &&
        bounds.x + bounds.width > a.x + 80 &&
        bounds.y < a.y + a.height - 50 &&
        bounds.y + bounds.height > a.y + 50
      )
    })
  )
    return
  const a = screen.getPrimaryDisplay().workArea
  window.setBounds({
    x: a.x + 40,
    y: a.y + 40,
    width: Math.min(bounds.width, a.width),
    height: Math.min(bounds.height, a.height),
  })
}
async function refreshPermissions() {
  permissions = await helper
    .request('permissions')
    .catch(() => ({ accessibility: false, postEvent: false }))
}
function refreshShortcuts(rebind = false) {
  if (shortcutRecording !== null || quitting) return
  const settings = store.get()
  const quick = process.env.YAKUSU_SHORTCUT || settings.shortcuts.quick
  const open = settings.shortcuts.open
  const keepRegistrations =
    !rebind && shortcuts.quick.accelerator === quick && shortcuts.open.accelerator === open
  if (!keepRegistrations) globalShortcut.unregisterAll()
  const register = (accelerator: string, callback: () => void) => {
    try {
      return globalShortcut.register(accelerator, callback)
    } catch {
      return false
    }
  }
  const refresh = (key: keyof ShortcutStatus, accelerator: string, callback: () => void) => {
    const previous = shortcuts[key]
    const registered =
      keepRegistrations && previous.registered && globalShortcut.isRegistered(accelerator)
    return { accelerator, registered: registered || register(accelerator, callback) }
  }
  shortcuts = {
    quick: refresh('quick', quick, () => {
      if (!window.isDestroyed()) void quickTranslate().catch(() => log('quick-translation-failed'))
    }),
    open: refresh('open', open, () => {
      if (window.isDestroyed()) return
      if (window.isFocused()) hideWindow()
      else bringForward()
    }),
  }
  if (!shortcuts.quick.registered) log('quick-shortcut-registration-failed')
  if (!shortcuts.open.registered) log('open-shortcut-registration-failed')
  emit({ kind: 'settings' })
}
function startShortcutRecording(id: string) {
  if (quitting || !window.isVisible() || window.isMinimized())
    throw new Error('shortcut-recording-unavailable')
  if (shortcutRecording) {
    shortcutRecording.id = id
    return
  }
  globalShortcut.unregisterAll()
  // Electron can omit the hide event when a macOS window is in the background.
  const visibilityCheck = setInterval(() => {
    if (window.isDestroyed() || !window.isVisible() || window.isMinimized()) endShortcutRecording()
  }, 100)
  shortcutRecording = { id, visibilityCheck }
}
function endShortcutRecording(id = shortcutRecording?.id) {
  const recording = shortcutRecording
  if (!recording || recording.id !== id) return
  clearInterval(recording.visibilityCheck)
  shortcutRecording = null
  refreshShortcuts()
  emit({ kind: 'shortcutRecordingEnded', id: recording.id })
}
function hideWindow() {
  if (window.isDestroyed()) return
  endShortcutRecording()
  window.hide()
}
let selectionId = 0
const selectionWaiters = new Map<number, (text: string) => void>()
function ownSelection() {
  const id = ++selectionId
  return new Promise<string>((resolve) => {
    const timer = setTimeout(() => {
      selectionWaiters.delete(id)
      resolve('')
    }, 200)
    selectionWaiters.set(id, (text) => {
      clearTimeout(timer)
      selectionWaiters.delete(id)
      resolve(text)
    })
    emit({ kind: 'selection', id })
  })
}
async function quickTranslate() {
  const shortcutStarted = performance.now()
  if (capturing) return
  capturing = true
  provider.warm()
  const own = window.isFocused()
  const ownText = own ? ownSelection() : null
  const context = begin(true, shortcutStarted)
  mark('captureStart')
  const capture = ownText
    ? ownText.then((text) =>
        text.trim() ? { ok: true as const, text } : { ok: false as const, reason: 'no-text' },
      )
    : helper
        .request('copySelection')
        .catch(() => ({ ok: false as const, reason: 'helper-unavailable' }))
  window.showInactive()
  mark('windowShown')
  const result = await capture
  capturing = false
  mark('captureEnd', context.current)
  context.current.captureReason = result.ok ? 'ok' : result.reason
  if (context.id !== generation || context.signal.aborted) return
  if (result.ok) {
    void translate(result.text, context).catch(() => log('translation-failed'))
    bringForward()
  } else {
    action({ kind: 'reset', generation })
    finish('capture-' + result.reason, context.current)
    bringForward(true)
    if (result.reason === 'no-permission') {
      await refreshPermissions()
      emit({ kind: 'openSettings' })
    }
  }
}
async function translate(source: string, context = begin(false)) {
  const { id, signal, current } = context
  const input = Array.from(source).slice(0, 10000).join('')
  const truncated = input.length !== source.length
  if (!input.trim()) {
    action({ kind: 'reset', generation: id })
    finish('empty', current)
    return
  }
  const settings = store.get()
  provider.warm()
  const detection =
    Array.from(input).length >= 5
      ? await helper
          .request('detectLanguage', Array.from(input).slice(0, 1200).join(''), 25)
          .catch(() => null)
      : null
  if (id !== generation || signal.aborted) return
  const direction = decideDirection(input, settings, detection)
  const prompt = buildPrompt(input, settings, direction)
  current.inputChars = input.length
  try {
    let frameReady = false
    const pendingMeta: Meta[] = []
    const request = provider.translate({
      input,
      system: prompt.system,
      direction,
      signal,
      hooks: {
        meta: (meta) => {
          current.model = meta.model
          if (frameReady) action({ kind: 'meta', generation: id, meta })
          else pendingMeta.push(meta)
        },
        text: (text) => action({ kind: 'text', generation: id, text }),
        mark: (event, model) => {
          current.model = model
          mark(event, current)
        },
      },
    })
    action({ kind: 'input', generation: id, source: input, truncated })
    frameReady = true
    for (const meta of pendingMeta) action({ kind: 'meta', generation: id, meta })
    await request
    if (id !== generation || signal.aborted) return
    const parsed = 'raw' in session ? parseOutput(session.raw, true, hasBulletLines(input)) : null
    if (!parsed?.translation) throw new ProviderError('refused')
    if ('meta' in session && session.meta)
      action({
        kind: 'meta',
        generation: id,
        meta: {
          ...session.meta,
          direction: parsed.direction ?? direction ?? guessDirection(input, settings, detection),
        },
      })
    action({ kind: 'done', generation: id })
    finish('done', current)
    if (inputKind(input) === 'word') {
      keyPhrase({ kind: 'loading', generation: id })
      try {
        keyPhrase({
          kind: 'ready',
          generation: id,
          value: await provider.keyPhrase(input, settings, signal),
        })
      } catch {
        if (!signal.aborted)
          keyPhrase({
            kind: 'failed',
            generation: id,
            message: 'キーフレーズを取得できませんでした',
          })
      }
    }
  } catch (error) {
    if (id !== generation || signal.aborted) return
    const code = error instanceof ProviderError ? error.code : 'network'
    const message =
      code === 'keys'
        ? 'APIキーを設定すると翻訳できます'
        : code === 'refused'
          ? 'この内容は翻訳できませんでした'
          : code === 'truncated'
            ? '通信が途中で切れました。もう一度お試しください'
            : '接続できませんでした。少し待ってお試しください'
    action({
      kind: 'error',
      generation: id,
      message,
      retryable: code !== 'refused',
      missingKeys: code === 'keys',
    })
    finish(code, current)
    log('translation-' + code)
  }
}
async function snapshot(): Promise<AppSnapshot> {
  await Promise.all([refreshPermissions(), store.unlock()])
  const settings = store.get()
  return {
    settings,
    keys: store.keyAvailability(),
    loginItemPending: appliedLoginItem !== settings.launchAtLogin,
    shortcuts,
    permissions,
    session,
    keyPhrase: phrase,
  }
}
function handle<K extends keyof IPCContract>(
  channel: K,
  callback: (input: unknown) => Promise<IPCContract[K]['response']> | IPCContract[K]['response'],
) {
  ipcMain.handle(channel, (event, input: unknown) => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
      throw new Error('invalid-sender')
    return callback(input)
  })
}
async function copyTranslation() {
  if (!('raw' in session)) return
  const text = parseOutput(session.raw, true, hasBulletLines(session.source)).translation
  if (text) {
    await clipboard.writeText(text)
    emit({ kind: 'copied' })
  }
}
function syncLoginItem() {
  const options = { args: ['--autostart'] }
  const openAtLogin = store.get().launchAtLogin
  const matches = (item: ReturnType<typeof app.getLoginItemSettings>) =>
    item.openAtLogin === openAtLogin && item.status !== 'requires-approval'
  let wasOpenedAtLogin = false
  try {
    const item = app.getLoginItemSettings(options)
    wasOpenedAtLogin = item.wasOpenedAtLogin
    if (matches(item)) appliedLoginItem = openAtLogin
    else {
      app.setLoginItemSettings({ ...options, openAtLogin })
      appliedLoginItem = matches(app.getLoginItemSettings(options)) ? openAtLogin : undefined
    }
  } catch {
    appliedLoginItem = undefined
  }
  if (appliedLoginItem === undefined) log('login-item-apply-failed')
  return wasOpenedAtLogin
}
function setupIPC() {
  handle(channels.get, () => snapshot())
  handle(channels.settings, async (input) => {
    try {
      await store.save(settingsUpdateSchema.parse(input))
    } catch {
      throw new Error('設定を保存できませんでした。キーとショートカットを確認してください。')
    }
    syncLoginItem()
    nativeTheme.themeSource = store.get().appearance
    refreshShortcuts()
    return snapshot()
  })
  handle(channels.start, (input) => {
    const text = z.string().max(1000000).parse(input)
    void translate(text).catch(() => log('translation-failed'))
  })
  handle(channels.recording, (input) => {
    const { id, active } = z.object({ id: z.uuid(), active: z.boolean() }).parse(input)
    if (active) startShortcutRecording(id)
    else endShortcutRecording(id)
  })
  handle(channels.abort, () => abort())
  handle(channels.copy, () => copyTranslation())
  handle(channels.permissions, () =>
    shell.openExternal(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
    ),
  )
  handle(channels.link, async (input) => {
    const url = z.string().url().parse(input)
    if (/^https?:\/\//i.test(url)) await shell.openExternal(url)
  })
  handle(channels.selection, (input) => {
    const { id, text } = z.object({ id: z.number(), text: z.string().max(1000000) }).parse(input)
    selectionWaiters.get(id)?.(text)
  })
}
const boundsSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number().min(640),
  height: z.number().min(580),
})
function saveWindowBounds() {
  void writeFile(join(userData, 'window.json'), JSON.stringify(window.getBounds()), {
    mode: 0o600,
  }).catch(() => log('window-bounds-save-failed'))
}
async function createWindow() {
  let bounds = { width: 700, height: 640 }
  try {
    bounds = boundsSchema.parse(JSON.parse(await readFile(join(userData, 'window.json'), 'utf8')))
  } catch {
    /* First launch uses the default bounds. */
  }
  window = new BrowserWindow({
    ...bounds,
    minWidth: 640,
    minHeight: 580,
    show: false,
    fullscreenable: false,
    title: 'Yakusu',
    titleBarStyle: 'hidden',
    trafficLightPosition: { x: 16, y: 15 },
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#131313' : '#fafafa',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      sandbox: true,
      backgroundThrottling: true,
    },
  })
  ensureOnScreen()
  window.on('close', (event) => {
    if (!quitting) {
      event.preventDefault()
      hideWindow()
    }
  })
  window.on('focus', () => {
    provider.warm()
    emit({ kind: 'focusInput', clear: false })
    void refreshPermissions()
      .then(() => emit({ kind: 'settings' }))
      .catch(() => log('permission-refresh-failed'))
  })
  window.on('blur', () => endShortcutRecording())
  window.on('hide', () => {
    endShortcutRecording()
    saveWindowBounds()
  })
  window.on('minimize', () => endShortcutRecording())
  window.webContents.on('destroyed', () => endShortcutRecording())
  window.webContents.on('render-process-gone', () => endShortcutRecording())
  window.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) endShortcutRecording()
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  setupIPC()
  if (process.env.ELECTRON_RENDERER_URL) await window.loadURL(process.env.ELECTRON_RENDERER_URL)
  else await window.loadFile(join(__dirname, '../renderer/index.html'))
}
class SettingsLoadError extends Error {}

async function main() {
  await mkdir(userData, { recursive: true })
  try {
    store = new SettingsStore(
      userData,
      app.isPackaged ? {} : { groq: process.env.GROQ_API_KEY, openai: process.env.OPENAI_API_KEY },
    )
  } catch {
    throw new SettingsLoadError()
  }
  if (importIndex >= 0) {
    const values = parseEnv(
      await readFile(
        z
          .string()
          .min(1)
          .parse(process.argv[importIndex + 1]),
        'utf8',
      ),
    )
    const keys = keyUpdatesSchema.parse({
      ...(values.GROQ_API_KEY ? { groq: values.GROQ_API_KEY } : {}),
      ...(values.OPENAI_API_KEY ? { openai: values.OPENAI_API_KEY } : {}),
    })
    await store.save({ keys })
    process.stdout.write(`Stored: ${Object.keys(keys).join(', ') || 'none'}\n`, () => app.exit(0))
    return
  }
  await store.migrate().catch(() => log('settings-migration-failed'))
  const wasOpenedAtLogin = syncLoginItem()
  await store.unlock()
  nativeTheme.themeSource = store.get().appearance
  const helperPath = app.isPackaged
    ? join(process.resourcesPath, 'bin/yakusu-helper')
    : join(app.getAppPath(), 'resources/bin/yakusu-helper')
  const startHelper = () => {
    const started = Date.now()
    const child = spawn(helperPath, [], { stdio: ['pipe', 'pipe', 'pipe'] })
    child.stderr.resume()
    helper = new HelperClient(child)
    // A helper that dies is replaced. One that dies within 5 s of starting is left dead, so a broken binary cannot spin.
    child.on('exit', () => {
      if (!quitting && Date.now() - started > 5000) {
        log('helper-restarted')
        startHelper()
      }
    })
  }
  startHelper()
  provider = new ProviderService(
    (p) => store.key(p),
    (url, init) => electronSession.defaultSession.fetch(url, init),
    (url) => electronSession.defaultSession.preconnect({ url, numSockets: 1 }),
  )
  await createWindow()
  refreshShortcuts()
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: 'Yakusu',
        submenu: [
          { label: 'Yakusuについて', role: 'about' },
          {
            label: '設定…',
            accelerator: 'Command+,',
            click: () => {
              bringForward()
              emit({ kind: 'openSettings' })
            },
          },
          { type: 'separator' },
          { label: 'Yakusuを隠す', role: 'hide' },
          { label: 'ほかを隠す', role: 'hideOthers' },
          { label: 'すべて表示', role: 'unhide' },
          { type: 'separator' },
          { label: 'Yakusuを終了', role: 'quit' },
        ],
      },
      {
        label: '編集',
        submenu: [
          { label: '取り消す', role: 'undo' },
          { label: 'やり直す', role: 'redo' },
          { type: 'separator' },
          { label: 'カット', role: 'cut' },
          {
            label: 'コピー',
            accelerator: 'Command+C',
            click: () => {
              void ownSelection()
                .then((text) => {
                  if (text) return window.webContents.copy()
                  return copyTranslation()
                })
                .catch(() => log('menu-copy-failed'))
            },
          },
          { label: 'ペースト', role: 'paste' },
          { label: 'すべて選択', role: 'selectAll' },
        ],
      },
      {
        label: 'ウィンドウ',
        submenu: [
          { label: 'しまう', role: 'minimize' },
          { label: '拡大する', role: 'zoom' },
          { label: '閉じる', accelerator: 'Command+W', click: hideWindow },
        ],
      },
    ]),
  )
  setTimeout(() => {
    void helper.request('detectLanguage', 'Warm up language recognition.').catch(() => {})
  }, 2000).unref()
  powerMonitor.on('resume', () => {
    refreshShortcuts(true)
    ensureOnScreen()
  })
  powerMonitor.on('shutdown', () => {
    quitting = true
    app.quit()
  })
  screen.on('display-removed', ensureOnScreen)
  screen.on('display-metrics-changed', ensureOnScreen)
  if (!process.argv.includes('--autostart') && !wasOpenedAtLogin) bringForward()
}
app.on('before-quit', () => {
  quitting = true
  endShortcutRecording()
  abort()
  globalShortcut.unregisterAll()
  if (window && !window.isDestroyed()) saveWindowBounds()
  helper?.stop()
})
app.on('window-all-closed', () => {})
app.on('activate', () => {
  if (window) bringForward()
})
const importIndex = process.argv.indexOf('--import-env')
if (!app.requestSingleInstanceLock()) {
  if (importIndex >= 0) {
    process.stderr.write('Yakusu is already running. Quit Yakusu and run the import again.\n', () =>
      app.exit(1),
    )
  } else app.quit()
} else {
  app.on('second-instance', (_event, args) => {
    if (window && !args.includes('--import-env')) bringForward()
  })
  void app
    .whenReady()
    .then(main)
    .catch(async (error: unknown) => {
      const settingsFailed = error instanceof SettingsLoadError
      await writeDiagnostic(settingsFailed ? 'settings-load-failed' : 'startup-failed').catch(
        () => {},
      )
      if (importIndex >= 0) {
        const message = settingsFailed
          ? 'Key import failed. Yakusu could not read its saved settings.\n'
          : 'Key import failed. Check the file and encryption availability.\n'
        process.stderr.write(message, () => app.exit(1))
      } else {
        dialog.showErrorBox(
          'Yakusuを起動できませんでした',
          settingsFailed
            ? '保存済みの設定を読み込めませんでした。設定ファイルの破損や、このバージョンが対応していない形式が原因の可能性があります。'
            : 'アプリの診断ログを確認してください。',
        )
        app.exit(1)
      }
    })
}
