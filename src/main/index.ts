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
import { ProviderError, ProviderService, type Fetcher, type TranslationInput } from './provider'
import { ChatGPTAuth, ChatGPTAuthError } from './chatgpt-auth'
import { ChatGPTProvider, ChatGPTResponseError } from './chatgpt-provider'
import { StudyStore } from './study-store'
import { buildExplainPrompt, buildPrompt, directionFromText } from '../shared/prompts'
import { limitDocument, taggedInput } from '../shared/segment'
import type { Failure, SessionMode, SessionStart } from '../shared/session'
import { buildSocraticCoachPrompt, parseExplanation } from '../shared/study'
import { TranslationState, type TranslationRequest } from './translation-state'
import {
  channels,
  type AppEvent,
  type AppSnapshot,
  type ChatGPTResult,
  type IPCResponse,
  type RequestChannel,
  type StudyActionResult,
} from '../shared/ipc'
import { requestSchemas, type IPCRequest, type Side } from '../shared/ipc-requests'
import { sameTranslation, type ShortcutStatus, type Permissions } from '../shared/settings'
import { keyUpdatesSchema } from '../shared/settings-schema'

app.setName('Yakusu')
app.commandLine.appendSwitch('disable-features', 'MediaRouter')
let quitting = false
let window: BrowserWindow
let store: SettingsStore
let appliedLoginItem: boolean | undefined
let helper: HelperClient
let provider: ProviderService
let chatgptAuth: ChatGPTAuth | undefined
let chatgpt: ChatGPTProvider
const translation = new TranslationState(emit)
let helperMayOwnClipboard = false
let permissions: Permissions = { accessibility: false, postEvent: false }
let shortcuts: ShortcutStatus = {
  quick: { accelerator: '', registered: false },
  read: { accelerator: '', registered: false },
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
const studyStore = new StudyStore(join(userData, 'study'))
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
function bringForward() {
  if (window.isDestroyed()) return
  ensureOnScreen()
  if (window.isMinimized()) window.restore()
  window.show()
  app.focus({ steal: true })
  window.focus()
  mark('windowShown')
  emit({ kind: 'focusInput' })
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
  const read = process.env.YAKUSU_READ_SHORTCUT || settings.shortcuts.read
  const open = settings.shortcuts.open
  const keepRegistrations =
    !rebind &&
    shortcuts.quick.accelerator === quick &&
    shortcuts.read.accelerator === read &&
    shortcuts.open.accelerator === open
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
      if (!window.isDestroyed())
        void quickTranslate('translate').catch(() => log('quick-translation-failed'))
    }),
    read: refresh('read', read, () => {
      if (!window.isDestroyed())
        void quickTranslate('read').catch(() => log('read-translation-failed'))
    }),
    open: refresh('open', open, () => {
      if (window.isDestroyed()) return
      if (window.isFocused()) hideWindow()
      else bringForward()
    }),
  }
  if (!shortcuts.quick.registered) log('quick-shortcut-registration-failed')
  if (!shortcuts.read.registered) log('read-shortcut-registration-failed')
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
async function quickTranslate(mode: SessionMode = 'translate') {
  const shortcutStarted = performance.now()
  if (helperMayOwnClipboard || translation.session.kind === 'capturing') return
  warmAPI()
  const own = window.isFocused()
  const ownText = own ? ownSelection() : null
  const context = begin({ kind: 'capture', mode }, shortcutStarted)
  mark('captureStart')
  helperMayOwnClipboard = !own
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
  if (!own) helperMayOwnClipboard = false
  mark('captureEnd', context.current)
  context.current.captureReason = result.ok ? 'ok' : result.reason
  if (!translation.isCurrent(context)) return
  if (result.ok) {
    void translate(result.text, mode, context).catch(() => log('translation-failed'))
    bringForward()
  } else {
    translation.update(context, { kind: 'reset' })
    finish('capture-' + result.reason, context.current)
    bringForward()
    if (result.reason === 'no-permission') {
      await refreshPermissions()
      if (translation.isCurrent(context)) emit({ kind: 'openSettings' })
    }
  }
}

type FailureCode = ProviderError['code'] | Exclude<ChatGPTAuthError['code'], 'cancelled'>
const failures = {
  keys: { message: '設定でChatGPTプランを選ぶか、APIキーを入力してください', action: 'settings' },
  auth: {
    message:
      '設定でChatGPTにサインインし直してください。連携済みの場合は一度サインアウトしてください',
    action: 'settings',
  },
  registration: {
    message:
      'OpenAIがこの登録を受け付けませんでした。登録をやり直すには、サインアウト後に「このMacから登録を削除」を選んでください。',
    action: 'settings',
  },
  consent: { message: '設定でChatGPTプランの利用を許可してください', action: 'settings' },
  storage: {
    message: 'ChatGPTの認証情報を読み書きできません。キーチェーンを確認してください',
    action: 'settings',
  },
  limit: { message: 'ChatGPTプランまたはYakusuの利用上限に達しました', action: 'usage' },
  restricted: {
    message: 'このアカウントやワークスペースではChatGPTプランを利用できません',
    action: 'settings',
  },
  model: {
    message: 'このモデルは利用できません。設定でモデルを選び直してください',
    action: 'settings',
  },
  refused: { message: 'この内容は翻訳できませんでした', action: 'none' },
  truncated: { message: '通信が途中で切れました。もう一度お試しください', action: 'retry' },
  network: { message: '接続できませんでした。少し待ってお試しください', action: 'retry' },
  api: { message: '接続できませんでした。少し待ってお試しください', action: 'retry' },
} satisfies Record<FailureCode, Failure>

function failureCode(error: unknown): FailureCode {
  if (traceEnabled && error instanceof ChatGPTResponseError)
    log('chatgpt-response ' + JSON.stringify(error.diagnostic))
  if (error instanceof ProviderError) return error.code
  if (error instanceof ChatGPTAuthError) return error.code === 'cancelled' ? 'auth' : error.code
  return 'network'
}

function auth() {
  if (quitting) throw new ChatGPTAuthError('cancelled')
  if (!chatgptAuth) throw new ProviderError('storage')
  return chatgptAuth
}

function warmAPI() {
  const method = store.get().translation
  if (method.kind === 'api') provider.warm()
  else void chatgpt.warm(method).catch(() => {})
}

function requestTranslation(job: TranslationInput) {
  const method = store.get().translation
  if (method.kind === 'chatgpt') return chatgpt.translate(method, job)
  provider.warm()
  return provider.translate(job)
}

async function chatgptResult<T>(run: () => Promise<T>): Promise<ChatGPTResult<T>> {
  try {
    return { ok: true, value: await run() }
  } catch (error) {
    if (error instanceof ChatGPTAuthError && error.code === 'cancelled')
      return { ok: false, message: 'サインインをキャンセルしました' }
    return { ok: false, message: failures[failureCode(error)].message }
  }
}

async function translate(
  source: string,
  mode: SessionMode = 'translate',
  capture?: TranslationRequest & { current: Trace },
) {
  const started = performance.now()
  const input = limitDocument(source)
  const start = (
    input.trim()
      ? {
          kind: 'input',
          mode,
          source: input,
          direction: directionFromText(input),
          truncated: input.length !== source.length,
        }
      : { kind: 'reset' }
  ) satisfies SessionStart
  const context = capture ?? begin(start, started)
  if (capture) translation.update(capture, start)
  const { signal, current } = context
  if (start.kind === 'reset') {
    finish('empty', current)
    return
  }
  const system = buildPrompt(input, start.direction)
  current.inputChars = input.length
  try {
    await requestTranslation({
      input: taggedInput(translation.document),
      system,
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
    translation.update(context, { kind: 'done' })
    if (translation.session.kind !== 'done') throw new ProviderError('refused')
    finish('done', current)
  } catch (error) {
    if (!translation.isCurrent(context)) return
    const code = failureCode(error)
    translation.update(context, {
      kind: 'error',
      ...failures[code],
    })
    finish(code, current)
    log('translation-' + code)
  }
}
async function loadChatGPTAuth() {
  const service = auth()
  await service.load()
  return service
}

async function snapshot(): Promise<AppSnapshot> {
  const [service] = await Promise.all([
    loadChatGPTAuth().catch(() => null),
    refreshPermissions(),
    store.unlock(),
  ])
  const settings = store.get()
  return {
    settings,
    keys: store.keyAvailability(),
    chatgptAccounts: service?.accounts() ?? null,
    loginItemPending: appliedLoginItem !== settings.launchAtLogin,
    shortcuts,
    permissions,
    study: studyStore.summary(),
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
async function copyText(side: Side = 'target') {
  const display = translation.display()
  const text = 'columns' in display ? display.columns[side] : ''
  if (!text) return
  await clipboard.writeText(text)
  emit({ kind: 'copied' })
}
async function explainSelection(request: IPCRequest<typeof channels.explain>) {
  const job = translation.beginExplain(request.generation, request.sentenceId, request.selection)
  if (!job) return
  const prompt = buildExplainPrompt(job)
  let raw = ''
  try {
    await requestTranslation({
      input: prompt.input,
      system: prompt.system,
      signal: job.signal,
      hooks: {
        meta: () => {},
        mark: () => {},
        text: (chunk) => {
          raw += chunk
          if (!chunk.includes('\n')) return
          const lines = raw.slice(0, raw.lastIndexOf('\n'))
          const partial = parseExplanation(lines, job.selection, job.scope, job.sentenceTranslation)
          if (partial) {
            translation.update(job, { kind: 'explain-progress', id: job.cardId, partial })
          }
        },
      },
    })
    if (job.id !== translation.session.generation || job.signal.aborted) return
    const latestTranslation =
      job.sentenceTranslation ||
      (translation.session.kind === 'done'
        ? translation.sentenceTranslation(job.id, request.sentenceId)
        : '')
    const parsed = parseExplanation(raw, job.selection, job.scope, latestTranslation)
    if (!parsed || (parsed.detail.scope === 'sentence' && !parsed.detail.vocab.length))
      throw new ProviderError('refused')
    const saved = studyStore.addCapture({
      selection: job.selection,
      sentence: job.sentence,
      sentenceTranslation:
        job.scope === 'sentence' ? parsed.meaning : limitDocument(latestTranslation),
      contextBefore: job.before.join(' '),
      contextAfter: job.after.join(' '),
      meaning: parsed.meaning,
      canonical: parsed.canonical,
      category: parsed.category,
      explanation: parsed.explanation,
    })
    translation.completeExplain(job, {
      sentenceId: request.sentenceId,
      selection: job.selection,
      studyItemId: saved.id,
      ...parsed,
    })
    emit({ kind: 'study', study: studyStore.summary() })
  } catch (error) {
    if (job.id !== translation.session.generation || job.signal.aborted) return
    const code = failureCode(error)
    log('explain-' + code)
    const message = code === 'refused' ? 'この箇所は解説できませんでした' : failures[code].message
    translation.failExplain(job, message)
  }
}
async function runStudyAction(
  action: IPCRequest<typeof channels.studyAction>,
): Promise<StudyActionResult> {
  switch (action) {
    case 'copy-prompt': {
      const items = studyStore.listItems()
      if (items.length === 0) {
        return { ok: false, message: 'まだつまずき記録がありません' }
      }
      await clipboard.writeText(buildSocraticCoachPrompt(items))
      return { ok: true, message: 'AI復習プロンプトをコピーしました' }
    }
    case 'copy-mcp': {
      const entry = app.isPackaged
        ? join(process.resourcesPath, 'app.asar/out/main/mcp.js')
        : join(app.getAppPath(), 'out/main/mcp.js')
      const config = {
        mcpServers: {
          yakusu: {
            command: process.execPath,
            args: [entry],
            env: { ELECTRON_RUN_AS_NODE: '1' },
          },
        },
      }
      await clipboard.writeText(JSON.stringify(config, null, 2))
      return { ok: true, message: 'MCP設定JSONをコピーしました' }
    }
    case 'open-log': {
      const file = studyStore.ensureMarkdown()
      shell.showItemInFolder(file)
      return { ok: true, message: '学習ログをFinderで表示しました' }
    }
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
  handleRequest(channels.get, () => snapshot())
  handleRequest(channels.signIn, ({ accountId }) =>
    chatgptResult(async () => {
      const account = await auth().signIn(accountId)
      if (!quitting && window.isVisible()) bringForward()
      return account
    }),
  )
  handleRequest(channels.cancelSignIn, () => chatgptAuth?.cancel())
  handleRequest(channels.unlock, () => chatgptResult(() => auth().retryUnlock()))
  handleRequest(channels.forget, (id) =>
    chatgptResult(async () => {
      const account = auth()
        .accounts()
        .find((entry) => entry.id === id)
      if (!account || (account.status !== 'locked' && account.status !== 'signedOut'))
        throw new ChatGPTAuthError('auth')
      const { response } = await dialog.showMessageBox(window, {
        type: 'warning',
        message: `「${account.label}」の登録をこのMacから削除しますか？`,
        detail:
          'この操作は取り消せません。ChatGPT側の連携は解除されません。必要に応じてChatGPTの設定から解除してください。',
        buttons: ['キャンセル', '登録を削除'],
        defaultId: 0,
        cancelId: 0,
      })
      if (response !== 1) return false
      await auth().forget(id)
      return true
    }),
  )
  handleRequest(channels.signOut, (id) =>
    chatgptResult(() => {
      const method = store.get().translation
      if (method.kind === 'chatgpt' && method.accountId === id) {
        abort()
        chatgpt.close()
      }
      return auth().signOut(id)
    }),
  )
  handleRequest(channels.models, (id) => chatgptResult(() => chatgpt.models(id)))
  handleRequest(channels.settings, async (update) => {
    const previous = store.get().translation
    const method = update.settings?.translation
    if (
      method?.kind === 'chatgpt' &&
      !chatgptAuth?.accounts().some((a) => a.id === method.accountId && a.status === 'ready')
    )
      throw new Error(settingsSaveError)
    try {
      await store.save(update)
    } catch {
      throw new Error(settingsSaveError)
    }
    if (!sameTranslation(previous, store.get().translation)) {
      abort()
      chatgpt.close()
      warmAPI()
    }
    syncLoginItem()
    nativeTheme.themeSource = store.get().appearance
    refreshShortcuts()
    return snapshot()
  })
  handleRequest(channels.start, (text) => {
    void translate(text, 'translate').catch(() => log('translation-failed'))
  })
  handleRequest(channels.startRead, (text) => {
    void translate(text, 'read').catch(() => log('translation-failed'))
  })
  handleRequest(channels.mode, ({ generation, mode }) => {
    translation.setMode(generation, mode)
  })
  handleRequest(channels.inspect, (id) => {
    translation.selectInspection(translation.session.generation, id)
  })
  handleRequest(channels.recording, ({ id, active }) => {
    if (active) startShortcutRecording(id)
    else endShortcutRecording(id)
  })
  handleRequest(channels.display, () => translation.display())
  handleRequest(channels.abort, (generation) => abort(generation))
  handleRequest(channels.copy, (side) => copyText(side))
  handleRequest(channels.explain, (request) => explainSelection(request))
  handleRequest(channels.removeStudy, ({ itemId, generation }) => {
    studyStore.deleteCapture(itemId)
    translation.removeExplanation({
      studyItemId: itemId,
      ...(generation !== undefined ? { generation } : {}),
    })
    emit({ kind: 'study', study: studyStore.summary() })
  })
  handleRequest(channels.studyAction, (action) => runStudyAction(action))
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
async function readSavedBounds() {
  try {
    return boundsSchema.parse(JSON.parse(await readFile(join(userData, 'window.json'), 'utf8')))
  } catch {
    return { width: 1100, height: 760 }
  }
}
async function createWindow() {
  window = new BrowserWindow({
    ...(await readSavedBounds()),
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
    warmAPI()
    emit({ kind: 'focusInput' })
    try {
      emit({ kind: 'study', study: studyStore.summary() })
    } catch {
      log('study-refresh-failed')
    }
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
  window.webContents.on('render-process-gone', () => {
    chatgptAuth?.cancel()
    endShortcutRecording()
  })
  window.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) endShortcutRecording()
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  setupIPC()
  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL)
    await window.loadURL(process.env.ELECTRON_RENDERER_URL)
  else await window.loadFile(join(__dirname, '../renderer/index.html'))
}
class SettingsLoadError extends Error {}

const helperRestartMinUptimeMs = 5_000
function diedTooSoon(started: number) {
  return Date.now() - started <= helperRestartMinUptimeMs
}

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
    child.on('exit', () => {
      if (!quitting && !diedTooSoon(started)) {
        log('helper-restarted')
        startHelper()
      }
    })
  }
  startHelper()
  const request: Fetcher = (url, init) =>
    electronSession.defaultSession.fetch(url, {
      ...init,
      credentials: 'omit',
    })
  chatgptAuth = new ChatGPTAuth(
    userData,
    request,
    (url) => shell.openExternal(url),
    (accounts) => emit({ kind: 'chatgptAccounts', accounts }),
  )
  chatgpt = new ChatGPTProvider(
    (id, signal) => auth().accessToken(id, signal),
    request,
    (url) => electronSession.defaultSession.resolveProxy(url),
  )
  provider = new ProviderService(
    (p) => store.key(p),
    request,
    (url) => electronSession.defaultSession.preconnect({ url, numSockets: 1 }),
  )
  if (store.get().translation.kind === 'chatgpt') warmAPI()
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
                  return copyText()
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
  powerMonitor.on('suspend', () => chatgpt.close())
  powerMonitor.on('resume', () => {
    warmAPI()
    refreshShortcuts(true)
    ensureOnScreen()
  })
  powerMonitor.on('shutdown', () => app.quit())
  screen.on('display-removed', ensureOnScreen)
  screen.on('display-metrics-changed', ensureOnScreen)
  if (!process.argv.includes('--autostart') && !wasOpenedAtLogin) bringForward()
}
app.on('before-quit', (event) => {
  const pending = chatgptAuth?.settle()
  if (pending) {
    event.preventDefault()
    if (!quitting) void pending.then(() => app.quit()).catch(() => log('quit-failed'))
  }
  if (quitting) return
  quitting = true
  endShortcutRecording()
  chatgptAuth?.cancel()
  abort()
  chatgpt?.close()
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
