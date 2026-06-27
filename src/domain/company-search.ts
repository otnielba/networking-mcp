/**
 * Company-search result parsing. Pure — no IO, no Playwright; unit-tested against
 * captured fixtures.
 *
 * ── Where company-search data lives (empirical — see
 *    docs/research/company-search-surface-investigation.md) ────────────────────
 * The /search/results/companies/ page is an RSC/SDUI document, exactly like
 * people search (and unlike company PROFILES, which are Voyager). A raw
 * authenticated fetch inlines the results into the `window.__como_rehydration__`
 * flight (reused via rsc.ts). NO `/voyager/api/` search-cluster call fires, on
 * first load OR pagination. So a plain HTTP GET — no rendering — is the path.
 *
 * ── How a result row is encoded ──────────────────────────────────────────────
 * The companies cluster is one flight row (an SDUI list). Each result emits, in
 * document order:
 *     <name> <name-echo> · <industry> · <location?> · <description…> · <followers>
 * The name is DOUBLED (a visible node + an aria-hidden echo) — that consecutive
 * duplicate is the reliable per-result ANCHOR (only result names double; the
 * industry/location/description lines do not). The company handle rides on a
 * `/company/<universalName>` `NavigateToUrl` wrapping the name, threaded down to
 * the name text. The authoritative identity list is the SDUI `companyId` array
 * (numeric ids, in result order) — the best dedup key and the URN source; we pair
 * it to the parsed rows by order when the counts agree. (A slug-less showcase page
 * still yields a result — its `companyId` provides the canonical URL.)
 */

import { extractRehydration, type Flight } from './rsc'
import { cleanText } from './profile'
import type { CompanyRef } from './company'

const LINKEDIN = 'https://www.linkedin.com'

/** A walked token: a content line plus the company handle in scope at that point. */
interface Token {
  text: string
  slug?: string
}

const isElement = (v: unknown): v is [unknown, string, unknown, unknown] =>
  Array.isArray(v) && v.length === 4 && v[0] === '$' && typeof v[1] === 'string'

/** Resolve a `"$L2a"` / `"$2a"` flight pointer to its row id, or null. */
function refId(s: string): string | null {
  if (s.length < 2 || s[0] !== '$') return null
  const id = s[1] === 'L' ? s.slice(2) : s.slice(1)
  return /^[0-9a-f]+$/.test(id) ? id : null
}

/** Company vanity handle (`/company/<slug>`), decoded; undefined if absent. The
 * slug excludes a trailing numeric-only id (those are canonical-by-id URLs, not
 * vanity handles) so a real `universalName` is never confused with a bare id. */
function companySlug(url: string): string | undefined {
  const m = url.match(/\/company\/([^/?#]+)/i)
  if (!m) return undefined
  try {
    return decodeURIComponent(m[1])
  } catch {
    return m[1]
  }
}

/** The `/company/<slug>` handle of the first company `NavigateToUrl` under `val`
 * (excluding any `children` subtree, which belongs to a nested entity). Bounded +
 * cheap: an interactable's action subtree is small; the big `children` tree is
 * skipped. */
function findCompanySlug(val: unknown, depth: number): string | undefined {
  if (depth > 12 || val == null) return undefined
  if (typeof val === 'string') {
    return /\/company\/[^/?#]+/.test(val) && val.includes('linkedin.com') ? companySlug(val) : undefined
  }
  if (Array.isArray(val)) {
    for (const v of val) {
      const s = findCompanySlug(v, depth + 1)
      if (s) return s
    }
    return undefined
  }
  if (typeof val === 'object') {
    for (const [k, v] of Object.entries(val)) {
      if (k === 'children') continue
      const s = findCompanySlug(v, depth + 1)
      if (s) return s
    }
  }
  return undefined
}

/**
 * Walk one flight value, emitting content tokens in document order. `slug` is the
 * company handle currently in scope — set from the nearest enclosing
 * `NavigateToUrl` (detected in a node's non-`children` props) so a name text
 * inherits its own result's handle. Pointers are resolved against the row map
 * (cycle-guarded).
 */
function walk(flight: Flight, val: unknown, underChildren: boolean, slug: string | undefined, out: Token[], seen: Set<string>, depth: number): void {
  if (depth > 120) return
  if (typeof val === 'string') {
    if (val === '' || val === '$undefined') return
    if (val[0] === '$') {
      const ref = refId(val)
      if (ref && flight.rows.has(ref) && !seen.has(ref)) {
        seen.add(ref)
        walk(flight, flight.rows.get(ref), underChildren, slug, out, seen, depth + 1)
        seen.delete(ref)
      }
      return
    }
    if (underChildren) {
      const t = cleanText(val)
      if (t) out.push({ text: t, slug })
    }
    return
  }
  if (isElement(val)) {
    walk(flight, val[3], false, slug, out, seen, depth + 1)
    return
  }
  if (Array.isArray(val)) {
    for (const v of val) walk(flight, v, underChildren, slug, out, seen, depth + 1)
    return
  }
  if (val && typeof val === 'object') {
    const here = findCompanySlug(val, 0) ?? slug
    for (const [k, v] of Object.entries(val)) {
      walk(flight, v, k === 'children', here, out, seen, depth + 1)
    }
  }
}

/** The flight row id holding the companies cluster — the one carrying the SDUI
 * `companyId`/`companies-search-result` markers. Falls back to the row with the
 * most company links. */
function companyClusterRowId(flight: Flight): string | null {
  let best: string | null = null
  let bestLinks = 0
  for (const id of flight.order) {
    const s = JSON.stringify(flight.rows.get(id))
    if (s.includes('"companies-search-result"') || s.includes('"companyId"')) return id
    const n = (s.match(/\/company\//g) ?? []).length
    if (n > bestLinks) {
      bestLinks = n
      best = id
    }
  }
  return bestLinks >= 2 ? best : null
}

/** The authoritative ordered numeric company ids (SDUI `companyId`) from a DECODED
 * flight row's JSON — the best dedup key + the URN source. Must run on the
 * stringified row value (ids may be escaped in the raw HTML, not the parsed row). */
function companyIds(rowJson: string): string[] {
  return [...rowJson.matchAll(/"companyId":\s*"?(\d+)"?/g)].map((m) => m[1])
}

/**
 * Parse a company-search results document into CompanyRefs. Anchors each result on
 * its DOUBLED name (a consecutive duplicate token — the visible node + aria-hidden
 * echo): that token carries the result's company handle, which yields the
 * canonical `/company/<handle>/` URL. Authoritative numeric `companyId`s are paired
 * by order when the counts match, populating `urn` and a by-id fallback URL for a
 * slug-less (showcase) result. Returns [] when the document carries no flight
 * payload (caller falls back to a rendered read).
 */
export function parseCompanySearchResults(html: string): CompanyRef[] {
  const flight = extractRehydration(html)
  if (!flight) return []
  const rowId = companyClusterRowId(flight)
  if (!rowId) return []

  const rowValue = flight.rows.get(rowId)
  const tokens: Token[] = []
  walk(flight, rowValue, false, undefined, tokens, new Set([rowId]), 0)

  // Result anchor: a name doubled by its aria-hidden echo (tokens[i] === tokens[i+1]).
  // Only result names double; industry/location/description lines do not.
  const refs: Array<{ name: string; slug?: string }> = []
  for (let i = 0; i < tokens.length - 1; i++) {
    if (tokens[i].text && tokens[i].text === tokens[i + 1].text) {
      refs.push({ name: tokens[i].text, slug: tokens[i].slug })
      i++ // consume the echo so the same name can't re-anchor
    }
  }

  const ids = companyIds(JSON.stringify(rowValue))
  const pairById = ids.length === refs.length

  return refs.map((r, i) => {
    const urn = pairById ? ids[i] : undefined
    const url = r.slug
      ? `${LINKEDIN}/company/${encodeURIComponent(r.slug)}/`
      : urn
        ? `${LINKEDIN}/company/${urn}/`
        : `${LINKEDIN}/company/`
    return { url, name: r.name, universalName: r.slug, urn }
  })
}

/**
 * Dedupe CompanyRefs across paged search results, keeping rank order (first
 * occurrence wins). Keyed by `urn` (authoritative when present), falling back to
 * `universalName` then `url` — the company analogue of `dedupeProfiles`.
 */
export function dedupeCompanies(refs: CompanyRef[]): CompanyRef[] {
  const seen = new Set<string>()
  const out: CompanyRef[] = []
  for (const r of refs) {
    const key = r.urn ?? r.universalName ?? r.url
    if (seen.has(key)) continue
    seen.add(key)
    out.push(r)
  }
  return out
}
