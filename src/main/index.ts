import { join } from 'node:path'
import { app, Tray, Menu, nativeImage, dialog, BrowserWindow, ipcMain } from 'electron'
import type { Tray as TrayInstance } from 'electron'
import { MCP_HOST, MCP_PORT, APP_VERSION } from '../shared/config'
import { logAction, logger, setActionSink } from './logging/logger'
import { startMcpServer, type DaemonServer } from './mcp/server'
import { writeClientConfig } from './clients/claude-config'
import { SessionManager, type SessionStatus } from './session-manager'
import { JobQueue } from '../core/queue'
import { openStore, type Store } from './storage/db'
import { migrateLegacyProfile } from './migrate-legacy-profile'

// Tray-first app: no main window, no dock icon. The React tray screens arrive in
// a later section; for now this proves the daemon boots, serves MCP, and can log
// the user into the target network once in a persistent browser session.

let tray: TrayInstance | null = null
let daemon: DaemonServer | null = null
let session: SessionManager | null = null
let store: Store | null = null
let dashboard: BrowserWindow | null = null
let cacheSweep: ReturnType<typeof setInterval> | null = null

/** How often the long-running daemon purges expired cache rows. */
const CACHE_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000

async function bootstrap(): Promise<void> {
  if (process.platform === 'darwin') app.dock?.hide()

  registerDashboardIpc()

  // First run after the linkedin-mcp → networking-mcp rename: carry the old
  // install's authenticated profile (and log history) into the new userData dir
  // so the user isn't silently logged out. No-op once migrated; never fatal.
  try {
    migrateLegacyProfile(app.getPath('appData'), app.getPath('userData'))
  } catch (err) {
    logger.error({ err: String(err) }, 'legacy profile migration failed (continuing; user may need to reconnect)')
  }

  // Local SQLite (cache + action log). Persist every action-log event so the
  // tray Logs screen survives restarts. A storage failure must not stop the
  // daemon, so this is best-effort.
  try {
    store = openStore(join(app.getPath('userData'), 'networking-mcp.db'))
    setActionSink((event, fields, ts) => store?.logEvent(event, fields, ts))
    // openStore purges expired cache rows on open; the daemon can run for days,
    // so also sweep on an interval to keep the cache (and file) from drifting up.
    cacheSweep = setInterval(() => store?.sweepExpiredCache(), CACHE_SWEEP_INTERVAL_MS)
    cacheSweep.unref?.()
  } catch (err) {
    logger.error({ err: String(err) }, 'failed to open SQLite store (continuing without cache/log persistence)')
    store = null
  }

  session = new SessionManager(rebuildMenu)
  const queue = new JobQueue()
  daemon = await startMcpServer({ session, queue, store: store ?? undefined })

  // macOS shows a text title in the menu bar; a real template icon asset
  // replaces this empty image in a later UI pass.
  tray = new Tray(nativeImage.createEmpty())
  if (process.platform === 'darwin') tray.setTitle(' in')
  tray.setToolTip('Networking MCP')
  rebuildMenu()

  logAction('TRAY_READY', { host: MCP_HOST, port: MCP_PORT })
}

const SESSION_LABELS: Record<SessionStatus, string> = {
  'not-launched': '○ Networking — not connected',
  'awaiting-login': '◐ Networking — waiting for login…',
  connected: '● Networking — connected'
}

function rebuildMenu(): void {
  if (!tray) return
  const status = session?.status() ?? 'not-launched'
  const menu = Menu.buildFromTemplate([
    { label: `Networking MCP — serving on ${MCP_HOST}:${MCP_PORT}`, enabled: false },
    { type: 'separator' },
    { label: SESSION_LABELS[status], enabled: false },
    {
      label: status === 'connected' ? 'Reopen Networking' : 'Connect Networking…',
      click: () => void connectNetworking()
    },
    { type: 'separator' },
    { label: 'Logs & Status…', click: () => openDashboard() },
    { label: 'Connect Claude Desktop…', click: () => void connectClaude() },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() }
  ])
  tray.setContextMenu(menu)
}

async function connectNetworking(): Promise<void> {
  if (!session) return
  try {
    await session.connect()
  } catch (err) {
    logger.error({ err: String(err) }, 'connect_networking failed')
    await dialog.showMessageBox({
      type: 'error',
      title: 'Connect Networking',
      message: 'Could not open the Networking browser session.',
      detail:
        String(err) +
        '\n\nThis usually means Google Chrome is not installed. Chrome is required for now.'
    })
  }
}

/** Path to the bundled stdio bridge that the client will spawn. */
function bridgePath(): string {
  return join(app.getAppPath(), 'out', 'bridge', 'index.cjs')
}

async function connectClaude(): Promise<void> {
  try {
    const { configPath, action } = writeClientConfig({ bridgePath: bridgePath() })
    logAction('CLIENT_CONNECT', { client: 'claude-desktop', result: action, configPath })
    await dialog.showMessageBox({
      type: 'info',
      title: 'Connect Claude Desktop',
      message:
        action === 'unchanged'
          ? 'Claude Desktop is already configured for Networking MCP.'
          : 'Claude Desktop configured for Networking MCP.',
      detail: `${configPath}\n\nRestart Claude Desktop to load the networking tools.`
    })
  } catch (err) {
    logger.error({ err: String(err) }, 'connect_claude failed')
    await dialog.showMessageBox({
      type: 'error',
      title: 'Connect Claude Desktop',
      message: 'Could not update the Claude Desktop config.',
      detail: String(err)
    })
  }
}

/**
 * Dashboard IPC (S6 Logs + Status). The renderer reads session status + the
 * persisted action log, and can trigger the two connect flows. Registered once.
 */
function registerDashboardIpc(): void {
  ipcMain.handle('ui:status', () => ({
    session: session?.status() ?? 'not-launched',
    mcp: `${MCP_HOST}:${MCP_PORT}`,
    version: APP_VERSION,
    ...(store?.stats() ?? { cacheCount: 0, logCount: 0 })
  }))
  ipcMain.handle('ui:logs', (_e, limit: number) => store?.recentLogs(limit ?? 200) ?? [])
  ipcMain.handle('ui:connect-networking', () => connectNetworking())
  ipcMain.handle('ui:connect-claude', () => connectClaude())
}

/** Open (or focus) the Logs & Status window — the local brain, made visible. */
function openDashboard(): void {
  if (dashboard && !dashboard.isDestroyed()) {
    dashboard.show()
    dashboard.focus()
    return
  }
  if (process.platform === 'darwin') app.dock?.show().catch(() => {})
  dashboard = new BrowserWindow({
    width: 860,
    height: 620,
    title: 'Networking MCP',
    backgroundColor: '#0b0f14',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })
  dashboard.on('closed', () => {
    dashboard = null
    // No windows left → hide the dock icon again (tray-first app).
    if (process.platform === 'darwin' && BrowserWindow.getAllWindows().length === 0) app.dock?.hide()
  })

  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (devUrl) void dashboard.loadURL(devUrl)
  else void dashboard.loadFile(join(__dirname, '../renderer/index.html'))
}

app.whenReady().then(bootstrap).catch((err) => {
  logger.error({ err: String(err) }, 'failed to bootstrap daemon')
  app.exit(1)
})

// Tray app: do not quit when (non-existent) windows close.
app.on('window-all-closed', () => {
  /* keep the daemon running in the tray */
})

app.on('before-quit', async (e) => {
  if (daemon || session) {
    e.preventDefault()
    const d = daemon
    const s = session
    daemon = null
    session = null
    // Race cleanup against a timeout so the app always quits even if the daemon
    // or browser hangs while shutting down.
    const timeout = new Promise<void>((resolve) => setTimeout(resolve, 3000))
    await Promise.race([
      Promise.all([d?.close().catch(() => {}), s?.close().catch(() => {})]),
      timeout
    ])
    setActionSink(null)
    if (cacheSweep) {
      clearInterval(cacheSweep)
      cacheSweep = null
    }
    try {
      store?.close()
    } catch {
      /* ignore */
    }
    store = null
    app.quit()
  }
})
