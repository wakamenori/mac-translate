const {
  app,
  clipboard,
  globalShortcut,
  Menu,
  safeStorage,
  session: electronSession,
} = require('electron')
let copiedText = ''
clipboard.writeText = (text) => {
  copiedText = text
}
const fs = require('node:fs')
const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = fs
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const assert = require('node:assert/strict')
const root = resolve(__dirname, '..')
const profile = mkdtempSync(join(tmpdir(), 'yakusu-smoke-'))
const snapshotPath = join(profile, 'settings.snapshot.json')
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
writeFileSync(
  join(profile, 'settings.json'),
  JSON.stringify({ shortcuts: { open: 'Command+Alt+Shift+F10' } }),
)
app.getAppPath = () => root
app.commandLine.appendSwitch('disable-background-networking')
process.env.GROQ_API_KEY = 'smoke-fake-groq'
process.env.OPENAI_API_KEY = 'smoke-fake-openai'
process.env.YAKUSU_SHORTCUT = 'Command+Alt+Shift+F9'
process.env.YAKUSU_TRACE = '1'
delete process.env.ELECTRON_RENDERER_URL
// Keep the smoke independent of the desktop's shortcuts, login items and Keychain.
const registeredShortcuts = new Set()
globalShortcut.register = (accelerator) => {
  if (registeredShortcuts.has(accelerator)) return false
  registeredShortcuts.add(accelerator)
  return true
}
globalShortcut.unregisterAll = () => registeredShortcuts.clear()
const keyToStore = 'smoke-key-to-store'
const fakeCiphertext = Buffer.from('fake-ciphertext')
safeStorage.isAsyncEncryptionAvailable = async () => true
safeStorage.encryptStringAsync = async (text) => {
  assert.equal(text, keyToStore)
  return fakeCiphertext
}
safeStorage.decryptStringAsync = async (ciphertext) => {
  assert.deepEqual(ciphertext, fakeCiphertext)
  return { result: keyToStore, shouldReEncrypt: false }
}
const calls = []
const unexpectedRequests = []
let failGroq = true
const output =
  '<<en>ja>>\n確認しました https://example.com/test\n---\n- 短い解説です\n- 自然な表現です'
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
  const input = body.messages[1].content
  calls.push({ url, stream: body.stream })
  if (failGroq && url.includes('groq')) {
    failGroq = false
    return new Response('', { status: 429 })
  }
  if (!body.stream)
    return Response.json({
      choices: [
        {
          message: {
            content: JSON.stringify({
              term: 'test',
              phonetic: '/test/',
              partOfSpeech: '名詞',
              meaning: 'テスト',
              example: 'A test.',
              exampleTranslation: 'テストです。',
              synonyms: ['trial'],
            }),
          },
        },
      ],
    })
  if (input === 'disconnect') return new Response(data('partial'))
  if (input === 'slow')
    return new Response(
      new ReadableStream({
        start(controller) {
          setTimeout(() => {
            controller.enqueue(new TextEncoder().encode(data('stale') + 'data: [DONE]\n\n'))
            controller.close()
          }, 250)
        },
      }),
    )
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
const timeout = setTimeout(() => {
  console.error('GUI smoke timed out')
  app.exit(1)
}, 30000)
app.once('browser-window-created', (_event, win) => {
  win.webContents.copy = () => assert.fail('Unexpected copy to the system clipboard')
  win.webContents.once('did-finish-load', async () => {
    const evaluate = (expression) => win.webContents.executeJavaScript(expression)
    const get = () => evaluate('window.yakusu.invoke("app:get")')
    try {
      await waitUntil(() => evaluate('!!document.querySelector("textarea")'))
      assert.equal(await evaluate('document.title'), 'Yakusu')
      assert.equal(win.isFullScreenable(), false)
      assert.deepEqual(win.getMinimumSize(), [640, 580])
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
      await evaluate('window.yakusu.invoke("translation:start","test")')
      await waitUntil(async () => (await get()).session.kind === 'done')
      await waitUntil(() =>
        evaluate('document.querySelector(".translation")?.textContent.includes("確認しました")'),
      )
      await waitUntil(async () => (await get()).keyPhrase.kind === 'ready')
      assert.equal((await get()).session.meta.fallback, true)
      assert.equal(
        await evaluate('document.querySelector(".translation a").href'),
        'https://example.com/test',
      )
      assert.equal(await evaluate('document.querySelectorAll(".explanation li").length'), 2)
      await evaluate('document.querySelector("textarea").setSelectionRange(0,0);true')
      Menu.getApplicationMenu()
        .items.find((item) => item.label === '編集')
        .submenu.items.find((item) => item.label === 'コピー')
        .click()
      await waitUntil(() => copiedText.includes('確認しました'))
      await waitUntil(() => evaluate('!!document.querySelector(".copy-toast")'))
      await evaluate('window.yakusu.invoke("translation:start","disconnect")')
      await waitUntil(async () => (await get()).session.kind === 'error')
      assert.equal((await get()).session.source, 'disconnect')
      await evaluate('window.yakusu.invoke("translation:start","slow")')
      await waitUntil(async () => (await get()).session.kind === 'requesting')
      await evaluate('window.yakusu.invoke("translation:abort")')
      assert.equal((await get()).session.kind, 'aborted')
      await evaluate('window.yakusu.invoke("translation:start","new sentence.")')
      await waitUntil(async () => (await get()).session.kind === 'done')
      assert.ok(!(await get()).session.raw.includes('stale'))
      const committed = readFileSync(snapshotPath, 'utf8')
      const update = `window.yakusu.invoke("settings:save",${JSON.stringify({ settings: { appearance: 'light', launchAtLogin: true }, keys: { groq: keyToStore } })})`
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
      await evaluate(
        `window.yakusu.invoke("settings:save",${JSON.stringify({ settings: { shortcuts: { open: process.env.YAKUSU_SHORTCUT } }, keys: {} })})`,
      )
      assert.equal((await get()).shortcuts.open.registered, false)
      const appLog = join(profile, 'app.log')
      await waitUntil(
        () =>
          existsSync(appLog) &&
          readFileSync(appLog, 'utf8').includes('open-shortcut-registration-failed'),
      )
      win.close()
      assert.equal(win.isDestroyed(), false)
      assert.equal(win.isVisible(), false)
      await waitUntil(() =>
        readFileSync(join(profile, 'trace.jsonl'), 'utf8').includes('"result":"done"'),
      )
      const trace = readFileSync(join(profile, 'trace.jsonl'), 'utf8')
      assert.ok(!trace.includes('new sentence.'))
      assert.ok(!trace.includes('確認しました'))
      assert.deepEqual(unexpectedRequests, [])
      console.log(
        'GUI smoke passed: renderer, IPC, fallback, key phrase, links, EOF error, abort, generation, draft/caret, atomic settings save, login-item failure, light theme, hide, trace privacy',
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
process.on('exit', () => rmSync(profile, { recursive: true, force: true }))
app
  .whenReady()
  .then(() => {
    const smokeSession = electronSession.defaultSession
    smokeSession.webRequest.onBeforeRequest(
      { urls: ['http://*/*', 'https://*/*'] },
      (event, reply) => {
        unexpectedRequests.push(event.url)
        reply({ cancel: true })
      },
    )
    smokeSession.fetch = fakeFetch
    smokeSession.preconnect = () => {}
    require('../out/main/index.js')
  })
  .catch((error) => {
    console.error(error)
    clearTimeout(timeout)
    app.exit(1)
  })
