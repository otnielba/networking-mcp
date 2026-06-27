import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrateLegacyProfile } from './migrate-legacy-profile'

describe('migrateLegacyProfile', () => {
  let appData: string

  beforeEach(() => {
    appData = mkdtempSync(join(tmpdir(), 'lmcp-migrate-'))
  })
  afterEach(() => {
    rmSync(appData, { recursive: true, force: true })
  })

  /** Seed a legacy linkedin-mcp install with a profile + DB under appData. */
  function seedLegacy(): void {
    const legacy = join(appData, 'linkedin-mcp')
    mkdirSync(join(legacy, 'chrome-profile', 'Default'), { recursive: true })
    writeFileSync(join(legacy, 'chrome-profile', 'Default', 'Cookies'), 'li_at=secret')
    writeFileSync(join(legacy, 'chrome-profile', 'SingletonLock'), 'stale')
    writeFileSync(join(legacy, 'linkedin-mcp.db'), 'sqlite-bytes')
    writeFileSync(join(legacy, 'linkedin-mcp.db-wal'), 'wal-bytes')
  }

  it('copies the legacy profile and DB into the new userData on first run', () => {
    seedLegacy()
    const userData = join(appData, 'networking-mcp')

    expect(migrateLegacyProfile(appData, userData)).toBe(true)
    expect(readFileSync(join(userData, 'chrome-profile', 'Default', 'Cookies'), 'utf8')).toBe('li_at=secret')
    expect(readFileSync(join(userData, 'networking-mcp.db'), 'utf8')).toBe('sqlite-bytes')
    expect(readFileSync(join(userData, 'networking-mcp.db-wal'), 'utf8')).toBe('wal-bytes')
  })

  it('skips Chrome runtime singletons (stale lock files)', () => {
    seedLegacy()
    const userData = join(appData, 'networking-mcp')
    migrateLegacyProfile(appData, userData)
    expect(existsSync(join(userData, 'chrome-profile', 'SingletonLock'))).toBe(false)
  })

  it('leaves the legacy directory untouched (copy, not move)', () => {
    seedLegacy()
    migrateLegacyProfile(appData, join(appData, 'networking-mcp'))
    expect(existsSync(join(appData, 'linkedin-mcp', 'chrome-profile', 'Default', 'Cookies'))).toBe(true)
  })

  it('is a no-op when a profile already exists under the new name', () => {
    seedLegacy()
    const userData = join(appData, 'networking-mcp')
    mkdirSync(join(userData, 'chrome-profile'), { recursive: true })
    writeFileSync(join(userData, 'chrome-profile', 'marker'), 'new-session')

    expect(migrateLegacyProfile(appData, userData)).toBe(false)
    // The new session's profile must not be clobbered by the legacy copy.
    expect(existsSync(join(userData, 'chrome-profile', 'Default', 'Cookies'))).toBe(false)
    expect(existsSync(join(userData, 'chrome-profile', 'marker'))).toBe(true)
  })

  it('is a no-op when there is no legacy install', () => {
    const userData = join(appData, 'networking-mcp')
    expect(migrateLegacyProfile(appData, userData)).toBe(false)
    expect(existsSync(userData)).toBe(false)
  })

  it('does not overwrite an existing new-name DB', () => {
    seedLegacy()
    const userData = join(appData, 'networking-mcp')
    // Profile absent (so migration runs) but a DB already present under the new name.
    mkdirSync(userData, { recursive: true })
    writeFileSync(join(userData, 'networking-mcp.db'), 'keep-me')

    migrateLegacyProfile(appData, userData)
    expect(readFileSync(join(userData, 'networking-mcp.db'), 'utf8')).toBe('keep-me')
  })
})
