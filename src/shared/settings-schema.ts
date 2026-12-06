import { z } from 'zod'
import { defaultSettings, type Settings } from './settings'

const shortcutSchema = z.string().min(1).max(100)
const shortcutsSchema = z.object({ quick: shortcutSchema, open: shortcutSchema })
export const settingsSchema = z.object({
  shortcuts: shortcutsSchema,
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
const keyUpdateSchema = z.string().max(1024).trim().min(1).nullable()
export const keyUpdatesSchema = z.strictObject({
  groq: keyUpdateSchema.optional(),
  openai: keyUpdateSchema.optional(),
})
export const settingsUpdateSchema = z.strictObject({
  settings: settingsPatchSchema.optional(),
  keys: keyUpdatesSchema,
})
