import type { Page, Response } from 'playwright-core'
import { classifyUrl, type PageState } from '../state'

const LINKEDIN = 'https://www.linkedin.com'

/** The feed's scroll-pagination action — returns a raw RSC flight of more posts. */
const FEED_PAGINATION_RE = /\/rsc-action\/actions\/pagination\b.*feed\.mainFeed/

export interface FeedCollectResult {
  state: PageState
  /** The rendered feed document HTML (carries the initial RSC flight). */
  initialHtml: string | null
  /** Pagination flight bodies captured during scroll, in arrival order. */
  paginationBodies: string[]
}

export interface CollectFeedOptions {
  /**
   * Keep scrolling until at least this many pagination flights have been
   * captured (each carries ~6 posts). Defaults to 2 (~12+ posts with the
   * initial document). The caller stops earlier once it has enough posts.
   */
  targetBatches?: number
  /** Hard cap on scroll steps regardless of yield. */
  maxScrolls?: number
}

/** Sleep with a small uniform jitter around `ms` (human pacing, never fixed). */
function humanPause(page: Page, ms: number): Promise<void> {
  const jitter = ms * 0.4
  const delay = ms - jitter + Math.random() * (jitter * 2)
  return page.waitForTimeout(delay)
}

/**
 * Render the home feed and scroll it like a human to collect more than the
 * handful of posts the initial document inlines. The feed is RSC/SDUI (see
 * feed-surface-investigation.md): scrolling fires an
 * `…/rsc-action/actions/pagination?sduiid=…feed.mainFeed` action whose
 * `application/octet-stream` body is a raw RSC flight of the next posts. We
 * capture the rendered document plus each pagination flight, then the domain
 * layer parses + dedupes them.
 *
 * Pacing is deliberately human: small, slightly-randomized wheel deltas with
 * randomized pauses (no fixed cadence — predictable timing is itself a detection
 * signal, ARCHITECTURE.md §4). Stops once `targetBatches` flights arrive or
 * `maxScrolls` is hit. Classifies the landed page first; a checkpoint/login
 * redirect returns that state with no data rather than a silent empty.
 */
export async function collectFeed(page: Page, opts: CollectFeedOptions = {}): Promise<FeedCollectResult> {
  const targetBatches = opts.targetBatches ?? 2
  const maxScrolls = opts.maxScrolls ?? 18

  const paginationBodies: string[] = []
  const pending: Promise<void>[] = []
  let initialHtml: string | null = null
  // Capture the feed document response (carries the initial RSC flight intact —
  // hydration can strip the rehydrate-data script from the live DOM, so we read
  // the navigation body, not page.content()) plus each pagination flight.
  const onResponse = (res: Response): void => {
    const url = res.url()
    if (!res.ok()) return
    if (FEED_PAGINATION_RE.test(url)) {
      pending.push(
        res
          .text()
          .then((body) => {
            if (body) paginationBodies.push(body)
          })
          .catch(() => {})
      )
      return
    }
    if (!initialHtml && url.startsWith(`${LINKEDIN}/feed/`) && res.request().resourceType() === 'document') {
      pending.push(
        res
          .text()
          .then((body) => {
            if (body) initialHtml = body
          })
          .catch(() => {})
      )
    }
  }
  page.on('response', onResponse)

  try {
    await page.goto(`${LINKEDIN}/feed/`, { waitUntil: 'domcontentloaded' })
    const state = classifyUrl(page.url())
    if (state !== 'AUTHENTICATED') {
      page.off('response', onResponse)
      return { state, initialHtml: null, paginationBodies: [] }
    }

    // Let the first posts hydrate before scrolling.
    await humanPause(page, 1600)

    // Move the cursor over the feed column so wheel events scroll the feed (not
    // the nav rail under the default top-left cursor).
    const vp = page.viewportSize()
    const cx = vp ? vp.width / 2 : 600
    const cy = vp ? vp.height / 2 : 400
    await page.mouse.move(cx, cy).catch(() => {})
    const screen = vp ? vp.height : 750

    // Casual scroll: most steps are a quick full-screen flick + a brief glance;
    // only every ~4th step is a longer "reading" pause (so ~2–3 reads across a
    // 10–12-post run). Bigger flicks cover ground faster, triggering the next
    // pagination sooner, which keeps the whole pass to ~half the careful version.
    for (let i = 0; i < maxScrolls && paginationBodies.length < targetBatches; i++) {
      await page.mouse.wheel(0, Math.round(screen * (0.9 + Math.random() * 0.4))).catch(() => {})
      const reading = i % 4 === 3
      await humanPause(page, reading ? 1900 : 550)
    }

    // Drain any in-flight document/pagination reads.
    await humanPause(page, 900)
    await Promise.all(pending)

    page.off('response', onResponse)
    return { state, initialHtml, paginationBodies }
  } catch {
    page.off('response', onResponse)
    return { state: 'UNKNOWN', initialHtml, paginationBodies }
  }
}
