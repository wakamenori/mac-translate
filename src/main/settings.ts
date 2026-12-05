import { safeStorage } from 'electron'
import { existsSync, readFileSync, renameSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { defaultSettings, type SettingsUpdate } from '../shared/settings'
import { loadSettings, settingsUpdateSchema } from '../shared/settings-schema'
const providers = ['groq', 'openai'] as const
export type Provider = (typeof providers)[number]
const encryptedSchema = z.object({ groq: z.string().optional(), openai: z.string().optional() })
export class SettingsStore {
  private settings = structuredClone(defaultSettings)
  private stored: z.infer<typeof encryptedSchema> = {}
  constructor(
    private directory: string,
    private environment: Partial<Record<Provider, string | undefined>>,
  ) {
    mkdirSync(directory, { recursive: true })
    const settingsPath = join(directory, 'settings.json')
    const keysPath = join(directory, 'keys.enc.json')
    if (existsSync(settingsPath)) {
      try {
        this.settings = loadSettings(JSON.parse(readFileSync(settingsPath, 'utf8')))
      } catch {
        /* Invalid files reset to defaults. */
      }
    }
    if (existsSync(keysPath)) {
      try {
        this.stored = encryptedSchema.parse(JSON.parse(readFileSync(keysPath, 'utf8')))
      } catch {
        /* Keep the app usable if key storage is corrupt. */
      }
    }
  }
  private unlocked: Partial<Record<Provider, string>> = {}
  async unlock() {
    if (!(await safeStorage.isAsyncEncryptionAvailable())) return
    for (const provider of providers) {
      if (!this.stored[provider] || this.unlocked[provider]) continue
      try {
        const decrypted = await safeStorage.decryptStringAsync(
          Buffer.from(this.stored[provider], 'base64'),
        )
        this.unlocked[provider] = decrypted.result
        if (decrypted.shouldReEncrypt) {
          this.stored[provider] = (await safeStorage.encryptStringAsync(decrypted.result)).toString(
            'base64',
          )
          this.write('keys.enc.json', this.stored)
        }
      } catch {
        /* A locked keychain can be retried on the next app activation. */
      }
    }
  }
  key(provider: Provider): string | undefined {
    return this.unlocked[provider] || this.environment[provider]
  }
  get() {
    return {
      ...this.settings,
      keys: { groq: Boolean(this.key('groq')), openai: Boolean(this.key('openai')) },
    }
  }
  async save(input: SettingsUpdate) {
    const update = settingsUpdateSchema.parse(input)
    const next = { ...this.stored }
    const unlocked = { ...this.unlocked }
    for (const provider of providers) {
      const key = update.keys[provider]
      if (key === undefined) continue
      if (key === '') {
        delete next[provider]
        delete unlocked[provider]
        continue
      }
      if (!(await safeStorage.isAsyncEncryptionAvailable()))
        throw new Error('暗号化の準備ができていません。アプリを開き直してください。')
      next[provider] = (await safeStorage.encryptStringAsync(key.trim())).toString('base64')
      unlocked[provider] = key.trim()
    }
    this.write('keys.enc.json', next)
    this.write('settings.json', update.settings)
    this.stored = next
    this.unlocked = unlocked
    this.settings = update.settings
    return this.get()
  }
  private write(name: string, value: unknown) {
    const file = join(this.directory, name)
    writeFileSync(file + '.tmp', JSON.stringify(value, null, 2), { mode: 0o600 })
    renameSync(file + '.tmp', file)
  }
}
