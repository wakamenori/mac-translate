import type { IPCInput } from './ipc-requests'
import type { Settings, KeyAvailability, Permissions, ShortcutStatus } from './settings'
import type { TranslationDisplay } from './session'
export type AppSettings = {
  settings: Settings
  keys: KeyAvailability
  loginItemPending: boolean
  permissions: Permissions
  shortcuts: ShortcutStatus
}
export type AppSnapshot = AppSettings & { translation: TranslationDisplay }
export const channels = {
  get: 'app:get',
  settings: 'settings:save',
  start: 'translation:start',
  display: 'translation:display',
  abort: 'translation:abort',
  copy: 'translation:copy',
  sentence: 'translation:sentence',
  undo: 'translation:undo',
  permissions: 'permissions:open',
  link: 'link:open',
  selection: 'selection:reply',
  recording: 'shortcuts:recording',
  event: 'app:event',
} as const
type Replies = {
  [channels.get]: AppSnapshot
  [channels.settings]: AppSnapshot
  [channels.display]: TranslationDisplay
  [channels.sentence]: 'restore-draft' | void
}
export type RequestChannel = Exclude<
  (typeof channels)[keyof typeof channels],
  typeof channels.event
>
export type IPCResponse<K extends RequestChannel> = K extends keyof Replies ? Replies[K] : void

export type AppEvent =
  | { kind: 'translation'; display: TranslationDisplay }
  | { kind: 'translationPending'; revision: number }
  | { kind: 'settings' }
  | { kind: 'copied' }
  | { kind: 'focusInput' }
  | { kind: 'openSettings' }
  | { kind: 'shortcutRecordingEnded'; id: string }
  | { kind: 'selection'; id: number }
export type IPCArgs<K extends RequestChannel> =
  IPCInput<K> extends undefined ? [] : [request: IPCInput<K>]
type BridgeMethod<K extends RequestChannel> = (...args: IPCArgs<K>) => Promise<IPCResponse<K>>
export type Bridge = {
  getApp: BridgeMethod<typeof channels.get>
  saveSettings: BridgeMethod<typeof channels.settings>
  startTranslation: BridgeMethod<typeof channels.start>
  getTranslationDisplay: BridgeMethod<typeof channels.display>
  abortTranslation: BridgeMethod<typeof channels.abort>
  copyTranslation: BridgeMethod<typeof channels.copy>
  translateSentence: BridgeMethod<typeof channels.sentence>
  undoSentence: BridgeMethod<typeof channels.undo>
  openPermissions: BridgeMethod<typeof channels.permissions>
  openLink: BridgeMethod<typeof channels.link>
  replySelection: BridgeMethod<typeof channels.selection>
  setShortcutRecording: BridgeMethod<typeof channels.recording>
  subscribe: (listener: (event: AppEvent) => void) => () => void
}
