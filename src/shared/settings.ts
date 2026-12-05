import type { z } from 'zod'
import type {
  keyUpdatesSchema,
  settingsPatchSchema,
  settingsSchema,
  settingsUpdateSchema,
} from './settings-schema'

export type Settings = z.infer<typeof settingsSchema>
export const defaultSettings: Settings = {
  shortcuts: { quick: 'Command+U', open: 'Command+Control+J' },
  yourLanguage: 'ja',
  translationLanguage: 'en',
  sendKey: 'mod-enter',
  launchAtLogin: false,
  appearance: 'system',
}
export type KeyAvailability = { groq: boolean; openai: boolean }
export type KeyUpdates = z.infer<typeof keyUpdatesSchema>
export type SettingsPatch = z.infer<typeof settingsPatchSchema>
export type SettingsUpdate = z.infer<typeof settingsUpdateSchema>

export function applySettingsPatch(settings: Settings, patch: SettingsPatch = {}): Settings {
  return {
    shortcuts: {
      quick: patch.shortcuts?.quick ?? settings.shortcuts.quick,
      open: patch.shortcuts?.open ?? settings.shortcuts.open,
    },
    yourLanguage: patch.yourLanguage ?? settings.yourLanguage,
    translationLanguage: patch.translationLanguage ?? settings.translationLanguage,
    sendKey: patch.sendKey ?? settings.sendKey,
    launchAtLogin: patch.launchAtLogin ?? settings.launchAtLogin,
    appearance: patch.appearance ?? settings.appearance,
  }
}
export type ShortcutStatus = {
  quick: { accelerator: string; registered: boolean }
  open: { accelerator: string; registered: boolean }
}
export type Permissions = { accessibility: boolean; postEvent: boolean }
