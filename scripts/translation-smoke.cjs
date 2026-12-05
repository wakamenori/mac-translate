// Run after npm run build:
// env -u ELECTRON_RUN_AS_NODE npx electron scripts/translation-smoke.cjs
// Pass --baseline=/absolute/path/to/base/out to run the same fixtures against stage 04's base.
const { app, clipboard, globalShortcut, ipcMain, safeStorage, session } = require('electron')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { resolve, join } = require('node:path')
const { EventEmitter } = require('node:events')
const { PassThrough } = require('node:stream')
const assert = require('node:assert/strict')

const baseline = process.argv
  .find((arg) => arg.startsWith('--baseline='))
  ?.slice('--baseline='.length)
const root = resolve(__dirname, '..')
const profile = mkdtempSync(join(tmpdir(), 'yakusu-translation-smoke-'))
app.setPath('userData', profile)
app.setPath('sessionData', profile)
app.getAppPath = () => root
app.getLoginItemSettings = () => ({ openAtLogin: false, wasOpenedAtLogin: false })
app.setLoginItemSettings = () => assert.fail('Unexpected attempt to change login items')
safeStorage.isAsyncEncryptionAvailable = async () => false
process.env.GROQ_API_KEY = 'smoke-groq'
process.env.OPENAI_API_KEY = 'smoke-openai'
delete process.env.ELECTRON_RENDERER_URL

const shortcuts = new Map()
globalShortcut.unregisterAll = () => shortcuts.clear()
globalShortcut.register = (key, callback) => {
  if (shortcuts.has(key)) return false
  shortcuts.set(key, callback)
  return true
}

let copied = ''
clipboard.writeText = (text) => {
  copied = text
}
const capture = deferred()
let captureStarted = false
let captureReplied = false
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
  helper.stdin.on('data', async (data) => {
    const { id, op } = JSON.parse(data)
    let result
    if (op === 'detectLanguage') result = { language: 'en', confidence: 1 }
    if (op === 'permissions') result = { accessibility: true, postEvent: true }
    if (op === 'copySelection') {
      captureStarted = true
      result = { ok: true, text: await capture.promise }
      captureReplied = true
    }
    helper.stdout.write(JSON.stringify({ id, result }) + '\n')
  })
  return helper
}

let hydration
let displayReply
let displayReads = 0
const handle = ipcMain.handle.bind(ipcMain)
ipcMain.handle = (channel, callback) =>
  handle(channel, async (...args) => {
    if (channel === 'translation:display') displayReads++
    const gate =
      channel === 'app:get'
        ? hydration
        : channel === 'translation:display'
          ? displayReply
          : undefined
    const result = await callback(...args)
    if (gate) {
      gate.snapshots.push(result)
      await gate.release.promise
    }
    return result
  })

const word = 'test'
const dictionaryResponse = (term, meaning) =>
  Response.json({
    choices: [
      {
        message: {
          content: JSON.stringify({
            term,
            meaning,
            phonetic: '',
            partOfSpeech: '',
            example: '',
            exampleTranslation: '',
            synonyms: [],
          }),
        },
      },
    ],
  })
const lookup = deferred()
let lookupStarted = false
let lookupSignal
const streams = new Map()
const requests = []
const encode = new TextEncoder()
const sse = (text) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`
app.whenReady().then(() => {
  session.defaultSession.preconnect = () => {}
  session.defaultSession.fetch = async (url, init) => {
    assert.match(url, /^https:\/\/api\.(openai|groq)\.com\//)
    const { stream, messages } = JSON.parse(init.body)
    const source = messages[1].content
    requests.push({ source, url })
    if (!stream && source === word) {
      lookupStarted = true
      lookupSignal = init.signal
      return lookup.promise
    }
    if (!stream && source === 'hi') return dictionaryResponse(source, 'あいさつ')
    if (!stream) throw new Error('unexpected dictionary request')
    if (source === 'Fallback request.' && url.includes('groq'))
      return new Response('', { status: 429 })
    if (source === 'Incomplete response.') return new Response(sse('partial'))
    if (source === 'Fallback request.' || source === 'hi' || source === word) {
      const text = source === 'hi' ? 'やあ' : '訳文 https://example.com/test\n---\n- 短い解説'
      return new Response(sse('<<en>ja>>\n' + text) + 'data: [DONE]\n\n')
    }
    return new Response(
      new ReadableStream({
        start: (controller) => {
          streams.set(source, {
            signal: init.signal,
            write: (...tokens) => controller.enqueue(encode.encode(tokens.map(sse).join(''))),
            done: () => {
              controller.enqueue(encode.encode('data: [DONE]\n\n'))
              controller.close()
            },
          })
        },
      }),
    )
  }
})

function deferred() {
  let resolve
  const promise = new Promise((done) => {
    resolve = done
  })
  return { promise, resolve }
}
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitUntil(label, predicate) {
  const deadline = performance.now() + 4000
  while (performance.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await delay(8)
  }
  throw new Error('Timed out waiting for ' + label)
}

const timeout = setTimeout(() => {
  console.error('Translation GUI smoke timed out')
  app.exit(1)
}, 30000)
app.once('browser-window-created', (_event, win) => {
  win.webContents.once('did-finish-load', async () => {
    const js = (code) => win.webContents.executeJavaScript(code)
    // Archived pre-stage-04 builds use the old bridge.
    const call = (method, legacyChannel, ...args) =>
      js(
        baseline
          ? `window.yakusu.invoke(...${JSON.stringify([legacyChannel, ...args])})`
          : `window.yakusu.${method}(...${JSON.stringify(args)})`,
      )
    const get = async () => {
      const next = await call('getApp', 'app:get')
      return next.translation ?? { ...next.session, dictionary: next.keyPhrase }
    }
    const start = (source) => call('startTranslation', 'translation:start', source)
    const openStream = async (source) => {
      await start(source)
      return waitUntil(source, () => streams.get(source))
    }
    const text = () => js('document.querySelector(".translation")?.textContent')
    const draft = () => js('document.querySelector("textarea")?.value')
    const escape = () =>
      js(
        'document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); performance.now()',
      )
    const abort = (generation) => call('abortTranslation', 'translation:abort', generation)
    const copy = () => call('copyTranslation', 'translation:copy')
    const waitText = (expected) => waitUntil(expected, async () => (await text()) === expected)
    const waitState = (kind) => waitUntil(kind, async () => (await get()).kind === kind)
    const check = (label, fixed) => {
      assert.equal(Boolean(fixed), !baseline, label)
      console.log(`${label}: ${fixed ? 'passed' : 'reproduced on base'}`)
    }
    try {
      await waitUntil('visible window', () =>
        js('!document.hidden && !!document.querySelector("textarea")'),
      )

      await start('Fallback request.')
      await waitState('done')
      await waitText('訳文 https://example.com/test')
      assert.equal((await get()).meta.fallback, true)
      assert.equal(
        await js('document.querySelector(".translation a").href'),
        'https://example.com/test',
      )
      assert.equal(
        await js('document.querySelector(".explanation li .note-text").textContent'),
        '短い解説',
      )
      await copy()
      assert.equal(copied, '訳文 https://example.com/test')
      await start('Incomplete response.')
      await waitState('error')
      await waitText('partial')
      await start('hi')
      await waitState('done')
      await waitText('やあ')
      assert.deepEqual((await get()).meta.direction, { source: 'en', target: 'ja' })
      await waitUntil('successful dictionary result', () =>
        js('document.querySelector(".dict-meaning")?.textContent === "あいさつ"'),
      )

      const burst = await openStream('Burst response.')
      burst.write('<<en>', 'ja>>\n')
      await js(`
        globalThis.firstOutput = new Promise(resolve => {
          const started = performance.now()
          const observer = new MutationObserver(() => {
            if (!document.querySelector(".translation")?.textContent) return
            observer.disconnect()
            resolve(performance.now() - started)
          })
          observer.observe(document.querySelector("main"), { childList: true, characterData: true, subtree: true })
        })
        true
      `)
      burst.write('First', ...Array(512).fill('.'))
      const firstOutputMs = await js('firstOutput')
      console.log(`First useful output during 513-token burst: ${firstOutputMs.toFixed(1)} ms`)
      assert.ok(firstOutputMs < 100, 'first useful output entered the 100 ms throttle')
      await waitText('First' + '.'.repeat(512))
      win.hide()
      await waitUntil('hidden window', () => js('document.hidden'))
      const hiddenReads = displayReads
      burst.write(' Hidden', ...Array(512).fill('.'))
      await delay(140)
      assert.equal(await text(), 'First' + '.'.repeat(512))
      assert.equal(displayReads, hiddenReads)
      burst.done()
      await waitState('done')
      assert.equal(await text(), 'First' + '.'.repeat(512))
      await copy()
      const full = 'First' + '.'.repeat(512) + ' Hidden' + '.'.repeat(512)
      assert.equal(copied, full)
      win.show()
      await waitText(full)
      console.log(
        `Hidden output stayed frozen; full ${full.length}-character translation received and copied`,
      )

      const between = await openStream('Two escapes.')
      between.write('<<en>ja>>\nFirst')
      await waitText('First')
      const firstEscape = await escape()
      between.write(' update')
      await waitText('First update')
      assert.ok(
        (await escape()) - firstEscape < 500,
        'second Escape must land within the gesture window',
      )
      if (!baseline) await waitState('aborted')
      check('Two Escapes with a rendered token between them', between.signal.aborted)
      between.write(' stale')
      between.done()
      if (baseline) await waitText('First update stale')
      else {
        await waitState('aborted')
        assert.equal(await text(), 'First update')
      }

      await start(word)
      await waitUntil('dictionary provider', () => lookupStarted)
      await waitUntil('dictionary loading view', () =>
        js('document.querySelector(".dict-section")?.textContent.includes("調べています")'),
      )
      if (baseline) await abort((await get()).generation)
      else {
        await escape()
        await escape()
      }
      await waitUntil('dictionary signal aborted', () => lookupSignal.aborted)
      lookup.resolve(dictionaryResponse(word, 'Late dictionary result'))
      if (baseline)
        await waitUntil(
          'stale dictionary result',
          async () => (await get()).dictionary?.kind === 'ready',
        )
      await delay(40)
      check('Dictionary result discarded after abort', (await get()).dictionary?.kind === 'idle')
      if (!baseline) assert.equal(await js('document.querySelector(".dict-section")'), null)

      const old = await openStream('Older request.')
      const latest = await openStream('Newest request.')
      assert.equal(old.signal.aborted, true)
      if (!baseline) {
        const generation = (await get()).generation
        await abort(generation - 1)
        assert.equal(latest.signal.aborted, false)
      }
      latest.write('Newest result')
      latest.done()
      await waitText('Newest result')
      old.write('Stale result')
      old.done()
      await delay(40)
      assert.equal(await text(), 'Newest result')
      assert.equal(await draft(), 'Newest request.')

      if (!baseline) {
        win.blur()
        win.hide()
        shortcuts.get('Command+U')()
        await waitState('capturing')
        await waitUntil('capture helper', () => captureStarted)
        await abort((await get()).generation)
        capture.resolve('Stale captured text')
        await waitUntil('late capture reply', () => captureReplied)
        await waitState('capture-aborted')
        win.show()
        await waitUntil('visible capture abortion', () =>
          js('document.querySelector(".footer-status")?.textContent === "中断しました"'),
        )
        assert.ok(!requests.some((request) => request.source === 'Stale captured text'))
      }

      if (!baseline) {
        const pending = await openStream('Pending display.')
        pending.write('First')
        await waitText('First')
        displayReply = { snapshots: [], release: deferred() }
        pending.write(' update')
        await waitUntil('older display reply captured', () => displayReply.snapshots.length)
        assert.equal(displayReply.snapshots[0].output.translation, 'First update')
        pending.write(' newest')
        // The newer pending notification must survive the older pull reply.
        const gate = displayReply
        displayReply = undefined
        await delay(30)
        gate.release.resolve()
        await waitText('First update newest')
        pending.done()
        await waitState('done')
      }

      const delayed = await openStream('Hydration request.')
      delayed.write('Hydrated result')
      await waitText('Hydrated result')
      const gate = { snapshots: [], release: deferred() }
      hydration = gate
      const reloaded = new Promise((resolve) => win.webContents.once('did-finish-load', resolve))
      win.webContents.reload()
      await reloaded
      await waitUntil('older hydration captured', () => gate.snapshots.length)
      const stored = gate.snapshots[0].translation ?? gate.snapshots[0].session
      assert.equal(stored.kind, 'streaming')
      delayed.done()
      if (!baseline)
        await waitUntil('done notification before hydration', () =>
          js(
            'document.querySelector("main")?.getAttribute("aria-busy") === "false" && document.querySelector(".translation")?.textContent === "Hydrated result"',
          ),
        )
      hydration = undefined
      gate.release.resolve()
      await waitText('Hydrated result')
      await delay(40)
      const retainedNewestDisplay = await js(
        'document.querySelector("main").getAttribute("aria-busy") === "false"',
      )
      if (!baseline)
        assert.ok(retainedNewestDisplay, 'older hydration replaced the completed display')
      console.log(`Older hydration left the completed display in place: ${retainedNewestDisplay}`)

      console.log(`Mock provider requests: ${requests.length}. Real provider requests: 0.`)
      clearTimeout(timeout)
      app.quit()
    } catch (error) {
      console.error(error)
      clearTimeout(timeout)
      app.exit(1)
    }
  })
})
app.on('quit', () => rmSync(profile, { recursive: true, force: true }))
require(join(baseline || join(root, 'out'), 'main/index.js'))
