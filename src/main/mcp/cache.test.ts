import { describe, expect, it } from 'vitest'
import { cachedHandler, cachedOutcome } from './cache'
import type { Store } from '../storage/db'

function memoryStore(): Store {
  const values = new Map<string, unknown>()
  return {
    cacheGet<T>(key: string): T | null {
      return (values.has(key) ? values.get(key) : null) as T | null
    },
    cacheSet(key: string, value: unknown): void {
      values.set(key, value)
    },
    sweepExpiredCache: () => 0,
    logEvent(): void {},
    recentLogs: () => [],
    stats: () => ({ cacheCount: values.size, logCount: 0 }),
    close(): void {}
  }
}

describe('cachedOutcome', () => {
  it('returns a fresh cache hit without calling the builder', async () => {
    const store = memoryStore()
    store.cacheSet('profile:a', { status: 'ok', value: 1 }, 1000)

    const result = await cachedOutcome(store, 'profile:a', 1000, false, async () => {
      throw new Error('should not build')
    })

    expect(result).toEqual({ outcome: { status: 'ok', value: 1 }, cached: true })
  })

  it('bypasses the cache on refresh and replaces successful outcomes', async () => {
    const store = memoryStore()
    store.cacheSet('profile:a', { status: 'ok', value: 1 }, 1000)

    const result = await cachedOutcome(store, 'profile:a', 1000, true, async () => ({ status: 'ok', value: 2 }))

    expect(result).toEqual({ outcome: { status: 'ok', value: 2 }, cached: false })
    expect(store.cacheGet('profile:a')).toEqual({ status: 'ok', value: 2 })
  })

  it('does not cache transient non-ok outcomes', async () => {
    const store = memoryStore()

    await cachedOutcome(store, 'profile:a', 1000, false, async () => ({ status: 'needs_human', reason: 'login' }))

    expect(store.cacheGet('profile:a')).toBeNull()
  })
})

describe('cachedHandler', () => {
  it('returns cached handler results when refresh is not requested', async () => {
    const store = memoryStore()
    const cached = {
      content: [{ type: 'text' as const, text: 'cached' }],
      structuredContent: { status: 'ok', value: 1 }
    }
    store.cacheSet('k:one', cached, 1000)

    const handler = cachedHandler(
      store,
      1000,
      ({ name }: { name: string; refresh?: boolean }) => `k:${name}`,
      async () => {
        throw new Error('should not build')
      }
    )

    await expect(handler({ name: 'one' })).resolves.toEqual(cached)
  })

  it('caches only ok structuredContent responses', async () => {
    const store = memoryStore()
    let calls = 0
    const handler = cachedHandler(
      store,
      1000,
      ({ name }: { name: string; refresh?: boolean }) => `k:${name}`,
      async () => {
        calls++
        return {
          content: [],
          structuredContent: calls === 1 ? { status: 'unavailable' } : { status: 'ok', value: calls }
        }
      }
    )

    await handler({ name: 'one' })
    expect(store.cacheGet('k:one')).toBeNull()

    await handler({ name: 'one' })
    expect(store.cacheGet('k:one')).toEqual({
      content: [],
      structuredContent: { status: 'ok', value: 2 }
    })
  })
})
