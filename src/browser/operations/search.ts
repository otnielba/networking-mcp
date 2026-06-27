import type { Page } from 'playwright-core'
import { classifyUrl, type PageState } from '../state'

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
