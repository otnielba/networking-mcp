import { describe, it, expect } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from './db'

describe('openStore — cache', () => {
  it('stores and returns a value before expiry, drops it after', () => {
    let t = 1000
    const store = openStore(':memory:', () => t)
    store.cacheSet('profile:gates', { name: 'Bill' }, 5000)
    expect(store.cacheGet('profile:gates')).toEqual({ name: 'Bill' })
    t = 5999
    expect(store.cacheGet('profile:gates')).toEqual({ name: 'Bill' })
    t = 6001 // past expiry (1000 + 5000)
    expect(store.cacheGet('profile:gates')).toBeNull()
    store.close()
  })

  it('upserts an existing key', () => {
    const store = openStore(':memory:', () => 0)
    store.cacheSet('k', 1, 1000)
    store.cacheSet('k', 2, 1000)
    expect(store.cacheGet('k')).toBe(2)
    store.close()
  })

  it('returns null for a missing key', () => {
    const store = openStore(':memory:', () => 0)
    expect(store.cacheGet('nope')).toBeNull()
    store.close()
  })

  it('sweepExpiredCache purges only expired rows (not live or unread ones)', () => {
    let t = 1000
    const store = openStore(':memory:', () => t)
    store.cacheSet('profile:expired', { a: 1 }, 1000) // expires at 2000
    store.cacheSet('profile:live', { a: 2 }, 10_000) // expires at 11_000

    t = 5000 // past the first TTL, before the second
    expect(store.sweepExpiredCache()).toBe(1)
    expect(store.stats().cacheCount).toBe(1)
    expect(store.cacheGet('profile:live')).toEqual({ a: 2 })
    store.close()
  })

  it('purges already-expired rows on open', () => {
    // Seed an entry, then reopen the SAME file with a clock past its expiry.
    const file = join(mkdtempSync(join(tmpdir(), 'lmcp-db-')), 'store.db')
    const first = openStore(file, () => 1000)
    first.cacheSet('profile:stale', { a: 1 }, 1000) // expires at 2000
    first.close()

    const second = openStore(file, () => 9999) // opens past expiry → sweeps
    expect(second.stats().cacheCount).toBe(0)
    second.close()
  })
})

describe('openStore — action log', () => {
  it('appends and returns events newest-first', () => {
    let t = 100
    const store = openStore(':memory:', () => t)
    store.logEvent('TOOL_CALL', { tool: 'get_profile' })
    t = 200
    store.logEvent('READ_MESSAGES', { id: 'x', count: 3 })
    const rows = store.recentLogs(10)
    expect(rows.map((r) => r.event)).toEqual(['READ_MESSAGES', 'TOOL_CALL'])
    expect(rows[0]).toMatchObject({ ts: 200, fields: { id: 'x', count: 3 } })
    store.close()
  })

  it('respects the limit', () => {
    const store = openStore(':memory:', () => 0)
    for (let i = 0; i < 10; i++) store.logEvent('TOOL_CALL', { i })
    expect(store.recentLogs(3)).toHaveLength(3)
    store.close()
  })

  it('bounds the action log to the most recent 2000 rows', () => {
    const store = openStore(':memory:', () => 0)
    for (let i = 0; i < 2005; i++) store.logEvent('TOOL_CALL', { i })

    const rows = store.recentLogs(3000)

    expect(rows).toHaveLength(2000)
    expect(rows[0].fields).toEqual({ i: 2004 })
    expect(rows.at(-1)?.fields).toEqual({ i: 5 })
    store.close()
  })
})
