import type { SessionManager } from './session-manager'
import type { JobQueue } from '../core/queue'
import type { Store } from './storage/db'

/** Shared singletons passed into the MCP layer (one set for all client sessions). */
export interface AppDeps {
  session: SessionManager
  queue: JobQueue
  /** Local SQLite cache + action log. Optional so tests/probes can omit it. */
  store?: Store
}
