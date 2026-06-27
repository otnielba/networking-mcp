import type { Store } from '../storage/db'

/**
 * Cache TTLs per read surface (S6). Conservative on purpose (ROADMAP decision
 * point #5): research surfaces that change slowly are cached; time-sensitive
 * surfaces (feed, messaging) are intentionally NOT cached so a read is always
 * live. A `refresh: true` tool arg bypasses the cache when the user wants fresh.
 */
export const TTL = {
  profile: 24 * 60 * 60 * 1000,
  company: 24 * 60 * 60 * 1000,
  search: 60 * 60 * 1000,
  mutuals: 60 * 60 * 1000
} as const

/**
 * Wrap a read that produces a status-tagged outcome with the TTL cache: on a
 * fresh+present hit, return it without touching the browser; otherwise build,
 * and cache ONLY successful (`status: 'ok'`) outcomes so transient
 * needs_human/unavailable results are never sticky. Returns whether it was a hit
 * so the caller can log it. A no-op (always builds) when no store is configured.
 */
export async function cachedOutcome<T extends { status: string }>(
  store: Store | undefined,
  key: string,
  ttlMs: number,
  refresh: boolean | undefined,
  build: () => Promise<T>
): Promise<{ outcome: T; cached: boolean }> {
  if (store && !refresh) {
    const hit = store.cacheGet<T>(key)
    if (hit) return { outcome: hit, cached: true }
  }
  const outcome = await build()
  if (store && outcome.status === 'ok') store.cacheSet(key, outcome, ttlMs)
  return { outcome, cached: false }
}

/**
 * Wrap a whole MCP tool handler with the TTL cache (low-churn: the handler body
 * is unchanged). On a fresh+present hit it returns the exact prior result without
 * running the handler; otherwise it runs and caches ONLY `status: 'ok'` results.
 * `args.refresh` bypasses the cache. No-op passthrough when no store is set.
 */
export function cachedHandler<A extends { refresh?: boolean }, R extends { structuredContent?: { status?: string } }>(
  store: Store | undefined,
  ttlMs: number,
  keyFor: (args: A) => string,
  handler: (args: A) => Promise<R>
): (args: A) => Promise<R> {
  return async (args: A): Promise<R> => {
    const key = keyFor(args)
    if (store && !args.refresh) {
      const hit = store.cacheGet<R>(key)
      if (hit) return hit
    }
    const result = await handler(args)
    if (store && result.structuredContent?.status === 'ok') store.cacheSet(key, result, ttlMs)
    return result
  }
}
