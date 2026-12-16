import { z } from 'zod'
import { defaultSettings, type Settings } from './settings'

const shortcutSchema = z.string().min(1).max(100)
const shortcutsSchema = z.object({
  quick: shortcutSchema,
  read: shortcutSchema.default('Command+Shift+U'),
  open: shortcutSchema,
})
export const accountIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_-]+$/)
export const modelSlugSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_.:-]+$/)
const translationSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('api') }),
  z.strictObject({
    kind: z.literal('chatgpt'),
    accountId: accountIdSchema,
    model: modelSlugSchema,
  }),
])
export const settingsSchema = z.object({
  translation: translationSchema.default({ kind: 'api' }),
  shortcuts: shortcutsSchema,
  sendKey: z.enum(['mod-enter', 'enter']),
  launchAtLogin: z.boolean(),
  appearance: z.enum(['system', 'light', 'dark']),
})

const legacySettingsSchema = z
  .object({
    translation: settingsSchema.shape.translation.catch(defaultSettings.translation),
    shortcuts: z
      .object({
        quick: shortcutSchema.catch(defaultSettings.shortcuts.quick),
        read: shortcutSchema.catch(defaultSettings.shortcuts.read),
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

const shortcutsPatchSchema = z.strictObject({
  quick: shortcutSchema.optional(),
  read: shortcutSchema.optional(),
  open: shortcutSchema.optional(),
})

export const settingsPatchSchema = settingsSchema
  .extend({ shortcuts: shortcutsPatchSchema, translation: translationSchema })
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
