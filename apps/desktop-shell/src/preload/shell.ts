/**
 * Preload bridge for the local launcher UI. This is the ONLY preload in the
 * shell: remote server content windows run without one, so a server never gains
 * capabilities beyond a browser tab. The surface below is deliberately limited
 * to server-list management — no filesystem, no shell, no host power.
 */
import { contextBridge, ipcRenderer } from 'electron'

const invoke = (channel: string, ...args: unknown[]): Promise<unknown> => ipcRenderer.invoke(channel, ...args)

contextBridge.exposeInMainWorld('coharnessShell', {
  getState: () => invoke('shell:get-state'),
  addServer: (input: string, allowUnverified?: boolean) => invoke('shell:add-server', input, allowUnverified),
  openServer: (id: string) => invoke('shell:open-server', id),
  removeServer: (id: string) => invoke('shell:remove-server', id),
  onFocusAddForm: (listener: () => void) => {
    const wrapped = (): void => { listener() }
    ipcRenderer.on('shell:focus-add-form', wrapped)
    return () => { ipcRenderer.removeListener('shell:focus-add-form', wrapped) }
  },
})
