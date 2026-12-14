import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SettingsStore } from '../src/main/settings'
import { defaultSettings } from '../src/shared/settings'
import { settingsUpdateSchema } from '../src/shared/settings-schema'

const safeStorage = vi.hoisted(() => ({
  isAsyncEncryptionAvailable: vi.fn(async () => true),
  encryptStringAsync: vi.fn(async (key: string) => Buffer.from(key).reverse()),
  decryptStringAsync: vi.fn(async (key: Buffer) => ({
    result: Buffer.from(key).reverse().toString(),
    shouldReEncrypt: false,
  })),
}))

vi.mock('electron', () => ({ safeStorage }))
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, renameSync: vi.fn(fs.renameSync) }
})

let profile: string
let snapshotFile: string
beforeEach(() => {
  profile = mkdtempSync(join(tmpdir(), 'yakusu-settings-test-'))
  snapshotFile = join(profile, 'settings.snapshot.json')
})
afterEach(() => {
  rmSync(profile, { recursive: true, force: true })
  vi.resetAllMocks()
})

function deferred<T>() {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((complete) => {
    resolve = complete
  })
  return { promise, resolve }
}

async function reopen() {
  const store = new SettingsStore(profile, {})
  await store.unlock()
  return store
}

function writeLegacy() {
  const settings = JSON.stringify({
    shortcuts: { quick: 'Command+Shift+1', open: false },
    yourLanguage: 'pt-BR',
    translationLanguage: '../bad',
    sendKey: 'enter',
    launchAtLogin: true,
    appearance: 'dark',
    keys: { groq: false, openai: true },
  })
  const keys = JSON.stringify({
    groq: Buffer.from('fake-legacy').reverse().toString('base64'),
    openai: false,
  })
  writeFileSync(join(profile, 'settings.json'), settings)
  writeFileSync(join(profile, 'keys.enc.json'), keys)
  return { settings, keys }
}

it('merges concurrent preference and key changes across restart', async () => {
  const store = new SettingsStore(profile, {})
  const entered = deferred<void>()
  const firstEncryption = deferred<Buffer<ArrayBuffer>>()
  safeStorage.encryptStringAsync.mockImplementationOnce(() => {
    entered.resolve()
    return firstEncryption.promise
  })
  const groq = store.save({
    settings: { appearance: 'dark', shortcuts: { quick: 'Command+Shift+2' } },
    keys: { groq: 'fake-groq' },
  })
  await entered.promise
  const openai = store.save({
    settings: { sendKey: 'enter', shortcuts: { open: 'Command+Shift+3' } },
    keys: { openai: 'fake-openai' },
  })
  firstEncryption.resolve(Buffer.from('fake-groq').reverse())
  await Promise.all([groq, openai])
  const reopened = await reopen()
  expect(reopened.key('groq')).toBe('fake-groq')
  expect(reopened.key('openai')).toBe('fake-openai')
  expect(reopened.get()).toMatchObject({
    appearance: 'dark',
    sendKey: 'enter',
    shortcuts: { quick: 'Command+Shift+2', open: 'Command+Shift+3' },
  })
  const onDisk = readFileSync(snapshotFile, 'utf8')
  expect(onDisk).not.toContain('fake-')
  expect(JSON.parse(onDisk)).toEqual({
    version: 1,
    settings: reopened.get(),
    encryptedKeys: {
      groq: Buffer.from('fake-groq').reverse().toString('base64'),
      openai: Buffer.from('fake-openai').reverse().toString('base64'),
    },
  })
  expect(statSync(snapshotFile).mode & 0o777).toBe(0o600)
})

it('preserves both old files after a failed migration and carries forward each valid preference', async () => {
  const legacy = writeLegacy()
  const store = await reopen()
  vi.mocked(renameSync).mockImplementationOnce(() => {
    throw new Error('rename failed')
  })
  await expect(store.migrate()).rejects.toThrow('rename failed')
  expect(readdirSync(profile).sort()).toEqual(['keys.enc.json', 'settings.json'])
  expect(readFileSync(join(profile, 'settings.json'), 'utf8')).toBe(legacy.settings)
  expect(readFileSync(join(profile, 'keys.enc.json'), 'utf8')).toBe(legacy.keys)

  const migrated = await reopen()
  await migrated.migrate()
  expect(readdirSync(profile)).toEqual(['settings.snapshot.json'])
  const reopened = await reopen()
  expect(reopened.get()).toEqual({
    translation: { kind: 'api' },
    shortcuts: {
      quick: 'Command+Shift+1',
      read: 'Command+Shift+U',
      open: 'Command+Control+J',
    },
    sendKey: 'enter',
    launchAtLogin: true,
    appearance: 'dark',
  })
  expect(reopened.keyAvailability()).toEqual({ groq: true, openai: false })
  expect(reopened.key('groq')).toBe('fake-legacy')
})

it('keeps the billing choice through an upgrade, unrelated edits and API key imports', async () => {
  const settings = {
    shortcuts: defaultSettings.shortcuts,
    appearance: 'dark',
    sendKey: 'enter',
    launchAtLogin: false,
  }
  writeFileSync(snapshotFile, JSON.stringify({ version: 1, settings, encryptedKeys: {} }))
  const store = await reopen()
  expect(store.get()).toEqual({ ...settings, translation: { kind: 'api' } })
  const translation = { kind: 'chatgpt', accountId: 'local-account', model: 'plan-model' }
  const update = (settings: unknown) => settingsUpdateSchema.parse({ settings, keys: {} })
  await store.save(update({ translation }))
  await store.save(update({ appearance: 'light' }))
  await store.save({ keys: { openai: 'fake-openai' } })
  const restarted = await reopen()
  expect(restarted.get().translation).toEqual(translation)
  await restarted.save(update({ translation: { kind: 'api' } }))
  expect((await reopen()).key('openai')).toBe('fake-openai')
  expect((await reopen()).get().translation).toEqual({ kind: 'api' })
})

it('rejects partial plan settings, unknown providers and credentials in the selector', () => {
  for (const translation of [
    { kind: 'chatgpt', accountId: 'local' },
    { kind: 'chatgpt', model: 'gpt' },
    { kind: 'chatgpt', model: 'gpt', accountId: 'local', token: 'fake' },
    { kind: 'api', model: 'gpt' },
    { kind: 'custom' },
  ]) {
    expect(settingsUpdateSchema.safeParse({ settings: { translation }, keys: {} }).success).toBe(
      false,
    )
  }
})

it('loads existing snapshots and drops obsolete language settings', async () => {
  const settings = { ...defaultSettings, appearance: 'dark' }
  writeFileSync(
    snapshotFile,
    JSON.stringify({
      version: 1,
      settings: { ...settings, yourLanguage: 'pt-BR', translationLanguage: 'en' },
      encryptedKeys: {},
    }),
  )
  const store = await reopen()
  expect(store.get()).toEqual(settings)
  await store.save({ settings: { sendKey: 'enter' }, keys: {} })
  expect(JSON.parse(readFileSync(snapshotFile, 'utf8'))).toEqual({
    version: 1,
    settings: { ...settings, sendKey: 'enter' },
    encryptedKeys: {},
  })
})

it('keeps the committed snapshot and live values after a failed replacement and accepts the queued retry', async () => {
  const store = new SettingsStore(profile, {})
  await store.save({ settings: { appearance: 'dark' }, keys: { groq: 'fake-original' } })
  const committed = readFileSync(snapshotFile, 'utf8')
  vi.mocked(renameSync).mockImplementationOnce(() => {
    throw new Error('rename failed')
  })
  const failed = store.save({
    settings: { appearance: 'light', launchAtLogin: true },
    keys: { groq: 'fake-replacement' },
  })
  const retryEncryption = deferred<Buffer<ArrayBuffer>>()
  const encrypt = safeStorage.encryptStringAsync
  encrypt
    .mockImplementationOnce(async (key) => Buffer.from(key).reverse())
    .mockReturnValueOnce(retryEncryption.promise)
  const retry = store.save({ keys: { openai: 'fake-retry' } })
  await expect(failed).rejects.toThrow('rename failed')
  expect(store.get()).toMatchObject({ appearance: 'dark', launchAtLogin: false })
  expect(store.key('groq')).toBe('fake-original')
  expect(readFileSync(snapshotFile, 'utf8')).toBe(committed)
  expect(readdirSync(profile)).toEqual(['settings.snapshot.json'])
  retryEncryption.resolve(Buffer.from('fake-retry').reverse())
  await retry
  const reopened = await reopen()
  expect(reopened.get()).toMatchObject({ appearance: 'dark', launchAtLogin: false })
  expect(reopened.key('groq')).toBe('fake-original')
  expect(reopened.key('openai')).toBe('fake-retry')
})

it('commits neither provider nor preferences if encryption fails after encrypting the first key', async () => {
  const store = new SettingsStore(profile, {})
  await store.migrate()
  const committed = readFileSync(snapshotFile, 'utf8')
  safeStorage.encryptStringAsync
    .mockImplementationOnce(async (key) => Buffer.from(key).reverse())
    .mockRejectedValueOnce(new Error('encryption failed'))
  await expect(
    store.save({
      settings: { launchAtLogin: true },
      keys: { groq: 'fake-groq', openai: 'fake-openai' },
    }),
  ).rejects.toThrow('encryption failed')
  expect(readFileSync(snapshotFile, 'utf8')).toBe(committed)
  const reopened = await reopen()
  expect(reopened.get().launchAtLogin).toBe(false)
  expect(reopened.keyAvailability()).toEqual({ groq: false, openai: false })
})

it('rejects blank API keys', () => {
  for (const groq of ['', '   ']) {
    expect(settingsUpdateSchema.safeParse({ keys: { groq } }).success).toBe(false)
  }
})

it('serializes key rotation with removal and never persists environment fallbacks', async () => {
  const store = new SettingsStore(profile, {})
  await store.save({ keys: { groq: 'fake-original' } })

  const environment = { groq: 'fake-env-groq', openai: 'fake-env-openai' }
  const reopened = new SettingsStore(profile, environment)
  safeStorage.isAsyncEncryptionAvailable.mockResolvedValueOnce(false)
  await reopened.unlock()
  expect(reopened.key('groq')).toBe(environment.groq)

  const entered = deferred<void>()
  const decrypted = deferred<{ result: string; shouldReEncrypt: boolean }>()
  safeStorage.decryptStringAsync.mockImplementationOnce(() => {
    entered.resolve()
    return decrypted.promise
  })
  const unlock = reopened.unlock()
  await entered.promise
  const remove = reopened.save(settingsUpdateSchema.parse({ keys: { groq: null } }))
  decrypted.resolve({ result: 'fake-original', shouldReEncrypt: true })
  await Promise.all([unlock, remove])
  expect(reopened.key('groq')).toBe(environment.groq)
  expect(reopened.key('openai')).toBe(environment.openai)
  expect((await reopen()).keyAvailability()).toEqual({ groq: false, openai: false })
})

it('keeps the original ciphertext and uses the decrypted key if rotation cannot be written', async () => {
  const original = new SettingsStore(profile, {})
  await original.save({ keys: { groq: 'fake-original' } })
  const committed = readFileSync(snapshotFile, 'utf8')
  safeStorage.decryptStringAsync.mockResolvedValueOnce({
    result: 'fake-original',
    shouldReEncrypt: true,
  })
  vi.mocked(renameSync).mockImplementationOnce(() => {
    throw new Error('rename failed')
  })
  const store = await reopen()
  expect(store.key('groq')).toBe('fake-original')
  expect(readFileSync(snapshotFile, 'utf8')).toBe(committed)
  expect((await reopen()).keyAvailability()).toEqual({ groq: true, openai: false })
})

it('uses development fallback keys until stored keys unlock and keeps them out of the snapshot', async () => {
  const original = new SettingsStore(profile, {})
  await original.save({ keys: { groq: 'fake-stored' } })
  const store = new SettingsStore(profile, { groq: 'fake-env-groq', openai: 'fake-env-openai' })
  safeStorage.decryptStringAsync.mockRejectedValueOnce(new Error('keychain locked'))
  await store.unlock()
  expect(store.key('groq')).toBe('fake-env-groq')
  expect(store.key('openai')).toBe('fake-env-openai')
  await store.unlock()
  expect(store.key('groq')).toBe('fake-stored')
  expect((await reopen()).keyAvailability()).toEqual({ groq: true, openai: false })
})

it('leaves a newer snapshot intact even when old files remain', () => {
  writeLegacy()
  const future = JSON.stringify({ version: 2, settings: { appearance: 'light' } })
  writeFileSync(snapshotFile, future)
  expect(() => new SettingsStore(profile, {})).toThrow()
  expect(readFileSync(snapshotFile, 'utf8')).toBe(future)
})

it('upgrades a v1 snapshot without shortcuts.read and preserves a customized read shortcut across unrelated saves', async () => {
  writeFileSync(
    snapshotFile,
    JSON.stringify({
      version: 1,
      settings: {
        translation: { kind: 'api' },
        shortcuts: { quick: 'Command+U', open: 'Command+Control+J' },
        sendKey: 'mod-enter',
        launchAtLogin: false,
        appearance: 'system',
      },
      encryptedKeys: {},
    }),
  )
  const store = await reopen()
  expect(store.get().shortcuts.read).toBe('Command+Shift+U')
  await store.save(
    settingsUpdateSchema.parse({
      settings: { shortcuts: { read: 'Command+Option+R' } },
      keys: {},
    }),
  )
  await store.save(
    settingsUpdateSchema.parse({
      settings: { shortcuts: { quick: 'Command+Option+Q' }, appearance: 'dark' },
      keys: {},
    }),
  )
  const restarted = await reopen()
  expect(restarted.get().shortcuts).toEqual({
    quick: 'Command+Option+Q',
    read: 'Command+Option+R',
    open: 'Command+Control+J',
  })
})
