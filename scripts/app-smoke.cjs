const electron = require('electron')
const {
  app,
  BrowserWindow,
  clipboard,
  globalShortcut,
  Menu,
  powerMonitor,
  safeStorage,
  session: electronSession,
  shell,
} = electron
const { randomUUID } = require('node:crypto')
const { EventEmitter, once } = require('node:events')
const Module = require('node:module')
const { PassThrough } = require('node:stream')
const clipboardWrites = []
clipboard.writeText = (text) => {
  clipboardWrites.push(text)
}
const externalURLs = []
shell.openExternal = async (url) => {
  externalURLs.push(url)
}
const revealedFiles = []
shell.showItemInFolder = (file) => {
  revealedFiles.push(file)
}
const fs = require('node:fs')
const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = fs
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const assert = require('node:assert/strict')
const root = resolve(__dirname, '..')
const profile = mkdtempSync(join(tmpdir(), 'yakusu-smoke-'))
const snapshotPath = join(profile, 'settings.snapshot.json')
const quickShortcut = 'Command+Alt+Shift+F9'
const readShortcut = 'Command+Alt+Shift+F8'
const openShortcut = 'Command+Alt+Shift+F10'
const rawPreload = join(profile, 'ipc-smoke-preload.cjs')
writeFileSync(
  rawPreload,
  `const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('smokeInvoke', (channel, ...args) => ipcRenderer.invoke(channel, ...args))`,
)
app.setPath('userData', profile)
app.setPath('sessionData', profile)
const rename = fs.renameSync
let failSettingsRename = false
fs.renameSync = (from, to) => {
  if (failSettingsRename && to === snapshotPath) throw new Error('fake-private-save-error')
  rename(from, to)
}
const loginAttempts = []
app.getLoginItemSettings = () => ({
  openAtLogin: false,
  wasOpenedAtLogin: false,
  status: 'not-registered',
})
app.setLoginItemSettings = ({ openAtLogin }) => {
  loginAttempts.push({
    requested: openAtLogin,
    onDisk: JSON.parse(readFileSync(snapshotPath, 'utf8')).settings.launchAtLogin,
  })
  throw new Error('fake-private-login-error')
}
writeFileSync(join(profile, 'settings.json'), JSON.stringify({ shortcuts: { open: openShortcut } }))
app.getAppPath = () => root
app.commandLine.appendSwitch('disable-background-networking')
const keyless = process.argv.includes('--no-api-keys')
if (keyless) {
  delete process.env.GROQ_API_KEY
  delete process.env.OPENAI_API_KEY
} else {
  process.env.GROQ_API_KEY = 'smoke-fake-groq'
  process.env.OPENAI_API_KEY = 'smoke-fake-openai'
}
process.env.YAKUSU_SHORTCUT = quickShortcut
process.env.YAKUSU_READ_SHORTCUT = readShortcut
process.env.YAKUSU_TRACE = keyless ? '0' : '1'
delete process.env.ELECTRON_RENDERER_URL
const registeredShortcuts = new Map()
globalShortcut.register = (accelerator, handler) => {
  if (registeredShortcuts.has(accelerator)) return false
  registeredShortcuts.set(accelerator, handler)
  return true
}
globalShortcut.isRegistered = (accelerator) => registeredShortcuts.has(accelerator)
globalShortcut.unregisterAll = () => registeredShortcuts.clear()
const keyToStore = 'smoke-key-to-store'
const fakeCiphertext = Buffer.from('fake-ciphertext')
const encryptionAttempts = []
safeStorage.isAsyncEncryptionAvailable = async () => true
safeStorage.encryptStringAsync = async (text) => {
  encryptionAttempts.push(text)
  assert.equal(text, keyToStore)
  return fakeCiphertext
}
safeStorage.decryptStringAsync = async (ciphertext) => {
  assert.deepEqual(ciphertext, fakeCiphertext)
  return { result: keyToStore, shouldReEncrypt: false }
}
const calls = []
const unexpectedRequests = []
const helperRequests = []
require('node:child_process').spawn = (file) => {
  assert.equal(file, join(root, 'resources/bin/yakusu-helper'))
  const helper = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill() {
      this.emit('exit')
    },
  })
  helper.stdin.on('data', (data) => {
    const { id, op } = JSON.parse(data)
    helperRequests.push(op)
    assert.equal(op, 'permissions')
    const result = { accessibility: true, postEvent: true }
    helper.stdout.write(JSON.stringify({ id, result }) + '\n')
  })
  return helper
}
let failOpenAI = true
let finishSlowResponse
let finishSentence
let finishPhrase
let interruptDrag = true
const output = '[s1] 確認しました https://example.com/test'
const data = (text) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`
const fakeFetch = async (url, init) => {
  assert.ok(
    [
      'https://api.groq.com/openai/v1/chat/completions',
      'https://api.openai.com/v1/chat/completions',
    ].includes(url),
  )
  assert.equal(init.method, 'POST')
  const body = JSON.parse(init.body)
  if (body.messages[0].content.includes('[canonical]')) {
    const system = body.messages[0].content
    const sentence = system.includes('[item]')
    const reference = body.messages[1].content.includes('Reference sentence translation:')
    if (sentence) assert.equal(system.includes('[meaning]'), !reference)
    calls.push({ url, stream: body.stream, explanation: sentence ? 'sentence' : 'phrase' })
    const explainOutput = sentence
      ? [
          ...(reference ? [] : ['[meaning] これには見落としやすい注意点がある。']),
          '[canonical] subtle caveat',
          '[category] idiom',
          '[item] subtle caveat | 名詞句 | 見落としやすい注意点 | 表面上は目立たない留保条件を指します。',
          '[item] comes with | 句動詞 | 〜を伴う | ここでは条件が付くことを表します。',
          '[syntax] この文では、注意点が何に付随するかに注目します。',
        ].join('\n')
      : [
          '[meaning] 文脈上の意味',
          '[canonical] subtle caveat',
          '[category] idiom',
          '[pos] 名詞句・表現',
          '[nuance] 一見すると気づきにくい注意点を表す表現です。',
          '[pattern] have / carry a subtle caveat',
          '[example_en] The benchmark comes with a subtle caveat.',
          '[example_ja] そのベンチマークには見落としやすい注意点がある。',
        ].join('\n')
    if (sentence && body.messages[1].content.includes('Long context')) {
      const split = explainOutput.indexOf('[item] comes with')
      return new Response(
        new ReadableStream({
          start(controller) {
            const encoder = new TextEncoder()
            controller.enqueue(encoder.encode(data(explainOutput.slice(0, split))))
            finishSentence = () => {
              controller.enqueue(
                encoder.encode(data(explainOutput.slice(split)) + 'data: [DONE]\n\n'),
              )
              controller.close()
            }
          },
        }),
      )
    }
    if (body.messages[1].content.endsWith('Selected part:\nsubtle caveat')) {
      return new Promise((resolve) => {
        finishPhrase = () => resolve(new Response(data(explainOutput) + 'data: [DONE]\n\n'))
      })
    }
    if (interruptDrag && body.messages[1].content.endsWith('Selected part:\ndifferent condition')) {
      interruptDrag = false
      return new Response(data('[meaning] 途中の解説\n'))
    }
    return new Response(data(explainOutput) + 'data: [DONE]\n\n')
  }
  const tagged = body.messages[1].content
  assert.match(tagged, /^\[s1\] /)
  const input = tagged.replace(/^\[s\d+\] /gm, '')
  calls.push({ url, stream: body.stream })
  if (failOpenAI && url.includes('api.openai.com')) {
    failOpenAI = false
    return new Response('', { status: 429 })
  }
  assert.equal(body.stream, true)
  if (input === 'disconnect') return new Response(data('partial'))
  if (input === 'はい') {
    assert.match(body.messages[0].content, /Translate from ja into en\./)
    return new Response(
      new ReadableStream({
        start(controller) {
          finishSlowResponse = () => {
            controller.enqueue(new TextEncoder().encode(data('stale') + 'data: [DONE]\n\n'))
            controller.close()
          }
        },
      }),
    )
  }
  return new Response(data(output.slice(0, 12)) + data(output.slice(12)) + 'data: [DONE]\n\n')
}
globalThis.fetch = async (url) => {
  unexpectedRequests.push(String(url))
  throw new Error('Unexpected Node fetch')
}
const waitUntil = async (predicate) => {
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('smoke assertion timed out')
}
const click = (evaluate, selector) =>
  evaluate(`document.querySelector(${JSON.stringify(selector)}).click(); true`)
const openSettings = (evaluate) => click(evaluate, 'button[aria-label=設定]')
const closeSettings = (evaluate) => click(evaluate, 'button[aria-label=設定を閉じる]')
const saveSettings = (evaluate, settings) =>
  evaluate(`window.yakusu.saveSettings(${JSON.stringify({ settings, keys: {} })})`)

async function checkReading(win, evaluate, get) {
  const source = 'This comes with a subtle caveat.\n\n' + 'Long context '.repeat(350) + 'applies.'
  await evaluate(`window.yakusu.startReading(${JSON.stringify(source)})`)
  await waitUntil(() => evaluate('!!document.querySelector(".inspector-placeholder")'))
  await waitUntil(async () => (await get()).translation.kind === 'done')
  const generation = (await get()).translation.generation
  assert.equal(await evaluate('document.body.innerText.includes("確認しました")'), false)

  const layout = () =>
    evaluate(`(() => {
    const paragraph = document.querySelectorAll('.reading-para')[1]
    const main = document.querySelector('.reading-main')
    const canvas = document.querySelector('.canvas')
    return [paragraph.offsetTop, main.scrollHeight, canvas.scrollHeight, canvas.clientHeight]
  })()`)
  const before = await layout()
  assert.equal(before[2], before[3])
  const point = await evaluate(`(() => {
    const node = document.querySelector('.reading-main .sentence').firstChild
    const range = document.createRange()
    const start = node.data.indexOf('subtle')
    range.setStart(node, start)
    range.setEnd(node, start + 6)
    const rect = range.getBoundingClientRect()
    return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) }
  })()`)
  const hit = (clickCount = 1) => {
    for (const type of ['mouseDown', 'mouseUp']) {
      win.webContents.sendInputEvent({ ...point, type, button: 'left', clickCount })
    }
  }
  const requests = () => calls.flatMap((call) => call.explanation ?? [])
  hit()
  await waitUntil(() => evaluate('!!document.querySelector(".inspector-vocab-item")'))
  assert.deepEqual(requests(), ['sentence'])
  assert.equal(await evaluate('document.querySelectorAll(".vocab-term").length'), 1)
  assert.equal((await get()).study.learningCount, 0)
  finishSentence()
  await waitUntil(() => evaluate('!!document.querySelector(".inspector-footer")'))
  assert.deepEqual(await layout(), before)
  assert.deepEqual(
    await evaluate(
      `[...document.querySelectorAll('.inspector-translation')].map(el => el.innerText)`,
    ),
    ['確認しました https://example.com/test'],
  )
  assert.equal(await evaluate("document.querySelectorAll('.inspector-close').length"), 1)
  assert.equal(
    await evaluate("document.querySelectorAll('.footer-copy-btn, .revisit-mark').length"),
    0,
  )
  assert.ok(await evaluate("!!document.querySelector('button[aria-label=全文訳をコピー]')"))
  assert.equal(await evaluate("document.querySelector('.inspector-syntax-note').open"), false)
  assert.deepEqual(
    await evaluate("[...document.querySelectorAll('.vocab-term')].map(el => el.innerText)"),
    ['subtle caveat', 'comes with'],
  )
  await evaluate("document.querySelector('.inspector-vocab-item').focus()")
  await waitUntil(() =>
    evaluate('document.querySelector(".active-phrase-mark")?.textContent === "subtle caveat"'),
  )
  await click(evaluate, '.inspector-vocab-item')
  await waitUntil(() => finishPhrase && evaluate('!!document.querySelector(".inspector-headword")'))
  assert.equal(
    await evaluate('document.querySelector(".inspector-translation")?.innerText'),
    '見落としやすい注意点',
  )
  finishPhrase()
  await waitUntil(() => evaluate('!!document.querySelector(".inspector-example-ja")'))
  const explanation = await evaluate('document.querySelector(".inspector-panel").innerText')
  for (const text of [
    '文脈上の意味',
    '一見すると気づきにくい注意点',
    'have / carry a subtle caveat',
    'The benchmark comes with a subtle caveat.',
    'そのベンチマークには見落としやすい注意点がある。',
  ]) {
    assert.ok(explanation.includes(text), text)
  }
  assert.equal(
    await evaluate('document.querySelector(".active-phrase-mark")?.textContent'),
    'subtle caveat',
  )
  assert.equal(await evaluate('document.querySelectorAll(".inspector-card").length'), 1)
  await click(evaluate, '.inspector-topbar .inspector-link')
  await waitUntil(() => evaluate('!!document.querySelector(".inspector-vocab-item")'))
  assert.deepEqual(requests(), ['sentence', 'phrase'])
  assert.equal((await get()).study.learningCount, 2)
  hit()
  await waitUntil(() => evaluate('!!document.querySelector(".inspector-placeholder")'))

  const toggle = () =>
    evaluate(
      'document.dispatchEvent(new KeyboardEvent("keydown", {key:"l", metaKey:true, bubbles:true}));true',
    )
  await evaluate('document.querySelector(".reading-main").scrollTop = 800')
  await toggle()
  await waitUntil(() => evaluate('!!document.querySelector(".parallel")'))
  assert.ok(await evaluate('document.querySelector(".canvas").scrollTop > 500'))
  await evaluate('document.querySelector(".canvas").scrollTop = 400')
  await toggle()
  await waitUntil(() => evaluate('!!document.querySelector(".reading-main")'))
  const restored = await evaluate('document.querySelector(".reading-main").scrollTop')
  assert.ok(restored > 0 && restored < 800)

  const nextSource = 'This comes with a different condition.'
  await evaluate(`window.yakusu.startReading(${JSON.stringify(nextSource)})`)
  await waitUntil(() =>
    evaluate('document.querySelector(".reading-main")?.innerText.includes("different condition")'),
  )
  hit()
  await waitUntil(() => evaluate('!!document.querySelector(".inspector-translation")'))
  hit(2)
  await waitUntil(() => evaluate('!!document.querySelector(".inspector-example-ja")'))
  assert.deepEqual(requests(), ['sentence', 'phrase', 'phrase'])
  assert.equal((await get()).study.learningCount, 3)
  await click(evaluate, '.inspector-footer .inspector-link')
  await waitUntil(() => evaluate('!!document.querySelector(".inspector-placeholder")'))
  assert.equal((await get()).study.learningCount, 2)

  const { x, y, end } = await evaluate(`(() => {
    const node = document.querySelector('.reading-main .sentence').firstChild
    const range = document.createRange()
    range.setStart(node, node.data.indexOf('different'))
    range.setEnd(node, node.data.indexOf('.'))
    const rect = range.getBoundingClientRect()
    return { x: Math.round(rect.left), y: Math.round(rect.top + rect.height / 2), end: Math.round(rect.right) }
  })()`)
  win.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, x, y })
  for (const left of [x + 10, end]) {
    win.webContents.sendInputEvent({ type: 'mouseMove', modifiers: ['leftButtonDown'], x: left, y })
  }
  win.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, x: end, y })
  await waitUntil(() => evaluate('!!document.querySelector(".inspector-error-box")'))
  assert.equal(
    await evaluate('document.querySelector(".active-phrase-mark")?.textContent'),
    'different condition',
  )
  assert.equal((await get()).study.learningCount, 2)
  await click(evaluate, '.inspector-error-box button')
  await waitUntil(() => evaluate('!!document.querySelector(".inspector-example-ja")'))
  assert.deepEqual(requests(), ['sentence', 'phrase', 'phrase', 'phrase', 'phrase'])
  assert.equal((await get()).study.learningCount, 3)
  await click(evaluate, '.inspector-footer .inspector-link')
  await waitUntil(() => evaluate('!!document.querySelector(".inspector-placeholder")'))
  assert.equal((await get()).study.learningCount, 2)
  return generation
}

async function checkRequestBoundary(win, evaluate) {
  assert.deepEqual(await evaluate('Object.keys(window.yakusu).sort()'), [
    'abortTranslation',
    'cancelChatGPTSignIn',
    'chatGPTModels',
    'copyTranslation',
    'explainSelection',
    'forgetChatGPT',
    'getApp',
    'getTranslationDisplay',
    'openLink',
    'openPermissions',
    'removeStudyItem',
    'replySelection',
    'runStudyAction',
    'saveSettings',
    'selectInspection',
    'setShortcutRecording',
    'setTranslationMode',
    'signInChatGPT',
    'signOutChatGPT',
    'startReading',
    'startTranslation',
    'subscribe',
    'unlockChatGPT',
  ])
  const before = await evaluate('window.yakusu.getApp()')
  const persisted = readFileSync(snapshotPath, 'utf8')
  const registrations = [...registeredShortcuts]
  const sideEffects = () => ({
    clipboard: clipboardWrites.length,
    external: externalURLs.length,
    encryption: encryptionAttempts.length,
    login: loginAttempts.length,
    provider: calls.length,
    permissions: helperRequests.filter((op) => op === 'permissions').length,
  })
  const counts = sideEffects()
  const rejects = async (channel, ...args) =>
    evaluate(
      `window.smokeInvoke(...${JSON.stringify([channel, ...args])}).then(() => '', error => error.message)`,
    )
  const invalidUpdate = {
    settings: { appearance: 'light', launchAtLogin: true, shortcuts: { opne: openShortcut } },
    keys: { groq: keyToStore },
  }
  assert.match(await rejects('settings:save', invalidUpdate), /設定を保存できませんでした/)
  assert.match(
    await rejects('settings:save', { settings: { launchAtLogin: true }, keys: { groq: 42 } }),
    /設定を保存できませんでした/,
  )
  for (const [channel, ...args] of [
    ['app:get', 1],
    ['chatgpt:sign-in', { redirect_uri: 'https://example.org' }],
    ['chatgpt:sign-in', { accountId: null }],
    ['chatgpt:sign-out', '../other'],
    ['chatgpt:forget', '../other'],
    ['chatgpt:unlock', 'other'],
    ['chatgpt:models', { token: 'fake' }],
    ['chatgpt:cancel', 1],
    ['translation:display', 1],
    ['translation:start'],
    ['translation:start', { text: 'invalid' }],
    ['translation:start', 'x'.repeat(1000001)],
    ['translation:start', 'This must never start.', 1],
    ['translation:start-read'],
    ['translation:start-read', { text: 'invalid' }],
    ['translation:mode', { generation: 1, mode: 'unknown' }],
    ['study:inspect', ''],
    ['study:inspect', 42],
    ['translation:abort', -1],
    ['translation:abort', 0.5],
    ['translation:copy', 1],
    ['translation:copy', 'renderer text'],
    ['study:explain', { generation: 1, sentenceId: 's1', selection: '   ' }],
    ['study:explain', { generation: -1, sentenceId: 's1', selection: 'word' }],
    ['study:remove', { itemId: 'not-a-uuid' }],
    ['study:action', 'unknown-action'],
    ['permissions:open', 1],
    ['link:open', 'file:///tmp/invalid'],
    ['link:open', 'https:example.com'],
    ['selection:reply', { id: 0, text: 'invalid' }],
    ['shortcuts:recording', { id: 'invalid', active: true }],
    ['shortcuts:recording', { id: randomUUID(), active: 'true' }],
  ]) {
    assert.match(await rejects(channel, ...args), /invalid-request/, channel)
  }
  assert.match(
    await evaluate('window.yakusu.startTranslation(4).then(() => "", error => error.message)'),
    /invalid-request/,
  )
  assert.match(
    await evaluate('window.yakusu.copyTranslation(1).then(() => "", error => error.message)'),
    /invalid-request/,
  )
  const other = new BrowserWindow({ show: false })
  try {
    await other.loadURL('about:blank')
    const failure = await other.webContents.executeJavaScript(
      'window.smokeInvoke("translation:start", "Wrong sender.").then(() => "", error => error.message)',
    )
    assert.match(failure, /invalid-sender/)
  } finally {
    other.destroy()
  }
  await evaluate(`
    new Promise((resolve) => {
      const frame = document.createElement('iframe')
      frame.hidden = true
      frame.srcdoc = '<p>IPC smoke frame</p>'
      frame.addEventListener('load', () => resolve(true), { once: true })
      document.body.append(frame)
    })
  `)
  const [frame] = win.webContents.mainFrame.frames
  try {
    const failure = await frame.executeJavaScript(
      'window.smokeInvoke("translation:start", "Wrong frame.").then(() => "", error => error.message)',
    )
    assert.match(failure, /invalid-sender/)
  } finally {
    await evaluate('document.querySelector("iframe").remove()')
  }
  assert.equal(readFileSync(snapshotPath, 'utf8'), persisted)
  assert.deepEqual([...registeredShortcuts], registrations)
  assert.deepEqual(sideEffects(), counts)
  assert.deepEqual(await evaluate('window.yakusu.getApp()'), before)
}

async function checkRestored(path, open = openShortcut) {
  try {
    await waitUntil(
      () =>
        registeredShortcuts.has(quickShortcut) &&
        registeredShortcuts.has(readShortcut) &&
        registeredShortcuts.has(open),
    )
  } catch (error) {
    throw new Error(`Shortcut recording did not restore registration after ${path}`, {
      cause: error,
    })
  }
}

async function startRecording(evaluate) {
  await openSettings(evaluate)
  await waitUntil(() => evaluate('!!document.querySelector(".shortcut-btn")'))
  await click(evaluate, '.shortcut-btn')
  await waitUntil(() => evaluate('!!document.querySelector(".shortcut-btn.recording")'))
  await waitUntil(() => registeredShortcuts.size === 0)
}

async function checkRecording(win, evaluate) {
  const press = (key, options = {}) =>
    evaluate(
      `document.activeElement.dispatchEvent(new KeyboardEvent('keydown', ${JSON.stringify({ key, bubbles: true, ...options })}))`,
    )
  await checkRestored('startup')
  await startRecording(evaluate)
  await closeSettings(evaluate)
  await checkRestored('closing Settings with its close button')

  await startRecording(evaluate)
  await click(evaluate, '.settings-backdrop')
  await checkRestored('dismissing Settings with the backdrop')

  await startRecording(evaluate)
  await evaluate('document.querySelector(".settings-panel select").focus()')
  await checkRestored('focusing another settings control')
  await waitUntil(() => evaluate('!document.querySelector(".shortcut-btn.recording")'))
  assert.ok(await evaluate('!!document.querySelector(".settings-panel")'))

  await startRecording(evaluate)
  win.emit('blur')
  await checkRestored('the window losing focus')
  await waitUntil(() => evaluate('!document.querySelector(".shortcut-btn.recording")'))

  await startRecording(evaluate)
  powerMonitor.emit('resume')
  assert.equal(registeredShortcuts.size, 0)
  const updatedOpen = 'Command+Alt+Shift+F11'
  await saveSettings(evaluate, { shortcuts: { open: updatedOpen } })
  assert.equal(registeredShortcuts.size, 0)
  await press('Escape')
  await checkRestored('pressing Escape after saving shortcut settings', updatedOpen)
  assert.ok(await evaluate('!!document.querySelector(".settings-panel")'))
  assert.equal(registeredShortcuts.has(openShortcut), false)
  await saveSettings(evaluate, { shortcuts: { open: openShortcut } })
  await checkRestored('restoring the original shortcut settings')

  await startRecording(evaluate)
  await press('k', { code: 'KeyK', metaKey: true, shiftKey: true })
  await checkRestored('recording a key combination')
  assert.equal(
    await evaluate('document.querySelector(".shortcut-btn").textContent'),
    'Command+Shift+K',
  )

  const closeFromMenu = () =>
    Menu.getApplicationMenu()
      .items.find((item) => item.label === 'ウィンドウ')
      .submenu.items.find((item) => item.label === '閉じる')
      .click()
  for (const [path, dismiss, show] of [
    ['hiding the window', () => win.hide(), () => win.show()],
    ['closing the window', () => win.close(), () => win.show()],
    ['choosing Close from the window menu', closeFromMenu, () => win.show()],
    ['minimizing the window', () => win.minimize(), () => win.restore()],
    ['hiding the application', () => app.hide(), () => app.show()],
  ]) {
    await startRecording(evaluate)
    dismiss()
    await checkRestored(path)
    show()
    await waitUntil(() => win.isVisible() && !win.isMinimized())
    await waitUntil(() => evaluate('!document.querySelector(".shortcut-btn.recording")'))
  }
  await closeSettings(evaluate)

  const recording = (id, active) =>
    evaluate(`window.yakusu.setShortcutRecording(${JSON.stringify({ id, active })})`)
  const previous = randomUUID()
  const current = randomUUID()
  await recording(previous, true)
  await recording(current, true)
  await recording(previous, false)
  assert.equal(registeredShortcuts.size, 0)
  await recording(current, false)
  const openHandler = registeredShortcuts.get(openShortcut)
  await recording(current, false)
  await checkRestored('completing the current recording after a stale completion')
  assert.equal(registeredShortcuts.get(openShortcut), openHandler)
}

async function checkRendererExit(win, evaluate) {
  await startRecording(evaluate)
  let loaded = once(win.webContents, 'did-finish-load')
  win.reload()
  await loaded
  await checkRestored('reloading the renderer')
  await startRecording(evaluate)
  const crashed = once(win.webContents, 'render-process-gone')
  win.webContents.forcefullyCrashRenderer()
  await crashed
  await checkRestored('renderer exit')
  loaded = once(win.webContents, 'did-finish-load')
  win.reload()
  await loaded
  await startRecording(evaluate)
  win.destroy()
  await checkRestored('webContents destruction')
}

const timeout = setTimeout(() => {
  console.error('GUI smoke timed out')
  app.exit(1)
}, 55000)
app.once('browser-window-created', (_event, win) => {
  win.webContents.copy = () => assert.fail('Unexpected copy to the system clipboard')
  win.webContents.once('did-finish-load', async () => {
    const evaluate = (expression) => win.webContents.executeJavaScript(expression)
    const get = () => evaluate('window.yakusu.getApp()')
    const checkPlan = () =>
      require('./chatgpt-smoke.cjs')({
        evaluate,
        waitUntil,
        profile,
        quick: registeredShortcuts.get(quickShortcut),
        win,
      })
    try {
      await waitUntil(() => evaluate('!!document.querySelector("textarea")'))
      assert.equal(await evaluate('document.title'), 'Yakusu')
      assert.equal(win.isFullScreenable(), false)
      assert.deepEqual(win.getMinimumSize(), [900, 580])
      if (recovery) {
        await recovery({ get, evaluate, waitUntil })
        assert.deepEqual(calls, [])
        assert.deepEqual(unexpectedRequests, [])
        console.log(
          'GUI smoke passed: Keychain recovery, sign-out and confirmed registration removal',
        )
        clearTimeout(timeout)
        app.quit()
        return
      }
      if (keyless) {
        await waitUntil(() => evaluate('!!document.querySelector("[data-oai-siwc-button]")'))
        assert.deepEqual((await get()).keys, { groq: false, openai: false })
        assert.equal((await get()).settings.translation.kind, 'api')
        assert.deepEqual(externalURLs, [])
        await closeSettings(evaluate)
        const loaded = once(win.webContents, 'did-finish-load')
        win.reload()
        await loaded
        await waitUntil(() => evaluate('document.body.innerText.includes("翻訳方法を設定")'))
        assert.equal(await evaluate('!!document.querySelector(".settings-panel")'), false)
        await checkPlan()
        assert.deepEqual(calls, [])
        assert.deepEqual(unexpectedRequests, [])
        console.log('GUI smoke passed: initial sign-in option and translation without API keys')
        clearTimeout(timeout)
        app.quit()
        return
      }
      await checkRecording(win, evaluate)
      await evaluate('document.querySelector("button[aria-label=設定]").click(); true')
      await waitUntil(() => evaluate('!!document.querySelector(".settings-panel")'))
      await evaluate('document.querySelector("button[aria-label=設定を閉じる]").click(); true')
      await evaluate(
        'Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(document.querySelector("textarea"),"draft");document.querySelector("textarea").dispatchEvent(new Event("input",{bubbles:true}));document.querySelector("textarea").setSelectionRange(2,4);true',
      )
      win.hide()
      win.show()
      assert.deepEqual(
        await evaluate(
          '({text:document.querySelector("textarea").value,start:document.querySelector("textarea").selectionStart,end:document.querySelector("textarea").selectionEnd})',
        ),
        { text: 'draft', start: 2, end: 4 },
      )
      assert.equal(
        await evaluate(
          'document.querySelector("textarea").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",keyCode:229,metaKey:true,bubbles:true,cancelable:true}))',
        ),
        true,
        'IME confirmation should leave the draft open',
      )
      await evaluate('window.yakusu.startTranslation("test")')
      await waitUntil(async () => (await get()).translation.kind === 'done')
      await waitUntil(() =>
        evaluate(
          'document.querySelector(".pair-cell.target")?.textContent.includes("確認しました")',
        ),
      )
      assert.equal((await get()).translation.meta.fallback, true)
      assert.equal(
        await evaluate('document.querySelector(".pair-cell.target a").href'),
        'https://example.com/test',
      )
      assert.equal(
        await evaluate('document.querySelectorAll(".pair:not(.parallel-head)").length'),
        1,
      )
      await checkRequestBoundary(win, evaluate)
      await evaluate('window.yakusu.openLink("https://example.com/test")')
      await evaluate('window.yakusu.openPermissions()')
      assert.deepEqual(externalURLs, [
        'https://example.com/test',
        'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
      ])
      await click(evaluate, '.footer-copy-btn')
      await waitUntil(() => clipboardWrites.length === 1)
      assert.equal(clipboardWrites.at(-1), '確認しました https://example.com/test')
      assert.equal(await evaluate('!!document.querySelector("textarea")'), false)
      Menu.getApplicationMenu()
        .items.find((item) => item.label === '編集')
        .submenu.items.find((item) => item.label === 'コピー')
        .click()
      await waitUntil(() => clipboardWrites.length === 2)
      assert.equal(clipboardWrites.at(-1), '確認しました https://example.com/test')
      await waitUntil(() => evaluate('!!document.querySelector(".copy-toast")'))
      await evaluate('window.yakusu.copyTranslation("source")')
      assert.equal(clipboardWrites.at(-1), 'test')

      const readGeneration = await checkReading(win, evaluate, get)
      await evaluate('window.yakusu.startReading("Another subtle caveat appears here.")')
      await waitUntil(
        async () =>
          (await get()).translation.kind === 'done' &&
          (await get()).translation.generation > readGeneration,
      )
      await waitUntil(() =>
        evaluate('document.querySelector(".revisit-mark")?.textContent === "subtle caveat"'),
      )
      const promptResult = await evaluate('window.yakusu.runStudyAction("copy-prompt")')
      assert.equal(promptResult.ok, true)
      assert.match(clipboardWrites.at(-1), /subtle caveat/)
      const mcpResult = await evaluate('window.yakusu.runStudyAction("copy-mcp")')
      assert.equal(mcpResult.ok, true)
      assert.match(clipboardWrites.at(-1), /mcpServers/)
      const openLogResult = await evaluate('window.yakusu.runStudyAction("open-log")')
      assert.equal(openLogResult.ok, true)
      assert.equal(revealedFiles.length, 1)

      const secondGeneration = (await get()).translation.generation
      await evaluate(
        `window.yakusu.setTranslationMode(${JSON.stringify({ generation: secondGeneration, mode: 'translate' })})`,
      )
      await waitUntil(() =>
        evaluate(
          'document.querySelector(".pair-cell.target")?.textContent.includes("確認しました")',
        ),
      )

      await click(evaluate, 'button[title="新しい文章を入力 ⌘N"]')
      await waitUntil(() => evaluate('!!document.querySelector(".draft-input")'))
      assert.equal((await get()).translation.kind, 'idle')
      await evaluate('window.yakusu.startTranslation("disconnect")')
      await waitUntil(async () => (await get()).translation.kind === 'error')
      assert.equal((await get()).translation.source, 'disconnect')
      await evaluate('window.yakusu.startTranslation("はい")')
      await waitUntil(() => finishSlowResponse)
      assert.equal((await get()).translation.kind, 'requesting')
      await waitUntil(() =>
        evaluate('document.querySelector(".pair-cell[lang=ja]")?.textContent === "はい"'),
      )
      assert.deepEqual(
        await evaluate('[...document.querySelectorAll(".pair-cell")].map(cell => cell.lang)'),
        ['en', 'ja'],
      )
      assert.match(
        await evaluate(
          'window.yakusu.abortTranslation(null).then(() => "", error => error.message)',
        ),
        /invalid-request/,
      )
      assert.equal((await get()).translation.kind, 'requesting')
      await evaluate(`window.yakusu.abortTranslation(${(await get()).translation.generation})`)
      assert.equal((await get()).translation.kind, 'aborted')
      await evaluate('window.yakusu.startTranslation("new sentence.")')
      finishSlowResponse()
      await waitUntil(async () => (await get()).translation.kind === 'done')
      assert.ok(!(await get()).translation.columns.target.includes('stale'))
      const committed = readFileSync(snapshotPath, 'utf8')
      const update = `window.yakusu.saveSettings(${JSON.stringify({ settings: { appearance: 'light', launchAtLogin: true }, keys: { groq: keyToStore } })})`
      failSettingsRename = true
      const rejected = await evaluate(update + '.then(() => "", error => error.message)')
      failSettingsRename = false
      assert.ok(rejected.includes('設定を保存できませんでした'))
      assert.ok(!rejected.includes('fake-private-save-error'))
      assert.equal(readFileSync(snapshotPath, 'utf8'), committed)
      assert.equal((await get()).settings.launchAtLogin, false)
      assert.deepEqual(loginAttempts, [])

      const saved = await evaluate(update)
      assert.equal(saved.settings.launchAtLogin, true)
      assert.equal(saved.loginItemPending, true)
      assert.ok(!JSON.stringify(saved).includes(keyToStore))
      const persisted = readFileSync(snapshotPath, 'utf8')
      assert.ok(!persisted.includes(keyToStore))
      assert.deepEqual(JSON.parse(persisted).encryptedKeys, {
        groq: fakeCiphertext.toString('base64'),
      })
      assert.deepEqual(loginAttempts, [{ requested: true, onDisk: true }])
      await waitUntil(() => evaluate('document.documentElement.dataset.appearance === "light"'))
      await evaluate('document.querySelector("button[aria-label=設定]").click(); true')
      await waitUntil(() =>
        evaluate(
          'document.querySelector(".settings-panel")?.textContent.includes("次回の起動時に再試行します")',
        ),
      )
      await evaluate('document.querySelector("button[aria-label=設定を閉じる]").click(); true')
      await saveSettings(evaluate, { shortcuts: { open: quickShortcut } })
      const quickHandler = registeredShortcuts.get(quickShortcut)
      powerMonitor.emit('resume')
      assert.notEqual(registeredShortcuts.get(quickShortcut), quickHandler)
      assert.equal((await get()).shortcuts.quick.registered, true)
      assert.equal((await get()).shortcuts.open.registered, false)
      const appLog = join(profile, 'app.log')
      await waitUntil(
        () =>
          existsSync(appLog) &&
          readFileSync(appLog, 'utf8').includes('open-shortcut-registration-failed'),
      )
      await openSettings(evaluate)
      await waitUntil(() =>
        evaluate(
          'document.querySelectorAll(".shortcut-setting")[2]?.querySelector(".warning")?.textContent.includes("登録できません")',
        ),
      )
      await closeSettings(evaluate)
      win.close()
      assert.equal(win.isDestroyed(), false)
      assert.equal(win.isVisible(), false)
      await waitUntil(() =>
        readFileSync(join(profile, 'trace.jsonl'), 'utf8').includes('"result":"done"'),
      )
      const trace = readFileSync(join(profile, 'trace.jsonl'), 'utf8')
      assert.ok(!trace.includes('new sentence.'))
      assert.ok(!trace.includes('確認しました'))
      assert.ok(!trace.includes('subtle caveat'))
      assert.ok(!trace.includes('文脈上の意味'))

      await saveSettings(evaluate, { shortcuts: { open: openShortcut } })
      await checkRestored('clearing the duplicate shortcut')
      registeredShortcuts.get(openShortcut)()
      await waitUntil(() => win.isVisible())
      assert.deepEqual((await get()).keys, { openai: true, groq: true })
      await checkPlan()
      await checkRendererExit(win, evaluate)

      assert.deepEqual(unexpectedRequests, [])
      console.log(
        'GUI smoke passed: shortcut recording, restoration and conflict warning, renderer, IPC validation and sender gating, fallback, sentence and phrase gestures, independent reading panes, links, EOF error, abort, generation, draft/caret, atomic settings save, login-item failure, light theme, hide, trace privacy',
      )
      console.log(`Mock provider POST requests: ${calls.length}. Real provider requests: 0.`)
      clearTimeout(timeout)
      app.quit()
    } catch (error) {
      console.error(error)
      clearTimeout(timeout)
      app.exit(1)
    }
  })
})
const recovery = process.argv.includes('--recover-chatgpt')
  ? require('./chatgpt-recovery-smoke.cjs')(profile)
  : undefined
process.on('exit', () => rmSync(profile, { recursive: true, force: true }))
app
  .whenReady()
  .then(() => {
    const smokeSession = electronSession.defaultSession
    smokeSession.registerPreloadScript({ type: 'frame', filePath: rawPreload })
    smokeSession.webRequest.onBeforeRequest(
      { urls: ['http://*/*', 'https://*/*'] },
      (event, reply) => {
        unexpectedRequests.push(event.url)
        reply({ cancel: true })
      },
    )
    smokeSession.fetch = fakeFetch
    smokeSession.preconnect = () => {}
    const main = require.resolve('../out/main/index.js')
    class SmokeWindow extends BrowserWindow {
      constructor(options) {
        super({
          ...options,
          webPreferences: { ...options.webPreferences, nodeIntegrationInSubFrames: true },
        })
      }
    }
    const load = Module._load
    Module._load = function (id, parent, isMain) {
      if (id === 'electron' && parent?.filename === main)
        return { ...electron, BrowserWindow: SmokeWindow }
      return load.call(this, id, parent, isMain)
    }
    try {
      require(main)
    } finally {
      Module._load = load
    }
  })
  .catch((error) => {
    console.error(error)
    clearTimeout(timeout)
    app.exit(1)
  })
