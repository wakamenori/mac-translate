// Run with: env -u ELECTRON_RUN_AS_NODE npx electron scripts/app-smoke.cjs
const { app, clipboard, Menu, session: electronSession } = require('electron')
let copiedText = ''
clipboard.writeText = (text) => {
  copiedText = text
}
const { mkdtempSync, readFileSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const assert = require('node:assert/strict')
const root = resolve(__dirname, '..')
const profile = mkdtempSync(join(tmpdir(), 'yakusu-smoke-'))
app.setPath('userData', profile)
app.getAppPath = () => root
process.env.GROQ_API_KEY = 'smoke-fake-groq'
process.env.OPENAI_API_KEY = 'smoke-fake-openai'
process.env.YAKUSU_SHORTCUT = 'Command+Alt+Shift+Y'
process.env.YAKUSU_TRACE = '1'
delete process.env.ELECTRON_RENDERER_URL
const calls = []
let failGroq = true
const output =
  '<<en>ja>>\n確認しました https://example.com/test\n---\n- 短い解説です\n- 自然な表現です'
const data = (text) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`
const fakeFetch = async (url, init) => {
  assert.ok(/^https:\/\/api\.(groq|openai)\.com/.test(url))
  if (init.method === 'HEAD') return new Response(null)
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
app.whenReady().then(() => {
  electronSession.defaultSession.fetch = fakeFetch
  electronSession.defaultSession.preconnect = () => {}
})
const waitUntil = async (predicate) => {
  const deadline = Date.now() + 7000
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('smoke assertion timed out')
}
let finished = false
const timeout = setTimeout(() => {
  console.error('GUI smoke timed out')
  app.exit(1)
}, 15000)
app.once('browser-window-created', (_event, win) => {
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
      const snapshot = await get()
      await evaluate(
        `window.yakusu.invoke("settings:save",${JSON.stringify({ settings: { ...snapshot.settings, appearance: 'light' }, keys: { groq: 'encrypted-smoke-key' } })})`,
      )
      assert.ok(
        !readFileSync(join(profile, 'keys.enc.json'), 'utf8').includes('encrypted-smoke-key'),
      )
      await waitUntil(() => evaluate('document.documentElement.dataset.appearance === "light"'))
      await evaluate(
        `window.yakusu.invoke("settings:save",${JSON.stringify({ settings: { ...snapshot.settings, shortcuts: { ...snapshot.settings.shortcuts, open: process.env.YAKUSU_SHORTCUT } }, keys: {} })})`,
      )
      assert.equal((await get()).shortcuts.open.registered, false)
      assert.ok(
        readFileSync(join(profile, 'app.log'), 'utf8').includes(
          'open-shortcut-registration-failed',
        ),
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
      console.log(
        'GUI smoke passed: renderer, IPC, fallback, key phrase, links, EOF error, abort, generation, draft/caret, settings encryption, light theme, hide, trace privacy',
      )
      console.log(`Mock provider POST requests: ${calls.length}. Real provider requests: 0.`)
      finished = true
      clearTimeout(timeout)
      app.quit()
    } catch (error) {
      console.error(error)
      clearTimeout(timeout)
      app.exit(1)
    }
  })
})
app.on('will-quit', () => {
  if (finished) rmSync(profile, { recursive: true, force: true })
})
require('../out/main/index.js')
