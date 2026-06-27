import { join } from 'node:path'
import { app } from 'electron'
import type { Page } from 'playwright-core'
import { launchSession, isLoggedIn, openTargetNetwork } from '../browser/session'
import { logAction } from './logging/logger'

export type SessionStatus = 'not-launched' | 'awaiting-login' | 'connected'

const LOGIN_POLL_MS = 3000
const LOGIN_POLL_TIMEOUT_MS = 5 * 60 * 1000
const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/**
 * Owns the target-network browser session lifecycle in the main process.
 *
 * ── Why a fresh context per fetch (not one long-lived window) ──────────────
 * The target site's SPA only renders a profile cleanly on the FIRST navigation in a
 * browser process; every later navigation (same tab, fresh tab, soft-nav, even
 * a reload) leaves the hydrated cards empty — the server still sends the data,
 * the client just won't render it. The only reliable reset is a new browser
 * process. So each browser operation launches its own persistent context and
 * closes it when done: every fetch is "nav #1", which always works. The
 * persistent userDataDir keeps the login across launches; its single-instance
 * lock serializes operations (which the rate-safety model wants anyway).
 *
 * This deliberately reverses the old "one reused page" assumption — reuse is
 * exactly what broke multi-profile research. (See ROADMAP tech-debt #1.)
 */
export class SessionManager {
  private connecting = false
  /** Last observed login state (from connect or any fetch). null = unknown. */
  private lastLoggedIn: boolean | null = null

  constructor(private readonly onStatusChange: () => void) {}

  /** Dedicated automation profile dir — never the user's everyday Chrome profile. */
  private userDataDir(): string {
    return join(app.getPath('userData'), 'chrome-profile')
  }

  status(): SessionStatus {
    if (this.connecting) return 'awaiting-login'
    return this.lastLoggedIn ? 'connected' : 'not-launched'
  }

  /**
   * Run a browser operation in a FRESH persistent context, then close it.
   * Checks login first: if the session isn't authenticated, `fn` never runs and
   * `{ loggedIn: false, result: null }` comes back so the caller can prompt the
   * user to connect. Callers should invoke this through the job queue so only
   * one context holds the profile-dir lock at a time.
   */
  async withFreshContext<T>(fn: (page: Page) => Promise<T>): Promise<{ loggedIn: boolean; result: T | null }> {
    const handle = await launchSession(this.userDataDir())
    logAction('SESSION_LAUNCH', { mode: 'fetch' })
    try {
      const loggedIn = await isLoggedIn(handle.context)
      this.setLoggedIn(loggedIn)
      if (!loggedIn) return { loggedIn: false, result: null }
      const result = await fn(handle.page)
      return { loggedIn: true, result }
    } finally {
      await handle.context.close().catch(() => {})
    }
  }

  /**
   * Open the target network for the one-time login. Launches a visible window, polls for
   * the `li_at` cookie while the user logs in by hand, then CLOSES the window
   * (the session persists to disk) so it can't hold the profile-dir lock against
   * later fetches. If already authenticated, returns immediately.
   */
  async connect(): Promise<SessionStatus> {
    if (this.connecting) return this.status()
    this.connecting = true
    this.onStatusChange()
    const handle = await launchSession(this.userDataDir())
    try {
      const state = await openTargetNetwork(handle.page)
      logAction('STATE_CLASSIFIED', { where: 'connect', state })
      await handle.page.bringToFront().catch(() => {})

      const start = Date.now()
      let loggedIn = await isLoggedIn(handle.context)
      while (!loggedIn && Date.now() - start < LOGIN_POLL_TIMEOUT_MS) {
        await delay(LOGIN_POLL_MS)
        loggedIn = await isLoggedIn(handle.context)
      }
      this.setLoggedIn(loggedIn)
      if (loggedIn) logAction('SESSION_AUTHENTICATED', {})
      return this.status()
    } finally {
      this.connecting = false
      await handle.context.close().catch(() => {})
      this.onStatusChange()
    }
  }

  private setLoggedIn(loggedIn: boolean): void {
    if (this.lastLoggedIn !== loggedIn) {
      this.lastLoggedIn = loggedIn
      this.onStatusChange()
    }
  }

  /** Nothing long-lived to tear down now; kept for the quit-time contract. */
  async close(): Promise<void> {
    this.lastLoggedIn = null
  }
}
