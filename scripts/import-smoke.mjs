import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import assert from 'node:assert/strict'
import electron from 'electron'

const directory = mkdtempSync(join(tmpdir(), 'yakusu-import-'))
const profile = join(directory, 'profile')
const snapshotPath = join(profile, 'settings.snapshot.json')
const envFile = join(directory, 'keys.env')
const invalidEnv = join(directory, 'invalid.env')
const wrapper = join(directory, 'import.cjs')
const env = { ...process.env, YAKUSU_SHORTCUT: 'Command+Alt+Shift+F11' }
delete env.ELECTRON_RUN_AS_NODE
delete env.ELECTRON_RENDERER_URL
delete env.GROQ_API_KEY
delete env.OPENAI_API_KEY

function runElectron({ profile, snapshotPath, root }) {
  const { app, clipboard, globalShortcut, safeStorage, session } = require('electron')
  const assert = require('node:assert/strict')
  const { EventEmitter } = require('node:events')
  const { readFileSync, writeFileSync } = require('node:fs')
  const { join } = require('node:path')
  const { PassThrough } = require('node:stream')
  app.setName('Yakusu')
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
  app.getAppPath = () => root
  app.commandLine.appendSwitch('disable-background-networking')
  clipboard.writeText = () => assert.fail('Unexpected copy to the system clipboard')
  globalShortcut.register = () => true
  globalShortcut.unregisterAll = () => {}
  require('node:child_process').spawn = (file) => {
    assert.equal(file, join(root, 'resources/bin/yakusu-helper'))
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => child.emit('exit'),
    })
    child.stdin.on('data', (data) => {
      const { id, op } = JSON.parse(data)
      assert.ok(op === 'permissions' || op === 'detectLanguage')
      const result =
        op === 'permissions'
          ? { accessibility: false, postEvent: false }
          : { language: 'en', confidence: 1 }
      child.stdout.write(JSON.stringify({ id, result }) + '\n')
    })
    return child
  }

  // Use the same fixture ciphertext in each process to exercise restart without the Keychain.
  const cipherByKey = new Map([
    ['legacy-fake-groq', 'legacy-ciphertext'],
    ['import-fake-groq', 'groq-ciphertext'],
    ['import-fake-openai', 'openai-ciphertext'],
  ])
  safeStorage.isAsyncEncryptionAvailable = async () => true
  safeStorage.encryptStringAsync = async (key) => {
    const ciphertext = cipherByKey.get(key)
    assert.ok(ciphertext)
    return Buffer.from(ciphertext)
  }
  safeStorage.decryptStringAsync = async (ciphertext) => {
    const entry = [...cipherByKey].find(([, value]) => value === ciphertext.toString())
    assert.ok(entry)
    return { result: entry[0], shouldReEncrypt: false }
  }

  const denyNetwork = () => {
    process.stderr.write('Unexpected network request in import smoke\n')
    app.exit(1)
    throw new Error('Network disabled in import smoke')
  }
  globalThis.fetch = denyNetwork
  app
    .whenReady()
    .then(() => {
      const smokeSession = session.defaultSession
      smokeSession.webRequest.onBeforeRequest(
        { urls: ['http://*/*', 'https://*/*'] },
        (_event, reply) => {
          reply({ cancel: true })
          denyNetwork()
        },
      )
      smokeSession.fetch = denyNetwork
      smokeSession.preconnect = () => {}
    })
    .catch(() => app.exit(1))

  if (process.argv.includes('--seed-legacy')) {
    app
      .whenReady()
      .then(async () => {
        const groq = await safeStorage.encryptStringAsync('legacy-fake-groq')
        writeFileSync(
          join(profile, 'keys.enc.json'),
          JSON.stringify({ groq: groq.toString('base64') }),
          { mode: 0o600 },
        )
        app.exit(0)
      })
      .catch(() => app.exit(1))
    return
  }

  const restarting = process.argv.includes('--verify-restart')
  const loginAttempts = []
  let loginEnabled = false
  app.getLoginItemSettings = () => ({
    openAtLogin: loginEnabled,
    wasOpenedAtLogin: false,
    status: loginEnabled ? 'enabled' : 'not-registered',
  })
  app.setLoginItemSettings = ({ openAtLogin }) => {
    const persisted = JSON.parse(readFileSync(snapshotPath, 'utf8'))
    loginAttempts.push({ requested: openAtLogin, onDisk: persisted.settings.launchAtLogin })
    if (restarting) loginEnabled = openAtLogin
  }

  app.once('browser-window-created', (_event, window) => {
    window.webContents.copy = () => assert.fail('Unexpected copy to the system clipboard')
    window.webContents.once('did-finish-load', async () => {
      try {
        const snapshot = await window.webContents.executeJavaScript('window.yakusu.getApp()')
        const encrypted = JSON.parse(readFileSync(snapshotPath, 'utf8')).encryptedKeys
        const verifyKey = async (provider, expected) => {
          const decrypted = await safeStorage.decryptStringAsync(
            Buffer.from(encrypted[provider], 'base64'),
          )
          return decrypted.result === expected
        }
        const decryptVerified = restarting
          ? (await verifyKey('groq', 'import-fake-groq')) &&
            (await verifyKey('openai', 'import-fake-openai'))
          : await verifyKey('groq', 'legacy-fake-groq')
        process.stdin.once('data', () => app.exit(0))
        process.stdout.write(JSON.stringify({ snapshot, loginAttempts, decryptVerified }) + '\n')
      } catch {
        app.exit(1)
      }
    })
  })

  require(join(root, 'out/main/index.js'))
}

const run = (...args) =>
  spawnSync(electron, [wrapper, ...args], { env, encoding: 'utf8', timeout: 15000 })
async function withGUI(args, inspect) {
  // Fixture output arrives only after the built renderer can read the app snapshot.
  const child = spawn(electron, [wrapper, '--autostart', ...args], {
    env,
    stdio: ['pipe', 'pipe', 'inherit'],
    timeout: 40000,
  })
  const closed = once(child, 'close')
  const lines = createInterface({ input: child.stdout })
  try {
    const [line] = await Promise.race([
      once(lines, 'line', { signal: AbortSignal.timeout(15000) }),
      closed.then(([code]) => {
        throw new Error(`GUI exited before providing settings (${code})`)
      }),
    ])
    assert.ok(!line.includes('-fake-'))
    inspect(JSON.parse(line))
    child.stdin.end('quit\n')
    const [code] = await closed
    assert.equal(code, 0)
  } finally {
    lines.close()
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await closed
  }
}

try {
  mkdirSync(profile)
  const legacySettings = {
    appearance: 'dark',
    sendKey: 'enter',
    launchAtLogin: true,
    yourLanguage: 'pt-BR',
    translationLanguage: 'en',
    shortcuts: { quick: 'Command+U', open: 'Command+Alt+Shift+F12' },
    keys: { groq: false, openai: true },
  }
  writeFileSync(join(profile, 'settings.json'), JSON.stringify(legacySettings))
  writeFileSync(envFile, 'GROQ_API_KEY=import-fake-groq\nOPENAI_API_KEY="import-fake-openai"\n', {
    mode: 0o600,
  })
  writeFileSync(
    wrapper,
    `(${runElectron.toString()})(${JSON.stringify({ profile, snapshotPath, root: resolve('.') })});`,
  )
  const seeded = run('--seed-legacy')
  assert.equal(seeded.status, 0, seeded.stderr)

  const { keys: _legacyFlags, ...preferences } = legacySettings
  await withGUI([], ({ snapshot, loginAttempts, decryptVerified }) => {
    assert.deepEqual(snapshot.settings, preferences)
    assert.deepEqual(snapshot.keys, { groq: true, openai: false })
    assert.equal(snapshot.loginItemPending, true)
    assert.deepEqual(loginAttempts, [{ requested: true, onDisk: true }])
    assert.equal(decryptVerified, true)

    const before = readFileSync(snapshotPath, 'utf8')
    const blocked = run('--import-env', envFile)
    assert.equal(blocked.status, 1)
    assert.equal(blocked.stdout, '')
    assert.match(blocked.stderr, /Quit Yakusu and run the import again/)
    assert.ok(!blocked.stderr.includes('import-fake'))
    assert.equal(readFileSync(snapshotPath, 'utf8'), before)
  })

  const beforeImport = readFileSync(snapshotPath, 'utf8')
  writeFileSync(invalidEnv, `GROQ_API_KEY=import-fake-invalid-${'a'.repeat(1024)}\n`, {
    mode: 0o600,
  })
  const invalid = run('--import-env', invalidEnv)
  assert.equal(invalid.status, 1)
  assert.equal(invalid.stdout, '')
  assert.ok(
    invalid.stderr
      .split('\n')
      .includes('Key import failed. Check the file and encryption availability.'),
  )
  assert.ok(!invalid.stderr.includes('import-fake') && !invalid.stderr.includes(invalidEnv))
  assert.equal(readFileSync(snapshotPath, 'utf8'), beforeImport)

  const imported = run('--import-env', envFile)
  assert.equal(imported.status, 0, imported.stderr)
  assert.equal(imported.stdout.trim(), 'Stored: groq, openai')
  assert.ok(!imported.stderr.includes('import-fake'))
  assert.ok(!readFileSync(snapshotPath, 'utf8').includes('-fake-'))

  await withGUI(['--verify-restart'], ({ snapshot, loginAttempts, decryptVerified }) => {
    assert.deepEqual(snapshot.settings, preferences)
    assert.deepEqual(snapshot.keys, { groq: true, openai: true })
    assert.equal(snapshot.loginItemPending, false)
    assert.deepEqual(loginAttempts, [{ requested: true, onDisk: true }])
    assert.equal(decryptVerified, true)
  })
  console.log(
    'Key import smoke passed: legacy startup, live GUI lock, encrypted CLI import, restart, and login-item retry',
  )
} finally {
  rmSync(directory, { recursive: true, force: true })
}
