import { contextBridge, ipcRenderer } from 'electron'
import { channels, type Bridge, type Invoke, type AppEvent } from '../shared/ipc'
const invoke: Invoke = (channel, request) => ipcRenderer.invoke(channel, request)
const bridge: Bridge = {
  invoke,
  subscribe: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, event: AppEvent) => listener(event)
    ipcRenderer.on(channels.event, handler)
    return () => ipcRenderer.removeListener(channels.event, handler)
  },
}
contextBridge.exposeInMainWorld('yakusu', bridge)
