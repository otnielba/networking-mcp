/**
 * People-search result parsing. Pure — no IO, no Playwright; unit-tested against
 * captured fixtures.
 *
 * ── Where search data lives (empirical — see
 *    docs/research/search-surface-investigation.md) ─────────────────────────────
 * The /search/results/people/ page is an RSC/SDUI document, exactly like modern
 * profiles — NOT a Voyager XHR surface. A raw authenticated fetch inlines the
 * results into the `window.__como_rehydration__` flight (reused via rsc.ts). No
 * `/voyager/api/` search call fires, on first load OR pagination.
 *
 * ── How a result row is encoded ──────────────────────────────────────────────
 * The people cluster is one flight row (an SDUI `LazyColumn`). Each result emits,
 * in document order:
 *     <name> · <degree badge "• 2nd"> · <headline> · <location?> · <mutuals?>
 * The degree badge is a SHORT bullet line — the same shape `isDegreeOrSeparator`
 * already detects on profiles — and it is the reliable per-result ANCHOR: only
 * result people carry it; interleaved mutual-connection names do not. The profile
 * slug rides on a `NavigateToUrl` action wrapping the name, so we thread the
 * nearest such url down to the name text. The authoritative identity list is the
 * SDUI `memberProfileIds` array (profile URNs, in result order) — the best dedup
 * key; we pair it to the parsed rows by order when the counts agree.
 */

import { extractRehydration, type Flight } from './rsc'
import { cleanText, deriveSlug, isDegreeOrSeparator, type ProfileRef } from './profile'

const LINKEDIN = 'https://www.linkedin.com'

/** A walked token: a content line plus the profile slug in scope at that point. */
interface Token {
  text: string
  slug?: string
}

/**
 * Build an avatar URL from LinkedIn's vector-image payload — `{ rootUrl,
 * imageRenditions: [{ width, suffixUrl }] }`, where the full URL is
 * `rootUrl + suffixUrl`. Picks the largest rendition up to 400px (enough for a
 * card thumbnail, small enough to be cheap). Null when the object isn't an image
 * payload. The avatar rows are separate flight rows wired into the cluster by
 * `$L` pointers, so the walk resolves them under each result's slug scope.
 */
function imageUrlFromPayload(obj: Record<string, unknown>): string | null {
  const root = obj.rootUrl
  const rends = obj.imageRenditions
  if (typeof root !== 'string' || !root.includes('licdn') || !Array.isArray(rends)) return null
  const valid = rends
    .filter((r): r is { width?: unknown; suffixUrl: string } => Boolean(r) && typeof (r as { suffixUrl?: unknown }).suffixUrl === 'string')
    .map((r) => ({ width: Number(r.width) || 0, suffix: r.suffixUrl }))
  if (!valid.length) return null
  const capped = valid.filter((r) => r.width <= 400)
  const pick = (capped.length ? capped : valid).sort((a, b) => b.width - a.width)[0]
  return root + pick.suffix
}

const isElement = (v: unknown): v is [unknown, string, unknown, unknown] =>
  Array.isArray(v) && v.length === 4 && v[0] === '$' && typeof v[1] === 'string'

/** Resolve a `"$L2a"` / `"$2a"` flight pointer to its row id, or null. */
function refId(s: string): string | null {
  if (s.length < 2 || s[0] !== '$') return null
  const id = s[1] === 'L' ? s.slice(2) : s.slice(1)
  return /^[0-9a-f]+$/.test(id) ? id : null
}

/** The `/in/<slug>` of the first profile `NavigateToUrl` under `val` (excluding
 * any `children` subtree, which belongs to a nested entity). Bounded + cheap:
 * an interactable's action subtree is small; the big `children` tree is skipped. */
function findProfileSlug(val: unknown, depth: number): string | undefined {
  if (depth > 12 || val == null) return undefined
  if (typeof val === 'string') {
    return /\/in\/[^/?#]+/.test(val) && val.includes('linkedin.com') ? deriveSlug(val) : undefined
  }
  if (Array.isArray(val)) {
    for (const v of val) {
      const s = findProfileSlug(v, depth + 1)
      if (s) return s
    }
    return undefined
  }
  if (typeof val === 'object') {
    for (const [k, v] of Object.entries(val)) {
      if (k === 'children') continue
      const s = findProfileSlug(v, depth + 1)
      if (s) return s
    }
  }
  return undefined
}

/**
 * Walk one flight value, emitting content tokens in document order. `slug` is the
 * profile slug currently in scope — set from the nearest enclosing `NavigateToUrl`
 * (detected in a node's non-`children` props) so a name text inherits its own
 * result's slug. Pointers are resolved against the row map (cycle-guarded).
 */
function walk(flight: Flight, val: unknown, underChildren: boolean, slug: string | undefined, out: Token[], images: Map<string, string>, seen: Set<string>, depth: number): void {
  if (depth > 120) return
  if (typeof val === 'string') {
    if (val === '' || val === '$undefined') return
    if (val[0] === '$') {
      const ref = refId(val)
      if (ref && flight.rows.has(ref) && !seen.has(ref)) {
        seen.add(ref)
        walk(flight, flight.rows.get(ref), underChildren, slug, out, images, seen, depth + 1)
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
    walk(flight, val[3], false, slug, out, images, seen, depth + 1)
    return
  }
  if (Array.isArray(val)) {
    for (const v of val) walk(flight, v, underChildren, slug, out, images, seen, depth + 1)
    return
  }
  if (val && typeof val === 'object') {
    const here = findProfileSlug(val, 0) ?? slug
    // Bind an avatar to the slug in scope (first/largest wins) — the result's
    // photo is reached under the result's slug; a mutual's under the mutual's.
    if (here && !images.has(here)) {
      const img = imageUrlFromPayload(val as Record<string, unknown>)
      if (img) images.set(here, img)
    }
    for (const [k, v] of Object.entries(val)) {
      walk(flight, v, k === 'children', here, out, images, seen, depth + 1)
    }
  }
}

/** The flight row id holding the people cluster — the one carrying the SDUI
 * `memberProfileIds` list. Falls back to the row with the most profile links. */
function peopleClusterRowId(flight: Flight): string | null {
  let best: string | null = null
  let bestSlugs = 0
  for (const id of flight.order) {
    const s = JSON.stringify(flight.rows.get(id))
    if (s.includes('"memberProfileIds"')) return id
    const n = (s.match(/\/in\//g) ?? []).length
    if (n > bestSlugs) {
      bestSlugs = n
      best = id
    }
  }
  return bestSlugs >= 2 ? best : null
}

/** The authoritative ordered profile URNs (SDUI `memberProfileIds`) from a
 * DECODED flight row's JSON — the ids are escaped in the raw HTML, so this must
 * run on the stringified row value, not the page source. */
function memberProfileIds(rowJson: string): string[] {
  const block = rowJson.match(/"memberProfileIds":\[([^\]]*)\]/)?.[1]
  if (!block) return []
  return [...new Set(block.match(/ACoA[A-Za-z0-9_-]+/g) ?? [])]
}

/**
 * A short bullet line that is a degree badge ("• 2nd"), the per-result anchor.
 * `isDegreeOrSeparator` matches the bullet shape language-agnostically; we also
 * require it not be a lone separator by keeping the badge's text.
 */
function isDegreeBadge(line: string): boolean {
  return isDegreeOrSeparator(line)
}

/** Connection degree from a badge ("• 2nd" → 2, "• 3rd+" → 3). Undefined if unparsable. */
function degreeFromBadge(line: string): number | undefined {
  const m = line.match(/(\d)/)
  return m ? Number(m[1]) : undefined
}

/** A line reads like a location: short, no sentence punctuation, not a mutual summary. */
function looksLikeLocation(line: string): boolean {
  return line.length <= 70 && !/[.!?](\s|$)/.test(line) && !/mutual connection/i.test(line)
}

/**
 * Parse a people-search results document into ProfileRefs. Anchors each result on
 * its degree badge: the line before is the name (carrying its slug), the line
 * after is the headline, and an optional following location line. URNs from
 * `memberProfileIds` are paired by order when the counts match. Returns [] when
 * the document carries no flight payload (caller falls back to a rendered read).
 */
export function parseSearchResults(html: string): ProfileRef[] {
  const flight = extractRehydration(html)
  if (!flight) return []
  const rowId = peopleClusterRowId(flight)
  if (!rowId) return []

  const rowValue = flight.rows.get(rowId)
  const tokens: Token[] = []
  const images = new Map<string, string>()
  walk(flight, rowValue, false, undefined, tokens, images, new Set([rowId]), 0)

  // A field (headline/location) belongs to this result only if it carries no slug
  // or the SAME slug as the result; a different slug means we've crossed into the
  // result's mutual-connection names (which carry their own profile slugs).
  const ownsField = (tok: Token | undefined, slug: string): boolean =>
    tok != null && !isDegreeBadge(tok.text) && (tok.slug == null || tok.slug === slug)

  const results: ProfileRef[] = []
  for (let i = 0; i < tokens.length; i++) {
    if (!isDegreeBadge(tokens[i].text)) continue
    const nameTok = tokens[i - 1]
    if (!nameTok || isDegreeBadge(nameTok.text)) continue
    const name = nameTok.text
    const slug = nameTok.slug
    // A name token must carry its own profile slug — that both identifies the
    // result and rejects stray short-bullet lines that aren't real result badges.
    if (!slug) continue

    const headline = ownsField(tokens[i + 1], slug) ? tokens[i + 1].text : undefined
    const locTok = tokens[i + 2]
    const location = ownsField(locTok, slug) && looksLikeLocation(locTok.text) ? locTok.text : undefined

    results.push({
      url: `${LINKEDIN}/in/${encodeURIComponent(slug)}/`,
      name,
      slug,
      headline,
      location,
      imageUrl: images.get(slug),
      connectionDegree: degreeFromBadge(tokens[i].text)
    })
  }

  // Pair authoritative URNs by order when counts agree (best dedup key).
  const urns = memberProfileIds(JSON.stringify(rowValue))
  if (urns.length === results.length) {
    results.forEach((r, i) => (r.urn = urns[i]))
  }
  return results
}

/**
 * Dedupe ProfileRefs across paged search results, keeping LinkedIn's rank order
 * (first occurrence wins). Keyed by `urn` (authoritative when present), falling
 * back to `slug` then `url` — the same key the paginator uses to decide it has
 * reached the end of the list.
 */
export function dedupeProfiles(refs: ProfileRef[]): ProfileRef[] {
  const seen = new Set<string>()
  const out: ProfileRef[] = []
  for (const r of refs) {
    const key = r.urn ?? r.slug ?? r.url
    if (seen.has(key)) continue
    seen.add(key)
    out.push(r)
  }
  return out
}
