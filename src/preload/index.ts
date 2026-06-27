import { contextBridge, ipcRenderer } from 'electron'

/** What the dashboard window can read/do, exposed on `window.dashboard`. */
export interface DashboardApi {
  getStatus(): Promise<DashboardStatus>
  getLogs(limit?: number): Promise<LogRow[]>
  connectNetworking(): Promise<void>
  connectClaude(): Promise<void>
}

export interface DashboardStatus {
  session: 'not-launched' | 'awaiting-login' | 'connected'
  mcp: string
  version: string
  /** Number of cached entries + persisted log rows (the "local brain", made visible). */
  cacheCount: number
  logCount: number
}

export interface LogRow {
  id: number
  ts: number
  event: string
  fields: Record<string, unknown>
}

const api: DashboardApi = {
  getStatus: () => ipcRenderer.invoke('ui:status'),
  getLogs: (limit) => ipcRenderer.invoke('ui:logs', limit),
  connectNetworking: () => ipcRenderer.invoke('ui:connect-networking'),
  connectClaude: () => ipcRenderer.invoke('ui:connect-claude')
}

contextBridge.exposeInMainWorld('dashboard', api)
