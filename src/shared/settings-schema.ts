import { z } from 'zod'
import { defaultSettings, type Settings } from './settings'

export const languageSchema = z.string().regex(/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/)
export const settingsSchema = z.object({
  shortcuts: z.object({ quick: z.string().min(1).max(100), open: z.string().min(1).max(100) }),
  yourLanguage: languageSchema,
  translationLanguage: languageSchema,
  sendKey: z.enum(['mod-enter', 'enter']),
  launchAtLogin: z.boolean(),
  appearance: z.enum(['system', 'light', 'dark']),
  keys: z.object({ groq: z.boolean(), openai: z.boolean() }),
})
export function loadSettings(value: unknown): Settings {
  const result = settingsSchema.safeParse(value)
  return result.success ? result.data : structuredClone(defaultSettings)
}
export const settingsUpdateSchema = z.object({
  settings: settingsSchema,
  keys: z.object({
    groq: z.string().max(1024).optional(),
    openai: z.string().max(1024).optional(),
  }),
})
