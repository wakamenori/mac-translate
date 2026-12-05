import type {
  Settings,
  SettingsUpdate,
  KeyAvailability,
  Permissions,
  ShortcutStatus,
} from './settings'
import type { TranslationSession, SessionAction, KeyPhraseState } from './session'
export type AppSnapshot = {
  settings: Settings
  keys: KeyAvailability
  loginItemPending: boolean
  permissions: Permissions
  shortcuts: ShortcutStatus
  session: TranslationSession
  keyPhrase: KeyPhraseState
}
export type IPCContract = {
  'app:get': { request: void; response: AppSnapshot }
  'settings:save': { request: SettingsUpdate; response: AppSnapshot }
  'translation:start': { request: string; response: void }
  'translation:abort': { request: void; response: void }
  'translation:copy': { request: void; response: void }
  'permissions:open': { request: void; response: void }
  'link:open': { request: string; response: void }
  'selection:reply': { request: { id: number; text: string }; response: void }
  'shortcuts:recording': { request: { id: string; active: boolean }; response: void }
}
export const channels = {
  get: 'app:get',
  settings: 'settings:save',
  start: 'translation:start',
  abort: 'translation:abort',
  copy: 'translation:copy',
  permissions: 'permissions:open',
  link: 'link:open',
  selection: 'selection:reply',
  recording: 'shortcuts:recording',
  event: 'app:event',
} as const
export type AppEvent =
  | { kind: 'session'; action: SessionAction }
  | { kind: 'keyPhrase'; state: KeyPhraseState }
  | { kind: 'settings' }
  | { kind: 'copied' }
  | { kind: 'focusInput'; clear: boolean }
  | { kind: 'openSettings' }
  | { kind: 'shortcutRecordingEnded'; id: string }
  | { kind: 'selection'; id: number }
export type Invoke = <K extends keyof IPCContract>(
  channel: K,
  request: IPCContract[K]['request'],
) => Promise<IPCContract[K]['response']>
export type Bridge = {
  invoke: Invoke
  subscribe: (listener: (event: AppEvent) => void) => () => void
}
