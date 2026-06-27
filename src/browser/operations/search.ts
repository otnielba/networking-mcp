import type { Page } from 'playwright-core'
import { classifyUrl, type PageState } from '../state'
import { parseSearchResults } from '../../domain/search'
import { humanPause, PAGE_GAP_MS } from './pacing'

const LINKEDIN = 'https://www.linkedin.com'

const RSC_FETCH_HEADERS = {
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'accept-language': 'en-US,en;q=0.9'
}

/** Connection-degree → LinkedIn's `network` facet token (1st=F, 2nd=S, 3rd+=O). */
const DEGREE_TOKEN: Record<number, string> = { 1: 'F', 2: 'S', 3: 'O' }

export interface PeopleSearchOptions {
  /** Connection degrees to include: 1 (1st), 2 (2nd), 3 (3rd+). Omitted = all. */
  network?: number[]
  /** Exact-ish first-name keyword (the faceted `firstName="…"` field). */
  firstName?: string
  /** Exact-ish last-name keyword. */
  lastName?: string
  /** Current-title keyword (the faceted `title="…"` field). */
  title?: string
  /** Geo ids for the location (HQ) facet, already resolved (`geoUrn`). */
  geoUrn?: string[]
  /** Current-company ids, already resolved (`currentCompany`). */
  currentCompany?: string[]
  /** Past-company ids, already resolved (`pastCompany`). */
  pastCompany?: string[]
  /**
   * Member profile URN ids (`ACoA…`) for the `connectionOf` facet — restricts
   * results to people connected to those members. Combined with `network: [1]`
   * this yields the target's MUTUAL connections (your 1st-degree who are also
   * theirs) — LinkedIn's MEMBER_PROFILE_CANNED_SEARCH on a profile.
   */
  connectionOf?: string[]
  /**
   * 1-based results page. Omitted or 1 = the first page (no `page` param, so
   * page-1 URLs stay byte-identical to the single-fetch path). 2+ appends
   * `&page=N`, the param LinkedIn honors for a fresh navigation to a later
   * results page.
   */
  page?: number
}

/**
 * Build a people-search URL. The People tab is /search/results/people/; filters
 * are query params (verified honored by a raw fetch — see
 * search-surface-investigation.md). `network` becomes a JSON array of facet tokens
 * (`["S","O"]`); the keyword facets (`firstName`/`lastName`/`title`) are
 * double-quoted strings as LinkedIn encodes them; the id facets (`geoUrn`,
 * `currentCompany`, `pastCompany`) are JSON arrays of ids — resolved upstream
 * (names → ids) by the tool. `geoUrn` reuses the company geo-id space. Pure —
 * unit-tested.
 */
export function buildPeopleSearchUrl(keywords: string, opts: PeopleSearchOptions = {}): string {
  const params = new URLSearchParams({ keywords: keywords.trim(), origin: 'FACETED_SEARCH' })
  const tokens = (opts.network ?? [])
    .map((d) => DEGREE_TOKEN[d])
    .filter((t): t is string => Boolean(t))
  if (tokens.length) params.set('network', JSON.stringify([...new Set(tokens)]))
  // Keyword facets — LinkedIn wraps the value in literal double quotes.
  if (opts.firstName?.trim()) params.set('firstName', `"${opts.firstName.trim()}"`)
  if (opts.lastName?.trim()) params.set('lastName', `"${opts.lastName.trim()}"`)
  if (opts.title?.trim()) params.set('title', `"${opts.title.trim()}"`)
  // Id facets — JSON arrays of already-resolved ids.
  if (opts.geoUrn?.length) params.set('geoUrn', JSON.stringify([...new Set(opts.geoUrn)]))
  if (opts.currentCompany?.length) params.set('currentCompany', JSON.stringify([...new Set(opts.currentCompany)]))
  if (opts.pastCompany?.length) params.set('pastCompany', JSON.stringify([...new Set(opts.pastCompany)]))
  if (opts.connectionOf?.length) params.set('connectionOf', JSON.stringify([...new Set(opts.connectionOf)]))
  if (opts.page && opts.page > 1) params.set('page', String(opts.page))
  return `${LINKEDIN}/search/results/people/?${params.toString()}`
}

export interface PeopleSearchResult {
  state: PageState
  /** Raw search-results HTML (carries the RSC flight), or null on a non-200. */
  html: string | null
}

/**
 * Fetch a people-search results page. Search is RSC-first (like profiles): the
 * raw authenticated document inlines the results into the `__como_rehydration__`
 * flight, so a plain HTTP GET — no rendering — is the primary path (see
 * docs/research/search-surface-investigation.md). The final URL is classified so
 * an authwall/login redirect surfaces as a non-AUTHENTICATED state rather than
 * being parsed as empty results.
 */
export async function fetchPeopleSearch(
  page: Page,
  keywords: string,
  opts: PeopleSearchOptions = {}
): Promise<PeopleSearchResult> {
  const url = buildPeopleSearchUrl(keywords, opts)
  try {
    const res = await page.context().request.get(url, { headers: RSC_FETCH_HEADERS })
    const state = classifyUrl(res.url())
    return { state, html: res.ok() ? await res.text() : null }
  } catch {
    return { state: 'UNKNOWN', html: null }
  }
}

export interface PagedSearchResult {
  /**
   * The page state. AUTHENTICATED when at least the first page fetched cleanly;
   * a non-AUTHENTICATED state (login/checkpoint) is surfaced from the first page
   * that hit it so the caller can return `needs_human` rather than a partial
   * silent result.
   */
  state: PageState
  /** Raw results-page HTML for each page fetched, in order. */
  htmls: string[]
}

/**
 * Fetch up to `maxPages` consecutive people-search pages within ONE browser
 * context (cookies reused, requests sequential). Pacing is deliberately human:
 * each page after the first waits a jittered `PAGE_GAP_MS` so the run reads like
 * someone paging through results, not a burst of back-to-back fetches.
 *
 * Stops early — fetching pages you don't need is both wasteful and a bot signal
 * — when any of: the page is non-AUTHENTICATED (returns that state, no further
 * pages); the page yields no NEW parseable results (end of the list, or a
 * duplicate-only page LinkedIn serves past the last real page); or `maxPages` is
 * reached. Parsing here is only used to decide whether to keep going — the
 * caller re-parses and dedupes the returned htmls authoritatively.
 */
export async function fetchPeopleSearchPaged(
  page: Page,
  keywords: string,
  opts: PeopleSearchOptions,
  maxPages: number
): Promise<PagedSearchResult> {
  const htmls: string[] = []
  const seen = new Set<string>()
  let state: PageState = 'UNKNOWN'

  for (let n = 1; n <= maxPages; n++) {
    if (n > 1) await humanPause(page, PAGE_GAP_MS)
    const res = await fetchPeopleSearch(page, keywords, { ...opts, page: n })
    if (n === 1) state = res.state
    // A non-AUTHENTICATED page mid-run: stop and surface it (page 1 sets state).
    if (res.state !== 'AUTHENTICATED' || !res.html) break

    const refs = parseSearchResults(res.html)
    const fresh = refs.filter((r) => !seen.has(r.urn ?? r.slug ?? r.url))
    // A later page that adds nothing (end of list / duplicate-only) is dropped
    // and ends the run. Page 1 is always kept — even a zero-result page 1 is a
    // valid "no matches" answer, not a failure.
    if (n > 1 && !fresh.length) break
    for (const r of refs) seen.add(r.urn ?? r.slug ?? r.url)
    htmls.push(res.html)
    if (!fresh.length) break
  }

  return { state, htmls }
}
