import { join } from 'node:path'
import { existsSync, mkdirSync, cpSync } from 'node:fs'
import { logAction } from './logging/logger'

/**
 * One-time migration for the `linkedin-mcp` → `networking-mcp` rename.
 *
 * Electron derives `userData` from the app name, so renaming the app orphaned
 * the previous install's data — the authenticated browser profile (the only
 * thing that's expensive to recreate: it's a hand-done login) and the
 * cache/action-log DB — under the legacy `…/linkedin-mcp` directory. On first
 * run of the renamed app we COPY them into the new location.
 *
 * Copy, not move: the legacy directory is left untouched as a fallback. The
 * whole thing is a no-op once a profile exists under the new name, so we never
 * clobber a session the user created post-rename, and re-running is safe.
 *
 * Pure in its inputs (dirs are passed in, not read from `app`) so it unit-tests
 * without Electron.
 */

const LEGACY_APP_NAME = 'linkedin-mcp'
const PROFILE_SUBDIR = 'chrome-profile'
const LEGACY_DB = 'linkedin-mcp.db'
const CURRENT_DB = 'networking-mcp.db'
/** SQLite WAL sidecars — copied alongside the DB so no committed rows are lost. */
const DB_SIDECARS = ['', '-wal', '-shm']

/** Chrome runtime singletons — stale after the old app exits; never copy them. */
const SINGLETON_RE = /[/\\]Singleton(Lock|Socket|Cookie)$/

/**
 * Copy the legacy profile (and DB history) into `userData` if, and only if,
 * there is a legacy profile and no profile yet under the new name. Returns true
 * when a migration was performed. Best-effort by contract: callers should guard
 * it so a failure can never block daemon boot.
 */
export function migrateLegacyProfile(appData: string, userData: string): boolean {
  const legacyDir = join(appData, LEGACY_APP_NAME)
  const legacyProfile = join(legacyDir, PROFILE_SUBDIR)
  const newProfile = join(userData, PROFILE_SUBDIR)

  // Nothing to carry over, or the new name already has its own session.
  if (!existsSync(legacyProfile) || existsSync(newProfile)) return false

  mkdirSync(userData, { recursive: true })
  cpSync(legacyProfile, newProfile, { recursive: true, filter: (src) => !SINGLETON_RE.test(src) })

  // History (cache + action log) is nice-to-have, not load-bearing — copy it
  // best-effort and don't let a DB hiccup undo the profile migration.
  try {
    for (const ext of DB_SIDECARS) {
      const from = join(legacyDir, LEGACY_DB + ext)
      const to = join(userData, CURRENT_DB + ext)
      if (existsSync(from) && !existsSync(to)) cpSync(from, to)
    }
  } catch {
    /* the session is what matters; log history is expendable */
  }

  logAction('LEGACY_PROFILE_MIGRATED', { from: legacyDir, to: userData })
  return true
}
