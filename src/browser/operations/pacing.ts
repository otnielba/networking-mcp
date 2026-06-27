import type { Page } from 'playwright-core'

/**
 * Sleep with ±40% uniform jitter around `ms` — human pacing, never a fixed
 * cadence (predictable timing is itself a detection signal, ARCHITECTURE.md
 * §Security Model). Shared by every operation that paces itself: the feed and
 * messaging scrolls, and the search paginators.
 */
export function humanPause(page: Page, ms: number): Promise<void> {
  const jitter = ms * 0.4
  return page.waitForTimeout(ms - jitter + Math.random() * (jitter * 2))
}

/**
 * Base gap between consecutive search-results page fetches. Jittered by
 * `humanPause` to ~1.4–3.4 s, this paces the otherwise instant raw RSC fetches
 * so a multi-page search reads like a human paging through results rather than a
 * burst of back-to-back document requests.
 */
export const PAGE_GAP_MS = 2400
