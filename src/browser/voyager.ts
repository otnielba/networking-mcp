import type { Page, Response } from 'playwright-core'

/**
 * Voyager interception. LinkedIn's authenticated app is an Ember SPA whose DOM
 * is full of regenerated `ember123` ids and churning hashed classes. The data
 * the app renders comes from its own REST API (`/voyager/api/...`, JSON), which
 * is far more stable. So we drive the UI like a human but READ from the Voyager
 * responses the page already fetches. See ARCHITECTURE.md §2.2.
 *
 * This module: a pure URL classifier (unit-tested) + a thin page attacher.
 */
export type VoyagerCategory =
  | 'profile'
  | 'search'
  | 'messaging'
  | 'feed'
  | 'company'
  | 'notifications'
  | 'voyager-other'
  | 'other'

export interface VoyagerEvent {
  category: VoyagerCategory
  url: string
  json: unknown
}

export type VoyagerListener = (event: VoyagerEvent) => void

/** Coarse-classify a Voyager response URL into a domain category. */
export function classifyVoyagerUrl(url: string): VoyagerCategory {
  if (!url.includes('/voyager/api/')) return 'other'
  if (/identity\/(dash\/)?profile/i.test(url)) return 'profile'
  if (/\/(search|graphql)\b/i.test(url) && /search/i.test(url)) return 'search'
  if (/messaging|messenger/i.test(url)) return 'messaging'
  if (/feed\/|feed\?|feedDashMainFeed|updatesV2|updates\b/i.test(url)) return 'feed'
  if (/organization|companies|company/i.test(url)) return 'company'
  if (/notifications/i.test(url)) return 'notifications'
  return 'voyager-other'
}

/**
 * Attach a response listener to a page that surfaces every successful Voyager
 * JSON response to the caller. Non-Voyager and non-OK responses are ignored;
 * non-JSON bodies are skipped silently.
 *
 * Returns a detach function.
 */
export function attachVoyager(page: Page, listener: VoyagerListener): () => void {
  const handler = (res: Response): void => {
    const url = res.url()
    if (!url.includes('/voyager/api/')) return
    if (!res.ok()) return
    void res.json().then(
      (json) => listener({ category: classifyVoyagerUrl(url), url, json }),
      () => {
        /* response wasn't JSON — ignore */
      }
    )
  }
  page.on('response', handler)
  return () => page.off('response', handler)
}
