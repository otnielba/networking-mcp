import type { Page } from 'playwright-core'
import { classifyUrl, type PageState } from '../state'
import { parseCompanySearchResults } from '../../domain/company-search'
import { humanPause, PAGE_GAP_MS } from './pacing'

const LINKEDIN = 'https://www.linkedin.com'

const RSC_FETCH_HEADERS = {
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'accept-language': 'en-US,en;q=0.9'
}

export interface CompanySearchFilters {
  /** Company-size letter codes (A–I), already resolved. Multiple = OR. */
  size?: string[]
  /** Numeric industry ids, already resolved. Multiple = OR. */
  industry?: number[]
  /** Numeric geo ids, already resolved. Multiple = OR. */
  geo?: string[]
  /**
   * 1-based results page. Omitted or 1 = the first page (no `page` param, so
   * page-1 URLs stay byte-identical to the single-fetch path). 2+ appends
   * `&page=N`.
   */
  page?: number
}

/**
 * Build a company-search URL. The Companies tab is /search/results/companies/;
 * the keyword + each facet are query params. Facets encode as JSON arrays of
 * string tokens (verified honored by a raw fetch — see
 * company-search-surface-investigation.md §filters): `companySize=["B","C"]`,
 * `industryCompanyVertical=["4"]`, `companyHqGeo=["101620260"]`. Filter VALUES are
 * resolved upstream (names → ids) by src/domain/company-filters.ts; this builder
 * only serializes already-resolved tokens. Pure — unit-tested.
 */
export function buildCompanySearchUrl(keywords: string, filters: CompanySearchFilters = {}): string {
  const params = new URLSearchParams({ keywords: keywords.trim(), origin: 'FACETED_SEARCH' })
  if (filters.size?.length) params.set('companySize', JSON.stringify([...new Set(filters.size)]))
  if (filters.industry?.length) params.set('industryCompanyVertical', JSON.stringify([...new Set(filters.industry.map(String))]))
  if (filters.geo?.length) params.set('companyHqGeo', JSON.stringify([...new Set(filters.geo)]))
  if (filters.page && filters.page > 1) params.set('page', String(filters.page))
  return `${LINKEDIN}/search/results/companies/?${params.toString()}`
}

export interface CompanySearchResult {
  state: PageState
  /** Raw search-results HTML (carries the RSC flight), or null on a non-200. */
  html: string | null
}

/**
 * Fetch a company-search results page. Company search is RSC-first (like people
 * search, and UNLIKE company profiles which are Voyager — see
 * docs/research/company-search-surface-investigation.md): the raw authenticated
 * document inlines the results into the `__como_rehydration__` flight, so a plain
 * HTTP GET — no rendering — is the primary path. The final URL is classified so an
 * authwall/login redirect surfaces as a non-AUTHENTICATED state rather than being
 * parsed as empty results.
 */
export async function fetchCompanySearch(page: Page, keywords: string, filters: CompanySearchFilters = {}): Promise<CompanySearchResult> {
  const url = buildCompanySearchUrl(keywords, filters)
  try {
    const res = await page.context().request.get(url, { headers: RSC_FETCH_HEADERS })
    const state = classifyUrl(res.url())
    return { state, html: res.ok() ? await res.text() : null }
  } catch {
    return { state: 'UNKNOWN', html: null }
  }
}

export interface PagedCompanySearchResult {
  /** AUTHENTICATED when page 1 fetched cleanly; otherwise the first blocking state. */
  state: PageState
  /** Raw results-page HTML for each page fetched, in order. */
  htmls: string[]
}

/**
 * Fetch up to `maxPages` consecutive company-search pages within ONE browser
 * context, paced like a human (jittered `PAGE_GAP_MS` between pages). The
 * company analogue of `fetchPeopleSearchPaged`: same early-stop rules
 * (non-AUTHENTICATED page, no new results, or `maxPages`). Parsing here only
 * gates the loop; the caller re-parses and dedupes the returned htmls.
 */
export async function fetchCompanySearchPaged(
  page: Page,
  keywords: string,
  filters: CompanySearchFilters,
  maxPages: number
): Promise<PagedCompanySearchResult> {
  const htmls: string[] = []
  const seen = new Set<string>()
  let state: PageState = 'UNKNOWN'

  for (let n = 1; n <= maxPages; n++) {
    if (n > 1) await humanPause(page, PAGE_GAP_MS)
    const res = await fetchCompanySearch(page, keywords, { ...filters, page: n })
    if (n === 1) state = res.state
    if (res.state !== 'AUTHENTICATED' || !res.html) break

    const refs = parseCompanySearchResults(res.html)
    const fresh = refs.filter((r) => !seen.has(r.urn ?? r.universalName ?? r.url))
    // Page 1 is always kept (even zero results = valid "no matches"); a later
    // page that adds nothing ends the run.
    if (n > 1 && !fresh.length) break
    for (const r of refs) seen.add(r.urn ?? r.universalName ?? r.url)
    htmls.push(res.html)
    if (!fresh.length) break
  }

  return { state, htmls }
}

/**
 * Resolve a company TERM to its numeric LinkedIn company id — the id the people
 * search company facets (`currentCompany`/`pastCompany`) expect. A numeric term
 * passes through unchanged; otherwise we run a company search and take the top
 * hit's id (verified compatible: a company-search `urn` IS the people-facet id —
 * "wix" → 97250). Returns null when nothing matches. Reuses the caller's page, so
 * several terms resolve in one fresh context alongside the people fetch.
 */
export async function resolveCompanyId(page: Page, term: string): Promise<string | null> {
  const t = term.trim()
  if (/^\d+$/.test(t)) return t
  try {
    const res = await page.context().request.get(buildCompanySearchUrl(t), { headers: RSC_FETCH_HEADERS })
    if (!res.ok()) return null
    const refs = parseCompanySearchResults(await res.text())
    // Prefer an exact (case-insensitive) name match, else the top-ranked hit.
    const exact = refs.find((r) => r.name.trim().toLowerCase() === t.toLowerCase())
    return (exact ?? refs[0])?.urn ?? null
  } catch {
    return null
  }
}
