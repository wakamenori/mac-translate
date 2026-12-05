const assert = require('node:assert/strict')
const { once } = require('node:events')
const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { test } = require('node:test')
const launch = require('./live-check.cjs')

// This runs in the Electron child before loading the live-check entrypoint.
function installFakeProvider(scenario) {
  const assert = require('node:assert/strict')
  const { app, session } = require('electron')
  app.commandLine.appendSwitch('disable-background-networking')
  process.env.GROQ_API_KEY = 'live-check-fake'
  delete process.env.OPENAI_API_KEY

  const stream = (content) =>
    new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`,
    )

  void app.whenReady().then(() => {
    session.defaultSession.preconnect = () => {}
    session.defaultSession.fetch = async (url, init) => {
      assert.equal(url, 'https://api.groq.com/openai/v1/chat/completions')
      assert.equal(init.headers.Authorization, 'Bearer live-check-fake')
      const request = JSON.parse(init.body)
      if (!request.stream) {
        const content = JSON.stringify({
          term: 'ephemeral',
          phonetic: '',
          partOfSpeech: '',
          meaning: 'short-lived',
          example: '',
          exampleTranslation: '',
          synonyms: [],
        })
        return Response.json({ choices: [{ message: { content } }] })
      }

      if (request.messages[1].content.startsWith('来週の定例')) {
        if (scenario === 'api error') return new Response(null, { status: 503 })
        if (scenario === 'blank response') return stream('<<ja>en>>\n---\n- Explanation only')
        if (scenario === 'timeout') {
          return new Promise((_, reject) => {
            init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
          })
        }
      }
      // Every successful case displays identical text, including consecutive cases.
      return stream('Mock translation\n---\n- Mock explanation')
    }
  })
}

test('live-check exits according to the required cases', { concurrency: 2 }, async (t) => {
  const reportPaths = new Set()
  const profilePaths = new Set()
  const scenarios = [
    ['all pass', 0, null],
    ['api error', 1, /translation error:/],
    ['blank response', 1, /translation error:/],
    ['timeout', 1, /translation timed out after 20000 ms/],
  ]

  await Promise.all(
    scenarios.map(([name, expectedCode, expectedFailure]) =>
      t.test(name, async (t) => {
        const directory = mkdtempSync(join(tmpdir(), 'yakusu-live-smoke-'))
        t.after(() => rmSync(directory, { recursive: true, force: true }))
        const fixture = join(directory, 'fixture.cjs')
        const profilePath = join(directory, 'profile-path')
        writeFileSync(
          fixture,
          [
            `require('node:fs').writeFileSync(${JSON.stringify(profilePath)}, process.argv[2]);`,
            `(${installFakeProvider})(${JSON.stringify(name)});`,
            `require(${JSON.stringify(join(__dirname, 'live-check.cjs'))})`,
          ].join('\n'),
        )

        const env = { ...process.env }
        delete env.GROQ_API_KEY
        delete env.OPENAI_API_KEY
        delete env.ELECTRON_RUN_AS_NODE
        const child = launch(fixture, ['1'], {
          env,
          timeout: 60000,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        let stdout = ''
        let stderr = ''
        child.stdout.setEncoding('utf8').on('data', (data) => {
          stdout += data
        })
        child.stderr.setEncoding('utf8').on('data', (data) => {
          stderr += data
        })
        const [code] = await once(child, 'close')

        const reports = stdout.match(/Reports: (.+)/)?.[1]
        assert.ok(reports, stderr)
        t.after(() => rmSync(reports, { recursive: true, force: true }))
        assert.equal(reportPaths.has(reports), false, 'Each run has its own report directory')
        reportPaths.add(reports)
        assert.equal(code, expectedCode, stderr)
        const profile = readFileSync(profilePath, 'utf8')
        assert.equal(profilePaths.has(profile), false, 'Each run has its own temporary profile')
        profilePaths.add(profile)
        assert.equal(existsSync(profile), false, 'The launcher removes the temporary profile')

        const rows = JSON.parse(readFileSync(join(reports, 'rows.json'), 'utf8'))
        assert.deepEqual(
          rows.map((row) => row.name),
          ['en-sentence', 'ja-sentence', 'word', 'en-two', 'ja-short'],
        )
        const failures = rows.filter((row) => row.failure)
        assert.equal(failures.length, expectedCode)
        if (expectedFailure) {
          assert.equal(failures[0].name, 'ja-sentence')
          assert.match(failures[0].failure, expectedFailure)
          assert.match(stderr, /round=1 case=ja-sentence FAIL /)
        }
        if (name === 'blank response') {
          assert.deepEqual(failures[0].output.explanation, ['Explanation only'])
          assert.equal(failures[0].dom.translation?.trim() ?? '', '')
        }
        for (const row of rows.filter((row) => !row.failure)) {
          assert.equal(row.dom.translation, 'Mock translation')
        }
      }),
    ),
  )
})
