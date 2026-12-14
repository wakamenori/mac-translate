import type { z } from 'zod'
import type {
  keyUpdatesSchema,
  settingsPatchSchema,
  settingsSchema,
  settingsUpdateSchema,
} from './settings-schema'

export type Settings = z.infer<typeof settingsSchema>
export type ChatGPTSelection = Extract<Settings['translation'], { kind: 'chatgpt' }>
export type Revocation = 'confirmed' | 'unconfirmed'
export type ChatGPTAccount = {
  id: string
  label: string
  status: 'ready' | 'consent' | 'signedOut' | 'signOutFailed' | 'locked'
}
export const defaultSettings: Settings = {
  translation: { kind: 'api' },
  shortcuts: { quick: 'Command+U', read: 'Command+Shift+U', open: 'Command+Control+J' },
  sendKey: 'mod-enter',
  launchAtLogin: false,
  appearance: 'system',
}
export type KeyAvailability = { groq: boolean; openai: boolean }
export type KeyUpdates = z.infer<typeof keyUpdatesSchema>
export type SettingsPatch = z.infer<typeof settingsPatchSchema>
export type SettingsUpdate = z.infer<typeof settingsUpdateSchema>

export function sameTranslation(a: Settings['translation'], b: Settings['translation']) {
  if (a.kind === 'api' || b.kind === 'api') return a.kind === b.kind
  return a.accountId === b.accountId && a.model === b.model
}

export function applySettingsPatch(settings: Settings, patch: SettingsPatch = {}): Settings {
  return {
    translation: patch.translation ?? settings.translation,
    shortcuts: {
      quick: patch.shortcuts?.quick ?? settings.shortcuts.quick,
      read: patch.shortcuts?.read ?? settings.shortcuts.read,
      open: patch.shortcuts?.open ?? settings.shortcuts.open,
    },
    sendKey: patch.sendKey ?? settings.sendKey,
    launchAtLogin: patch.launchAtLogin ?? settings.launchAtLogin,
    appearance: patch.appearance ?? settings.appearance,
  }
}
export type ShortcutStatus = {
  quick: { accelerator: string; registered: boolean }
  read: { accelerator: string; registered: boolean }
  open: { accelerator: string; registered: boolean }
}
export type Permissions = { accessibility: boolean; postEvent: boolean }
