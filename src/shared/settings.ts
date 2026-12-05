import type { z } from 'zod'
import type { settingsSchema, settingsUpdateSchema } from './settings-schema'

export type Settings = z.infer<typeof settingsSchema>
export const defaultSettings: Settings = {
  shortcuts: { quick: 'Command+U', open: 'Command+Control+J' },
  yourLanguage: 'ja',
  translationLanguage: 'en',
  sendKey: 'mod-enter',
  launchAtLogin: false,
  appearance: 'system',
  keys: { groq: false, openai: false },
}
export type SettingsUpdate = z.infer<typeof settingsUpdateSchema>
export type ShortcutStatus = {
  quick: { accelerator: string; registered: boolean }
  open: { accelerator: string; registered: boolean }
}
export type Permissions = { accessibility: boolean; postEvent: boolean }
