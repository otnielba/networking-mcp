import pino from 'pino'
import { APP_NAME } from '../../shared/config'

/**
 * Single structured logger for the daemon. Every browser action and lifecycle
 * event logs through this (PROJECT.md: "No console logging inside production code").
 *
 * For now it emits JSON to stdout. A later section routes events into the SQLite
 * `action_log` table and the tray Logs screen; the call sites won't change.
 */
export const logger = pino({
  name: APP_NAME,
  level: process.env.LINKEDIN_MCP_LOG_LEVEL ?? 'info',
  base: undefined // drop pid/hostname noise; we add our own fields per event
})

/** Typed event names for browser/daemon actions (grows as operations are added). */
export type ActionEvent =
  | 'DAEMON_START'
  | 'DAEMON_STOP'
  | 'MCP_SESSION_OPEN'
  | 'MCP_SESSION_CLOSE'
  | 'TOOL_CALL'
  | 'TRAY_READY'
  | 'CLIENT_CONNECT'
  | 'LEGACY_PROFILE_MIGRATED'
  // Browser session lifecycle (S1) and engine (S2)
  | 'SESSION_LAUNCH'
  | 'SESSION_AUTHENTICATED'
  | 'SESSION_CLEARED'
  | 'STATE_CLASSIFIED'
  | 'VOYAGER_CAPTURE'
  | 'PROFILE_CAPTURE_SAVED'
  | 'READ_MESSAGES'
  | 'SEND_MESSAGE'

/**
 * Optional persistence sink (the SQLite action_log). Set once at bootstrap; kept
 * decoupled so the logger doesn't depend on storage. A throwing sink never breaks
 * logging.
 */
export type ActionSink = (event: ActionEvent, fields: Record<string, unknown>, ts: number) => void
let sink: ActionSink | null = null
export const setActionSink = (s: ActionSink | null): void => {
  sink = s
}

export const logAction = (
  event: ActionEvent,
  fields: Record<string, unknown> = {}
): void => {
  logger.info({ event, ...fields })
  if (sink) {
    try {
      sink(event, fields, Date.now())
    } catch {
      /* persistence must never break the action it logs */
    }
  }
}
