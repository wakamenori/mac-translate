// Run after building with npm run live-check [-- rounds].
const {
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  rmSync,
} = require('node:fs')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')

function launch(entry, args, options) {
  const { spawn } = require('node:child_process')
  const profile = mkdtempSync(join(tmpdir(), 'yakusu-live-'))
  const cleanup = () => rmSync(profile, { recursive: true, force: true })
  try {
    const child = spawn(require('electron'), [entry, profile, ...args], options)
    // Chromium can still write to the profile after the Electron exit event.
    child.once('close', cleanup)
    return child
  } catch (error) {
    cleanup()
    throw error
  }
}

if (!process.versions.electron) {
  module.exports = launch
  if (require.main === module) {
    if (!existsSync(resolve(__dirname, '../out/main/index.js'))) {
      console.error('Yakusu is not built. Run npm run build before npm run live-check.')
      process.exitCode = 1
      return
    }
    const child = launch(__filename, process.argv.slice(2), { stdio: 'inherit' })
    let interruptedExitCode
    let shutdownTimer
    const interrupt = (code) => {
      if (interruptedExitCode !== undefined) {
        child.kill('SIGKILL')
        return
      }
      interruptedExitCode = code
      child.kill('SIGTERM')
      shutdownTimer = setTimeout(() => child.kill('SIGKILL'), 1000)
    }
    process.on('SIGINT', () => interrupt(130))
    process.on('SIGTERM', () => interrupt(143))
    child.on('error', (error) => console.error(`Could not launch Electron: ${error.message}`))
    child.on('close', (code) => {
      clearTimeout(shutdownTimer)
      process.exitCode = interruptedExitCode ?? code ?? 1
    })
  }
  return
}

const { app, globalShortcut } = require('electron')
const profile = process.argv[2]
const rounds = Number(process.argv[3] ?? 2)
if (!profile || process.argv.length > 4 || !Number.isSafeInteger(rounds) || rounds < 1) {
  console.error('Usage: npm run live-check [-- positive-integer-rounds]')
  app.exit(1)
  return
}

const root = resolve(__dirname, '..')
const reports = join(root, '.measure', 'live')
mkdirSync(reports, { recursive: true })
const outDir = mkdtempSync(join(reports, 'run-'))
app.setPath('userData', profile)
app.setPath('sessionData', profile)
app.getAppPath = () => root
// Keep the probe's settings isolated from macOS login items and shortcuts.
app.getLoginItemSettings = () => ({ openAtLogin: false, wasOpenedAtLogin: false })
app.setLoginItemSettings = () => {}
globalShortcut.register = () => false
process.argv.push('--autostart')
process.env.YAKUSU_TRACE = '1'
delete process.env.ELECTRON_RENDERER_URL

const INPUTS = [
  [
    'en-sentence',
    'The committee postponed its decision until the audit is complete, citing concerns about incomplete documentation.',
  ],
  [
    'ja-sentence',
    '来週の定例は祝日と重なるため、木曜の午後に振り替えます。議題があれば前日までに共有してください。',
  ],
  ['word', 'ephemeral'],
  [
    'en-two',
    'We shipped the fix on Friday, but a handful of users are still seeing stale data because of an aggressive cache on the CDN.',
  ],
  ['ja-short', 'お疲れさまです。'],
]
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const translationTimeout = 20000
const renderTimeout = 1000
const keyPhraseTimeout = 10000

async function withTimeout(promise, ms, message) {
  let timer
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms)
    })
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timer)
  }
}

// Serialized and executed in the renderer so firstVisible uses the renderer clock.
async function checkCase({
  input,
  needsKeyPhrase,
  translationTimeout,
  renderTimeout,
  keyPhraseTimeout,
}) {
  const get = () => window.yakusu.getTranslationDisplay()
  const previous = await get()
  const previousTranslation = document.querySelector('.translation')
  const translation = () => {
    const node = document.querySelector('.translation')
    return node === previousTranslation ? null : (node?.textContent ?? null)
  }
  const waitUntil = async (deadline, check) => {
    while (performance.now() < deadline) {
      if (await check()) return performance.now() < deadline
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    return false
  }

  let firstVisible = null
  let session
  let keyPhrase
  let failure = null
  const started = performance.now()
  const observer = new MutationObserver(() => {
    if (firstVisible === null && translation()?.trim()) firstVisible = performance.now() - started
  })
  observer.observe(document.body, { childList: true, subtree: true, characterData: true })

  const readCase = async () => {
    const state = await get()
    if (state.generation <= previous.generation || state.source !== input) return
    session = state
    keyPhrase = state.dictionary
  }

  try {
    await window.yakusu.startTranslation(input)
    const terminal = await waitUntil(started + translationTimeout, async () => {
      await readCase()
      return ['done', 'error', 'aborted'].includes(session?.kind)
    })

    if (!terminal)
      failure = `translation timed out after ${translationTimeout} ms (state=${session?.kind ?? 'pending'})`
    else if (session.kind === 'error') failure = `translation error: ${session.message}`
    else if (session.kind === 'aborted') failure = 'translation aborted'
    else {
      const phraseDeadline = performance.now() + keyPhraseTimeout
      const rendered = await waitUntil(
        performance.now() + renderTimeout,
        () =>
          translation() !== null &&
          document.querySelector('.canvas')?.getAttribute('aria-busy') === 'false',
      )
      if (!rendered) failure = `translation render timed out after ${renderTimeout} ms`
      else if (!translation().trim()) failure = 'empty translation'

      if (!failure && needsKeyPhrase && keyPhrase?.kind === 'loading') {
        const settled = await waitUntil(phraseDeadline, async () => {
          await readCase()
          return keyPhrase?.kind !== 'loading'
        })
        if (!settled) failure = `key phrase timed out after ${keyPhraseTimeout} ms`
      }
      if (!failure && needsKeyPhrase && keyPhrase?.kind !== 'ready') {
        failure =
          keyPhrase?.kind === 'failed'
            ? `key phrase error: ${keyPhrase.message}`
            : 'missing key phrase'
      }
    }
  } finally {
    observer.disconnect()
  }

  return {
    failure,
    firstVisible,
    keyPhrase,
    generation: session?.generation,
    kind: session?.kind ?? 'pending',
    model: session?.meta?.model,
    fallback: session?.meta?.fallback,
    output: session?.output,
    error: session?.message,
    dom: {
      direction: document.querySelector('.direction-bar')?.textContent ?? null,
      status: document.querySelector('.footer-status')?.textContent ?? null,
      translation: translation(),
      bullets: [...document.querySelectorAll('.explanation li')].map((li) => li.textContent),
      keyPhrase: document.querySelector('.dict-section')?.textContent ?? null,
    },
  }
}

function reportTimings(rows) {
  let trace = []
  try {
    trace = readFileSync(join(profile, 'trace.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
    writeFileSync(join(outDir, 'trace.json'), JSON.stringify(trace, null, 2))
  } catch (error) {
    console.warn(`Timing trace unavailable: ${error.message}`)
  }

  const done = trace.filter((row) => row.result === 'done')
  const summary = (label, values) => {
    const sorted = values.filter(Number.isFinite).sort((a, b) => a - b)
    if (sorted.length === 0) return console.log(`${label}: unavailable`)
    const median = sorted[Math.floor(sorted.length / 2)]
    console.log(
      `${label}: ${median.toFixed(0)} ms median (${sorted[0].toFixed(0)}-${sorted.at(-1).toFixed(0)} ms, n=${sorted.length})`,
    )
  }
  summary(
    'Request sent after start',
    done.map((row) => row.times.requestSent),
  )
  summary(
    'First token after request',
    done.map((row) => row.times.firstToken - row.times.requestSent),
  )
  summary(
    'Translation done after request',
    done.map((row) => row.times.done - row.times.requestSent),
  )
  summary(
    'First visible translation after send (renderer clock)',
    rows.map((row) => row.firstVisible),
  )
}

const rows = []
function finish(error) {
  if (error) console.error(error.message)
  try {
    writeFileSync(join(outDir, 'rows.json'), JSON.stringify(rows, null, 2))
    reportTimings(rows)
  } catch (reportError) {
    console.warn(`Could not write diagnostics: ${reportError.message}`)
  }
  const failed = rows.filter((row) => row.failure).length
  console.log(
    `Passed ${rows.length - failed}/${rounds * INPUTS.length}, failed ${failed}. Reports: ${outDir}`,
  )
  app.exit(error || failed || rows.length !== rounds * INPUTS.length ? 1 : 0)
}

const startupTimer = setTimeout(
  () => finish(new Error('Renderer startup timed out after 15000 ms')),
  15000,
)
app.once('browser-window-created', (_event, win) => {
  win.webContents.setBackgroundThrottling(false)
  win.webContents.once('did-finish-load', async () => {
    const evaluate = (expression) => win.webContents.executeJavaScript(expression)
    try {
      while (!(await evaluate('!!document.querySelector("textarea")'))) await sleep(20)
      win.showInactive()
      clearTimeout(startupTimer)
      for (let round = 1; round <= rounds; round++) {
        for (const [name, input] of INPUTS) {
          const label = `round=${round} case=${name}`
          const args = {
            input,
            needsKeyPhrase: name === 'word',
            translationTimeout,
            renderTimeout,
            keyPhraseTimeout,
          }
          const caseTimeout = translationTimeout + renderTimeout + keyPhraseTimeout + 4000
          let result
          try {
            result = await withTimeout(
              evaluate(`(${checkCase})(${JSON.stringify(args)})`),
              caseTimeout,
              `renderer timed out after ${caseTimeout} ms`,
            )
          } catch (error) {
            rows.push({ round, name, failure: error.message })
            throw new Error(`${label} FAIL ${error.message}`)
          }
          rows.push({ round, name, ...result })
          if (result.failure) {
            console.error(`${label} FAIL ${result.failure}`)
            if (result.generation !== undefined)
              await withTimeout(
                evaluate(`window.yakusu.abortTranslation(${result.generation})`),
                5000,
                `${label} timed out aborting translation`,
              )
          } else {
            console.log(
              `${label} PASS firstVisible=${result.firstVisible?.toFixed(0) ?? 'unavailable'} model=${result.model}`,
            )
          }
          if (round === 1) {
            try {
              const screenshot = await withTimeout(
                win.webContents.capturePage(),
                5000,
                'capture timed out',
              )
              writeFileSync(join(outDir, `${name}.png`), screenshot.toPNG())
            } catch (error) {
              console.warn(`${label} screenshot unavailable: ${error.message}`)
            }
          }
          await sleep(2500)
        }
      }
      finish()
    } catch (error) {
      clearTimeout(startupTimer)
      finish(error)
    }
  })
})
require('../out/main/index.js')
