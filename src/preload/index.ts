import { contextBridge, ipcRenderer } from 'electron'
import {
  channels,
  type AppEvent,
  type Bridge,
  type IPCArgs,
  type IPCResponse,
  type RequestChannel,
} from '../shared/ipc'

function requestMethod<K extends RequestChannel>(channel: K) {
  return (...args: IPCArgs<K>) => ipcRenderer.invoke(channel, ...args) as Promise<IPCResponse<K>>
}

const bridge: Bridge = {
  getApp: requestMethod(channels.get),
  saveSettings: requestMethod(channels.settings),
  signInChatGPT: requestMethod(channels.signIn),
  cancelChatGPTSignIn: requestMethod(channels.cancelSignIn),
  signOutChatGPT: requestMethod(channels.signOut),
  unlockChatGPT: requestMethod(channels.unlock),
  forgetChatGPT: requestMethod(channels.forget),
  chatGPTModels: requestMethod(channels.models),
  startTranslation: requestMethod(channels.start),
  startReading: requestMethod(channels.startRead),
  setTranslationMode: requestMethod(channels.mode),
  selectInspection: requestMethod(channels.inspect),
  getTranslationDisplay: requestMethod(channels.display),
  abortTranslation: requestMethod(channels.abort),
  copyTranslation: requestMethod(channels.copy),
  explainSelection: requestMethod(channels.explain),
  removeStudyItem: requestMethod(channels.removeStudy),
  runStudyAction: requestMethod(channels.studyAction),
  openPermissions: requestMethod(channels.permissions),
  openLink: requestMethod(channels.link),
  replySelection: requestMethod(channels.selection),
  setShortcutRecording: requestMethod(channels.recording),
  subscribe: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, event: AppEvent) => listener(event)
    ipcRenderer.on(channels.event, handler)
    return () => ipcRenderer.removeListener(channels.event, handler)
  },
}
contextBridge.exposeInMainWorld('yakusu', bridge)
