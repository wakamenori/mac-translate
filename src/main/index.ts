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
import {
  buildPrompt,
  buildSentencePrompt,
  decideDirection,
  guessDirection,
} from '../shared/prompts'
import { segmentDocument, taggedInput } from '../shared/segment'
import type { SessionStart } from '../shared/session'
import { TranslationState, type TranslationRequest } from './translation-state'
import {
  channels,
  type AppEvent,
  type AppSnapshot,
  type IPCResponse,
  type RequestChannel,
  type SentenceResult,
} from '../shared/ipc'
import { requestSchemas, type IPCRequest } from '../shared/ipc-requests'
import type { ShortcutStatus, Permissions } from '../shared/settings'
import { keyUpdatesSchema } from '../shared/settings-schema'

app.setName('Yakusu')
app.commandLine.appendSwitch('disable-features', 'MediaRouter')
let quitting = false
let window: BrowserWindow
let store: SettingsStore
let appliedLoginItem: boolean | undefined
let helper: HelperClient
let provider: ProviderService
const translation = new TranslationState(emit)
// The helper may still be restoring the clipboard after its generation is cancelled.
let nativeCaptureInFlight = false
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
function mark(name: string, current = trace) {
  if (current) current.times[name] ??= performance.now() - current.started
}
function finish(result: string, current = trace) {
  if (!current || current.result) return
  mark('done', current)
  current.result = result
  const session = translation.session
  if (current.generation === session.generation && 'raw' in session)
    current.outputChars = session.raw.length
  if (traceEnabled) {
    const { started: _started, ...record } = current
    void appendFile(join(userData, 'trace.jsonl'), JSON.stringify(record) + '\n', {
      mode: 0o600,
    }).catch(() => {})
  }
}
function abort(generation?: number) {
  if (translation.abort(generation)) finish('aborted')
}
function begin(start: SessionStart, started = performance.now()) {
  finish('aborted')
  const request = translation.begin(start)
  const current: Trace = {
    generation: request.id,
    started,
    at: new Date().toISOString(),
    times: {},
  }
  trace = current
  return { ...request, current }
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
  if (nativeCaptureInFlight || translation.session.kind === 'capturing') return
  provider.warm()
  const own = window.isFocused()
  const ownText = own ? ownSelection() : null
  const context = begin({ kind: 'capture' }, shortcutStarted)
  mark('captureStart')
  nativeCaptureInFlight = !own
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
  if (!own) nativeCaptureInFlight = false
  mark('captureEnd', context.current)
  context.current.captureReason = result.ok ? 'ok' : result.reason
  if (!translation.isCurrent(context)) return
  if (result.ok) {
    void translate(result.text, context).catch(() => log('translation-failed'))
    bringForward()
  } else {
    translation.update(context, { kind: 'reset' })
    finish('capture-' + result.reason, context.current)
    bringForward(true)
    if (result.reason === 'no-permission') {
      await refreshPermissions()
      if (translation.isCurrent(context)) emit({ kind: 'openSettings' })
    }
  }
}
async function translate(source: string, capture?: TranslationRequest & { current: Trace }) {
  const started = performance.now()
  const chars = Array.from(source)
  const input = chars.slice(0, 10000).join('')
  const start: SessionStart = input.trim()
    ? { kind: 'input', source: input, truncated: input.length !== source.length }
    : { kind: 'reset' }
  const context = capture ?? begin(start, started)
  if (capture) translation.update(capture, start)
  const { signal, current } = context
  if (start.kind === 'reset') {
    finish('empty', current)
    return
  }
  const settings = store.get()
  provider.warm()
  const detection =
    chars.length >= 5
      ? await helper.request('detectLanguage', chars.slice(0, 1200).join(''), 25).catch(() => null)
      : null
  if (!translation.isCurrent(context)) return
  const direction = decideDirection(input, settings, detection)
  const prompt = buildPrompt(input, settings, direction)
  current.inputChars = input.length
  try {
    await provider.translate({
      input: taggedInput(segmentDocument(input)),
      system: prompt.system,
      direction,
      signal,
      hooks: {
        meta: (meta) => {
          current.model = meta.model
          translation.update(context, { kind: 'meta', meta })
        },
        text: (text) => translation.update(context, { kind: 'text', text }),
        mark: (event, model) => {
          current.model = model
          mark(event, current)
        },
      },
    })
    if (!translation.isCurrent(context)) return
    const parsed = translation.completeOutput()
    if (!parsed?.translation) throw new ProviderError('refused')
    translation.update(context, {
      kind: 'done',
      direction: parsed.direction ?? direction ?? guessDirection(input, settings, detection),
    })
    finish('done', current)
  } catch (error) {
    if (!translation.isCurrent(context)) return
    const code = error instanceof ProviderError ? error.code : 'network'
    const message =
      code === 'keys'
        ? 'APIキーを設定すると翻訳できます'
        : code === 'refused'
          ? 'この内容は翻訳できませんでした'
          : code === 'truncated'
            ? '通信が途中で切れました。もう一度お試しください'
            : '接続できませんでした。少し待ってお試しください'
    translation.update(context, {
      kind: 'error',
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
    translation: translation.display(),
  }
}
const settingsSaveError = '設定を保存できませんでした。キーとショートカットを確認してください。'

function handleRequest<K extends RequestChannel>(
  channel: K,
  callback: (input: IPCRequest<K>) => Promise<IPCResponse<K>> | IPCResponse<K>,
) {
  ipcMain.handle(channel, (event, ...args: unknown[]) => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
      throw new Error('invalid-sender')
    const request = requestSchemas[channel].safeParse(args[0])
    if (args.length > 1 || !request.success)
      throw new Error(channel === channels.settings ? settingsSaveError : 'invalid-request')
    return callback(request.data)
  })
}
async function copyText(text = translation.completeOutput()?.translation) {
  if (!text) return
  await clipboard.writeText(text)
  emit({ kind: 'copied' })
}
const sentenceFailure = {
  keys: 'APIキーを設定すると翻訳できます',
  refused: 'この文は翻訳できませんでした',
  truncated: '通信が途中で切れました。もう一度お試しください',
  network: '接続できませんでした。少し待ってお試しください',
  api: '接続できませんでした。少し待ってお試しください',
} satisfies Record<ProviderError['code'], string>
async function translateSentence(
  request: IPCRequest<typeof channels.sentence>,
): Promise<SentenceResult> {
  const prompt = buildSentencePrompt(request)
  let text = ''
  try {
    await provider.translate({
      input: prompt.input,
      system: prompt.system,
      direction: request.direction,
      signal: new AbortController().signal,
      hooks: {
        meta: () => {},
        mark: () => {},
        text: (chunk) => {
          text += chunk
          if (!'<<refused>>'.startsWith(text.trim()))
            emit({ kind: 'sentence', id: request.id, text: text.trim() })
        },
      },
    })
  } catch (error) {
    const code = error instanceof ProviderError ? error.code : 'network'
    log('sentence-' + code)
    return { ok: false, message: sentenceFailure[code] }
  }
  const result = text.trim()
  if (!result || result.startsWith('<<refused>>'))
    return { ok: false, message: sentenceFailure.refused }
  return { ok: true, text: result }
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
  handleRequest(channels.get, () => snapshot())
  handleRequest(channels.settings, async (update) => {
    try {
      await store.save(update)
    } catch {
      throw new Error(settingsSaveError)
    }
    syncLoginItem()
    nativeTheme.themeSource = store.get().appearance
    refreshShortcuts()
    return snapshot()
  })
  handleRequest(channels.start, (text) => {
    void translate(text).catch(() => log('translation-failed'))
  })
  handleRequest(channels.recording, ({ id, active }) => {
    if (active) startShortcutRecording(id)
    else endShortcutRecording(id)
  })
  handleRequest(channels.display, () => translation.display())
  handleRequest(channels.abort, (generation) => abort(generation))
  handleRequest(channels.copy, (text) => copyText(text))
  handleRequest(channels.sentence, (request) => translateSentence(request))
  handleRequest(channels.permissions, () =>
    shell.openExternal(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
    ),
  )
  handleRequest(channels.link, (url) => shell.openExternal(url))
  handleRequest(channels.selection, ({ id, text }) => {
    selectionWaiters.get(id)?.(text)
  })
}
const boundsSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number().min(900),
  height: z.number().min(580),
})
function saveWindowBounds() {
  void writeFile(join(userData, 'window.json'), JSON.stringify(window.getBounds()), {
    mode: 0o600,
  }).catch(() => log('window-bounds-save-failed'))
}
async function createWindow() {
  let bounds = { width: 1100, height: 760 }
  try {
    bounds = boundsSchema.parse(JSON.parse(await readFile(join(userData, 'window.json'), 'utf8')))
  } catch {
    /* First launch uses the default bounds. */
  }
  window = new BrowserWindow({
    ...bounds,
    minWidth: 900,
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
                  emit({ kind: 'copy' })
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
