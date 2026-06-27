import { DatabaseSync } from 'node:sqlite'

/**
 * Local persistence (S6). Two responsibilities, one small SQLite file in the
 * user's data dir (no server, no cloud — PROJECT.md "local first"):
 *   - a generic TTL **cache** so repeat reads are instant and the target network sees fewer
 *     requests (lower detection risk);
 *   - the structured **action log**, so the tray Logs screen can show what the
 *     app did, surviving restarts.
 *
 * Uses Node's built-in `node:sqlite` (available in the Electron 24 runtime) — no
 * native module to rebuild. Synchronous API, which suits our single-writer daemon.
 */

export interface LogRow {
  id: number
  ts: number
  event: string
  fields: Record<string, unknown>
}

export interface Store {
  /** Cached value if present and unexpired, else null (expired rows are dropped). */
  cacheGet<T>(key: string): T | null
  /** Upsert a value with a time-to-live in ms. */
  cacheSet(key: string, value: unknown, ttlMs: number): void
  /** Delete every expired cache row; returns how many were purged. */
  sweepExpiredCache(): number
  /** Append a structured action-log event. */
  logEvent(event: string, fields: Record<string, unknown>, ts?: number): void
  /** Most-recent log rows, newest first. */
  recentLogs(limit?: number): LogRow[]
  /** Row counts for the dashboard ("local brain" made visible). */
  stats(): { cacheCount: number; logCount: number }
  close(): void
}

/** Keep the action log bounded so the file never grows without limit. */
const LOG_RETENTION = 2000

/**
 * Open (creating + migrating if needed) the SQLite store at `dbPath`. Pass
 * `':memory:'` for tests. `now` is injectable for deterministic TTL tests.
 */
export function openStore(dbPath: string, now: () => number = Date.now): Store {
  const db = new DatabaseSync(dbPath)
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS cache (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS action_log (
      id     INTEGER PRIMARY KEY AUTOINCREMENT,
      ts     INTEGER NOT NULL,
      event  TEXT NOT NULL,
      fields TEXT NOT NULL
    );
    -- Bound the log to the most-recent LOG_RETENTION rows on every insert.
    CREATE TRIGGER IF NOT EXISTS action_log_prune AFTER INSERT ON action_log
    BEGIN
      DELETE FROM action_log
      WHERE id <= (SELECT MAX(id) FROM action_log) - ${LOG_RETENTION};
    END;
  `)

  const selCache = db.prepare('SELECT value, expires_at FROM cache WHERE key = ?')
  const delCache = db.prepare('DELETE FROM cache WHERE key = ?')
  const sweepCache = db.prepare('DELETE FROM cache WHERE expires_at <= ?')
  const upsertCache = db.prepare(
    'INSERT INTO cache (key, value, expires_at) VALUES (?, ?, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at'
  )
  const insLog = db.prepare('INSERT INTO action_log (ts, event, fields) VALUES (?, ?, ?)')
  const selLogs = db.prepare('SELECT id, ts, event, fields FROM action_log ORDER BY id DESC LIMIT ?')
  const countCache = db.prepare('SELECT COUNT(*) AS n FROM cache')
  const countLog = db.prepare('SELECT COUNT(*) AS n FROM action_log')

  // Cache rows are only dropped lazily (on a re-read of the same key), so a key
  // written once and never re-requested would linger forever. Purge everything
  // already expired on open; the daemon also sweeps periodically (see index.ts).
  sweepCache.run(now())

  return {
    cacheGet<T>(key: string): T | null {
      const row = selCache.get(key) as { value: string; expires_at: number } | undefined
      if (!row) return null
      if (row.expires_at <= now()) {
        delCache.run(key)
        return null
      }
      try {
        return JSON.parse(row.value) as T
      } catch {
        return null
      }
    },
    cacheSet(key: string, value: unknown, ttlMs: number): void {
      upsertCache.run(key, JSON.stringify(value), now() + ttlMs)
    },
    sweepExpiredCache(): number {
      return Number(sweepCache.run(now()).changes ?? 0)
    },
    logEvent(event: string, fields: Record<string, unknown>, ts = now()): void {
      insLog.run(ts, event, JSON.stringify(fields ?? {}))
    },
    recentLogs(limit = 200): LogRow[] {
      const rows = selLogs.all(limit) as { id: number; ts: number; event: string; fields: string }[]
      return rows.map((r) => {
        let fields: Record<string, unknown> = {}
        try {
          fields = JSON.parse(r.fields) as Record<string, unknown>
        } catch {
          /* keep {} */
        }
        return { id: r.id, ts: r.ts, event: r.event, fields }
      })
    },
    stats(): { cacheCount: number; logCount: number } {
      const c = countCache.get() as { n: number }
      const l = countLog.get() as { n: number }
      return { cacheCount: c.n, logCount: l.n }
    },
    close(): void {
      db.close()
    }
  }
}
