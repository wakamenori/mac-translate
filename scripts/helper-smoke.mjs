import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { HelperClient, helperSchemas } from '../src/main/helper.ts'

const root = fileURLToPath(new URL('..', import.meta.url))
const scratch = mkdtempSync(join(tmpdir(), 'yakusu-helper-'))
try {
  const testBinary = join(scratch, 'clipboard-tests')
  execFileSync(
    'swiftc',
    [
      '-swift-version',
      '6',
      '-warnings-as-errors',
      'native/helper/Protocol.swift',
      'native/helper/Clipboard.swift',
      'native/tests/ClipboardTests.swift',
      '-o',
      testBinary,
    ],
    { cwd: root, stdio: 'inherit', timeout: 30_000 },
  )
  const results = execFileSync(testBinary, { encoding: 'utf8', timeout: 5_000 })
    .trim()
    .split('\n')
    .map((line) => helperSchemas.copySelection.parse(JSON.parse(line).result))
  assert.deepEqual(results, [
    { ok: true, text: 'コピーされた文章' },
    { ok: false, reason: 'not-changed' },
  ])
  console.log('Private pasteboard races and capture response schemas passed')
} finally {
  rmSync(scratch, { recursive: true, force: true })
}

const child = spawn(join(root, 'resources/bin/yakusu-helper'), { timeout: 8_000 })
const exited = once(child, 'exit')
exited.catch(() => {})

// Exercise rejected wire requests and the binary's unknown-operation result without posting keys.
const stdin = new Writable({
  write(chunk, _encoding, callback) {
    const request = JSON.parse(chunk.toString())
    if (request.text === 'invalid-id') request.id = String(request.id)
    if (request.text === 'invalid-result') request.op = 'unknown'
    child.stdin.write(JSON.stringify(request) + '\n', callback)
  },
})
child.stdin.on('error', (error) => stdin.destroy(error))
const client = new HelperClient({
  stdin,
  stdout: child.stdout,
  on: child.on.bind(child),
  kill: child.kill.bind(child),
})

try {
  const [permissions, frontmost, english, japanese, empty] = await Promise.all([
    client.request('permissions'),
    client.request('frontmost'),
    client.request('detectLanguage', 'This is a simple English sentence for language recognition.'),
    client.request('detectLanguage', 'これは言語の認識をテストするための日本語の文章です。'),
    client.request('detectLanguage'),
  ])
  console.log('permissions', JSON.stringify(permissions))
  console.log('frontmost', JSON.stringify(frontmost))
  assert.equal(english.language, 'en')
  assert.equal(japanese.language, 'ja')
  assert.deepEqual(empty, { language: null, confidence: 0 })

  await assert.rejects(client.request('frontmost', 'invalid-id', 100), /helper-timeout/)
  await assert.rejects(client.request('frontmost', 'invalid-result'), /bundleId/)
  await client.request('frontmost')
  child.stdin.end()
  assert.deepEqual(await exited, [0, null])
  await assert.rejects(client.request('frontmost'), /helper-unavailable/)
  console.log('Compiled helper JSON, timeout, schema rejection and process exit passed')
} finally {
  client.stop()
  stdin.destroy()
}
