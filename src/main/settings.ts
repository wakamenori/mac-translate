import { safeStorage } from 'electron'
import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { applySettingsPatch, type KeyAvailability, type SettingsUpdate } from '../shared/settings'
import { loadSettings, settingsSchema } from '../shared/settings-schema'

const providers = ['groq', 'openai'] as const
export type Provider = (typeof providers)[number]
type PlaintextKeys = Partial<Record<Provider, string | undefined>>

const encryptedKey = z.base64().min(1)
const encryptedKeysSchema = z.object({
  groq: encryptedKey.optional(),
  openai: encryptedKey.optional(),
})
const legacyKeysSchema = z
  .object({
    groq: encryptedKeysSchema.shape.groq.catch(undefined),
    openai: encryptedKeysSchema.shape.openai.catch(undefined),
  })
  .catch({})
const snapshotSchema = z.object({
  version: z.literal(1),
  settings: settingsSchema,
  encryptedKeys: encryptedKeysSchema,
})
type SettingsSnapshot = z.infer<typeof snapshotSchema>

function readJSON(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

function readLegacyJSON(file: string): unknown {
  try {
    return readJSON(file)
  } catch (error) {
    if (error instanceof SyntaxError) return undefined
    throw error
  }
}

export class SettingsStore {
  private readonly file: string
  private readonly legacySettings: string
  private readonly legacyKeys: string
  private saved: SettingsSnapshot
  private hasSnapshot: boolean
  private unlocked: PlaintextKeys = {}
  private pending = Promise.resolve()

  constructor(
    directory: string,
    private readonly environment: PlaintextKeys,
  ) {
    this.file = join(directory, 'settings.snapshot.json')
    this.legacySettings = join(directory, 'settings.json')
    this.legacyKeys = join(directory, 'keys.enc.json')
    const existing = readJSON(this.file)
    this.hasSnapshot = existing !== undefined
    this.saved =
      existing === undefined
        ? {
            version: 1,
            settings: loadSettings(readLegacyJSON(this.legacySettings)),
            encryptedKeys: legacyKeysSchema.parse(readLegacyJSON(this.legacyKeys)),
          }
        : snapshotSchema.parse(existing)
  }

  private enqueue(update: () => Promise<void> | void) {
    const result = this.pending.then(update)
    this.pending = result.catch(() => {})
    return result
  }

  migrate() {
    return this.enqueue(() => {
      if (!this.hasSnapshot) this.commit(this.saved)
      this.removeLegacyFiles()
    })
  }

  unlock() {
    return this.enqueue(async () => {
      if (
        providers.every(
          (provider) => !this.saved.encryptedKeys[provider] || this.unlocked[provider],
        )
      )
        return
      const available = await safeStorage.isAsyncEncryptionAvailable().catch(() => false)
      if (!available) return

      const encryptedKeys = { ...this.saved.encryptedKeys }
      const unlocked = { ...this.unlocked }
      let rotated = false
      for (const provider of providers) {
        const ciphertext = encryptedKeys[provider]
        if (!ciphertext || unlocked[provider]) continue
        try {
          const decrypted = await safeStorage.decryptStringAsync(Buffer.from(ciphertext, 'base64'))
          unlocked[provider] = decrypted.result
          if (decrypted.shouldReEncrypt) {
            encryptedKeys[provider] = (
              await safeStorage.encryptStringAsync(decrypted.result)
            ).toString('base64')
            rotated = true
          }
        } catch {
          /* A locked keychain can be retried when the app refreshes. */
        }
      }
      this.unlocked = unlocked
      if (rotated && this.hasSnapshot) {
        try {
          this.commit({ ...this.saved, encryptedKeys })
        } catch {
          /* Retry rotation after restart. */
        }
      }
    })
  }

  key(provider: Provider) {
    return this.unlocked[provider] || this.environment[provider]
  }
  get() {
    return this.saved.settings
  }
  keyAvailability(): KeyAvailability {
    return { groq: Boolean(this.key('groq')), openai: Boolean(this.key('openai')) }
  }

  save({ settings, keys }: SettingsUpdate) {
    return this.enqueue(async () => {
      const nextSettings = applySettingsPatch(this.saved.settings, settings)
      const encryptedKeys = { ...this.saved.encryptedKeys }
      const unlocked = { ...this.unlocked }
      for (const provider of providers) {
        const key = keys[provider]
        if (key === undefined) continue
        if (key === '') {
          delete encryptedKeys[provider]
          delete unlocked[provider]
          continue
        }
        if (!(await safeStorage.isAsyncEncryptionAvailable()))
          throw new Error('key-encryption-unavailable')
        encryptedKeys[provider] = (await safeStorage.encryptStringAsync(key)).toString('base64')
        unlocked[provider] = key
      }
      const migrated = !this.hasSnapshot
      this.commit({ version: 1, settings: nextSettings, encryptedKeys })
      this.unlocked = unlocked
      if (migrated) this.removeLegacyFiles()
    })
  }

  private removeLegacyFiles() {
    for (const file of [this.legacySettings, this.legacyKeys]) {
      try {
        rmSync(file, { force: true })
      } catch {
        /* The committed snapshot already supersedes this file. */
      }
    }
  }

  private commit(next: SettingsSnapshot) {
    const temp = this.file + '.' + randomUUID() + '.tmp'
    try {
      writeFileSync(temp, JSON.stringify(next, null, 2), { flag: 'wx', mode: 0o600, flush: true })
      renameSync(temp, this.file)
    } catch (error) {
      try {
        rmSync(temp, { force: true })
      } catch {
        /* Preserve the original write error. */
      }
      throw error
    }
    this.saved = next
    this.hasSnapshot = true
  }
}
