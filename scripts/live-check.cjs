// Drives the built app's renderer against the real providers and reports timings.
// Run with: env -u ELECTRON_RUN_AS_NODE node --env-file=.env node_modules/electron/cli.js scripts/live-check.cjs [rounds=2]
// Needs GROQ_API_KEY (and optionally OPENAI_API_KEY). Uses a temporary profile.
// It does not exercise the global shortcut or selection capture; scripts/measure/accept.sh does.
const { app } = require('electron')
const { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const root = resolve(__dirname, '..')
const profile = mkdtempSync(join(tmpdir(), 'yakusu-live-'))
const outDir = join(root, '.measure', 'live')
mkdirSync(outDir, { recursive: true })
app.setPath('userData', profile)
app.getAppPath = () => root
process.env.YAKUSU_SHORTCUT = 'Command+Alt+Shift+Y'
process.env.YAKUSU_TRACE = '1'
delete process.env.ELECTRON_RENDERER_URL
const rounds = Number(process.argv.at(-1)) || 2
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]
const timeout = setTimeout(() => {
  console.error('live check timed out')
  app.exit(1)
}, 240000)
app.once('browser-window-created', (_e, win) => {
  win.webContents.once('did-finish-load', async () => {
    const evaluate = (x) => win.webContents.executeJavaScript(x)
    const get = () => evaluate('window.yakusu.invoke("app:get")')
    const rows = []
    try {
      while (!(await evaluate('!!document.querySelector("textarea")'))) await sleep(20)
      win.show()
      await sleep(1500)
      for (let round = 0; round < rounds; round++) {
        for (const [name, text] of INPUTS) {
          const timing = await evaluate(`new Promise(resolve => {
            const prev = document.querySelector('.translation')?.textContent ?? ''
            const t0 = performance.now()
            const tick = () => {
              const now = document.querySelector('.translation')?.textContent ?? ''
              if (now.trim().length > 0 && now !== prev) return resolve({ firstVisible: performance.now() - t0 })
              if (performance.now() - t0 > 20000) return resolve({ firstVisible: null })
              setTimeout(tick, 4)
            }
            void window.yakusu.invoke('translation:start', ${JSON.stringify(text)})
            tick()
          })`)
          const t1 = Date.now()
          let state
          for (;;) {
            state = await get()
            if (['done', 'error', 'aborted'].includes(state.session.kind)) break
            if (Date.now() - t1 > 20000) break
            await sleep(10)
          }
          if (name === 'word')
            for (let i = 0; i < 500 && (await get()).keyPhrase.kind === 'loading'; i++)
              await sleep(20)
          state = await get()
          await sleep(350)
          const dom = await evaluate(
            `({direction: document.querySelector('.direction')?.textContent ?? null, status: document.querySelector('.status')?.textContent ?? null, translation: document.querySelector('.translation')?.textContent ?? null, bullets: [...document.querySelectorAll('.explanation li')].map(li => li.textContent), keyPhrase: document.querySelector('.phrase-card')?.textContent ?? null})`,
          )
          if (round === 0)
            writeFileSync(
              join(outDir, `${name}.png`),
              (await win.webContents.capturePage()).toPNG(),
            )
          rows.push({
            round,
            name,
            kind: state.session.kind,
            model: state.session.meta?.model,
            fallback: state.session.meta?.fallback,
            firstVisible: timing.firstVisible,
            raw: state.session.raw,
            error: state.session.message,
            dom,
            keyPhrase: state.keyPhrase,
          })
          console.log(
            `${round}\t${name}\t${state.session.kind}\tfirstVisible=${timing.firstVisible?.toFixed(0)}\tmodel=${state.session.meta?.model}\tbullets=${dom.bullets.length}`,
          )
          await sleep(2500)
        }
      }
      await sleep(500)
      const trace = readFileSync(join(profile, 'trace.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
      writeFileSync(join(outDir, 'rows.json'), JSON.stringify(rows, null, 2))
      writeFileSync(join(outDir, 'trace.json'), JSON.stringify(trace, null, 2))
      const ok = trace.filter((t) => t.result === 'done' && t.times.firstToken != null)
      const stat = (k) => {
        const v = ok.map((t) => t.times[k] - (t.times.requestSent ?? 0))
        return `${median(v).toFixed(0)} (${Math.min(...v).toFixed(0)}-${Math.max(...v).toFixed(0)})`
      }
      console.log(
        `\nsessions=${trace.length} done=${ok.length} errors=${rows.filter((r) => r.kind !== 'done').length}`,
      )
      console.log(
        `requestSent after start: ${median(ok.map((t) => t.times.requestSent)).toFixed(0)} ms median`,
      )
      console.log(`first token after request: ${stat('firstToken')} ms`)
      console.log(`done after request: ${stat('done')} ms`)
      const fv = rows.filter((r) => r.firstVisible != null).map((r) => r.firstVisible)
      console.log(
        `first visible translation after send (renderer clock): ${median(fv).toFixed(0)} (${Math.min(...fv).toFixed(0)}-${Math.max(...fv).toFixed(0)}) ms, n=${fv.length}`,
      )
      clearTimeout(timeout)
      rmSync(profile, { recursive: true, force: true })
      app.exit(0)
    } catch (error) {
      console.error(error)
      clearTimeout(timeout)
      app.exit(1)
    }
  })
})
require('../out/main/index.js')
