import { z } from 'zod'
import { defaultSettings, type Settings } from './settings'

export const languageSchema = z.string().regex(/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/)
const shortcutSchema = z.string().min(1).max(100)
const shortcutsSchema = z.object({ quick: shortcutSchema, open: shortcutSchema })
export const settingsSchema = z.object({
  shortcuts: shortcutsSchema,
  yourLanguage: languageSchema,
  translationLanguage: languageSchema,
  sendKey: z.enum(['mod-enter', 'enter']),
  launchAtLogin: z.boolean(),
  appearance: z.enum(['system', 'light', 'dark']),
})

const legacySettingsSchema = z
  .object({
    shortcuts: z
      .object({
        quick: shortcutSchema.catch(defaultSettings.shortcuts.quick),
        open: shortcutSchema.catch(defaultSettings.shortcuts.open),
      })
      .catch(defaultSettings.shortcuts),
    yourLanguage: languageSchema.catch(defaultSettings.yourLanguage),
    translationLanguage: languageSchema.catch(defaultSettings.translationLanguage),
    sendKey: settingsSchema.shape.sendKey.catch(defaultSettings.sendKey),
    launchAtLogin: settingsSchema.shape.launchAtLogin.catch(defaultSettings.launchAtLogin),
    appearance: settingsSchema.shape.appearance.catch(defaultSettings.appearance),
  })
  .catch(defaultSettings)

export function loadSettings(value: unknown): Settings {
  return legacySettingsSchema.parse(value)
}

export const settingsPatchSchema = settingsSchema
  .extend({ shortcuts: shortcutsSchema.partial().strict() })
  .partial()
  .strict()
// An omitted key leaves storage alone. An empty string removes the stored key.
const keyUpdateSchema = z.union([z.literal(''), z.string().max(1024).trim().min(1)])
export const keyUpdatesSchema = z.strictObject({
  groq: keyUpdateSchema.optional(),
  openai: keyUpdateSchema.optional(),
})
export const settingsUpdateSchema = z.strictObject({
  settings: settingsPatchSchema.optional(),
  keys: keyUpdatesSchema,
})
