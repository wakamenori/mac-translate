import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

const dir = mkdtempSync(join(tmpdir(), 'yakusu-mcp-smoke-'))
const app = process.argv[2]
const runtime = app ? join(app, 'Contents/MacOS/Yakusu') : process.execPath
const main = resolve(app ? join(app, 'Contents/Resources/app.asar') : '.', 'out/main/mcp.js')
const clients = []

function startClient() {
  const child = spawn(runtime, [main, '--data-dir', dir], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['pipe', 'pipe', 'inherit'],
    timeout: 15000,
  })
  const lines = createInterface({ input: child.stdout })
  const exit = once(child, 'exit')
  clients.push({ child, exit })
  let id = 0
  return async (method, params) => {
    const reply = once(lines, 'line', { signal: AbortSignal.timeout(10000) })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, id: ++id, params }) + '\n')
    const response = JSON.parse((await reply)[0])
    assert.equal(response.id, id)
    assert.ok(response.result && !response.result.isError, JSON.stringify(response))
    return response.result
  }
}

try {
  const capture = {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    selection: 'cut corners',
    sentence: 'Do not cut corners.',
    sentenceTranslation: '手を抜かないで。',
    contextBefore: '',
    contextAfter: '',
    meaning: '手を抜く',
    canonical: 'cut corners',
    category: 'idiom',
    explanation: '必要な手順を省く。',
  }
  writeFileSync(join(dir, 'captures.json'), JSON.stringify({ version: 1, captures: [capture] }))
  const servers = Array.from({ length: 4 }, startClient)
  await Promise.all(servers.map((call) => call('initialize', { protocolVersion: '2025-06-18' })))
  const rounds = 4
  for (let i = 0; i < rounds; i++) {
    await Promise.all(
      servers.map((call) =>
        call('tools/call', {
          name: 'record_review_result',
          arguments: { itemId: capture.id, outcome: 'solved' },
        }),
      ),
    )
  }
  const result = await servers[0]('tools/call', {
    name: 'get_study_items',
    arguments: { status: 'all' },
  })
  const [item] = JSON.parse(result.content[0].text).items
  const count = servers.length * rounds
  assert.equal(item.reviewCount, count)
  assert.equal(item.status, 'mastered')
  assert.ok(readFileSync(join(dir, 'study-log.md'), 'utf8').includes(`復習: ${count}回`))
  console.log(`MCP smoke passed: ${count} reviews from ${servers.length} simultaneous clients`)
} finally {
  for (const { child } of clients) child.stdin.end()
  await Promise.all(clients.map(({ exit }) => exit))
  rmSync(dir, { recursive: true, force: true })
}
