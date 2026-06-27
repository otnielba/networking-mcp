/**
 * RSC (React Server Components) "flight" payload extraction for LinkedIn profile
 * pages. Modern profile pages are an RSC/SDUI app: the server streams the profile
 * data into the raw HTML as `window.__como_rehydration__` — an array of flight
 * "rows". This module turns that payload into ordered text content WITHOUT a
 * browser, so the primary profile read path is a plain authenticated fetch (see
 * docs/research/multi-profile-per-session-investigation.md).
 *
 * Pure — no IO, no Playwright. Fully unit-testable against captured fixtures.
 *
 * ── Flight format (the bit we depend on) ──────────────────────────────────────
 * The payload is `window.__como_rehydration__ = [ "<row>", "<row>", … ]` where
 * each string is one or more newline-separated rows of the form `<id>:<payload>`:
 *   - `1:I["hash",[],"Name"]`     a client-module reference (skipped — no content)
 *   - `0:["$","$L1",null,{…}]`    a JSON data row: a React element tree
 * Element tuples are `["$", type, key, props]`; content text lives in `children`.
 * Lazy pointers are strings: `"$L2a"` / `"$2a"` reference row `2a`; `"$undefined"`
 * is a hole. Card bodies (about/experience/education) are streamed as separate
 * "orphan" rows wired by `componentKey` at runtime, so we walk EVERY row, not just
 * the one reachable tree from the root — that's how we recover the full content.
 */

/** A parsed flight payload: id → decoded JSON value, in document order. */
export interface Flight {
  rows: Map<string, unknown>
  /** Row ids in the order they appeared in the payload. */
  order: string[]
}

const REHYDRATE_RE = /<script[^>]*\bid="rehydrate-data"[^>]*>([\s\S]*?)<\/script>/

/**
 * Pull the `window.__como_rehydration__` flight payload out of raw profile HTML
 * and decode it into a row map. Returns null when the marker is absent (e.g. a
 * login wall, an A/B layout, or a non-RSC surface) — the caller then falls back.
 */
export function extractRehydration(html: string): Flight | null {
  const script = html.match(REHYDRATE_RE)?.[1]
  if (!script) return null
  const eq = script.indexOf('=')
  if (eq < 0) return null
  let arr: unknown
  try {
    arr = JSON.parse(script.slice(eq + 1).trim())
  } catch {
    return null
  }
  if (!Array.isArray(arr)) return null

  // The flight stream is the CONCATENATION of all array chunks; rows are
  // newline-delimited within that stream. A single row's JSON can straddle a
  // chunk boundary, so we must join first and split second — splitting each
  // chunk on its own corrupts straddling rows (and silently drops big cards
  // like about/education that happen to span a boundary).
  const stream = arr.filter((c): c is string => typeof c === 'string').join('')
  return parseRawFlight(stream)
}

/**
 * Decode a raw RSC flight stream (newline-delimited `id:rest` rows) into a row
 * map. This is the wrapper-free payload that the feed's pagination action returns
 * (`/flagship-web/rsc-action/actions/pagination?sduiid=…feed.mainFeed`, an
 * `application/octet-stream` body that is the flight directly, not inside a
 * `__como_rehydration__` script). `extractRehydration` reuses this after pulling
 * the stream out of the HTML wrapper. Returns null when no data rows decode.
 */
export function parseRawFlight(stream: string): Flight | null {
  const rows = new Map<string, unknown>()
  const order: string[] = []
  for (const line of stream.split('\n')) {
    if (!line) continue
    const colon = line.indexOf(':')
    if (colon < 0) continue
    const id = line.slice(0, colon)
    const rest = line.slice(colon + 1)
    // `I[...]` = client-module reference; `H...`/`E...` = hints/errors. Only
    // JSON data rows carry content; skip anything that doesn't parse.
    if (rest[0] === 'I') continue
    try {
      rows.set(id, JSON.parse(rest))
      order.push(id)
    } catch {
      /* non-JSON row (module/hint) — no content */
    }
  }
  if (rows.size === 0) return null
  return { rows, order }
}

const isElement = (v: unknown): v is [unknown, string, unknown, unknown] =>
  Array.isArray(v) && v.length === 4 && v[0] === '$' && typeof v[1] === 'string'

/** Resolve a `"$L2a"` / `"$2a"` flight pointer to its row id, or null. */
function refId(s: string): string | null {
  if (s.length < 2 || s[0] !== '$') return null
  const id = s[1] === 'L' ? s.slice(2) : s.slice(1)
  return /^[0-9a-f]+$/.test(id) ? id : null
}

/**
 * Walk one decoded value, collecting content strings in document order. Content
 * is defined as any string reached under a `children` key (React text nodes);
 * styling/className/identifier props are descended for structure but never
 * collected. Pointers are resolved against the row map (with cycle guarding).
 */
function walk(flight: Flight, val: unknown, underChildren: boolean, out: string[], seen: Set<string>, depth: number): void {
  if (depth > 80) return
  if (typeof val === 'string') {
    if (val === '' || val === '$undefined') return
    if (val[0] === '$') {
      // A flight pointer ("$L2a"/"$2a") or an internal path token
      // ("$3d:props:children:…"). Resolve real row refs; never emit either as
      // content — they are wiring, not text.
      const ref = refId(val)
      if (ref && flight.rows.has(ref) && !seen.has(ref)) {
        seen.add(ref)
        walk(flight, flight.rows.get(ref), underChildren, out, seen, depth + 1)
        seen.delete(ref)
      }
      return
    }
    if (underChildren) out.push(val)
    return
  }
  if (isElement(val)) {
    // ["$", type, key, props] — content is inside props.children.
    walk(flight, val[3], false, out, seen, depth + 1)
    return
  }
  if (Array.isArray(val)) {
    for (const v of val) walk(flight, v, underChildren, out, seen, depth + 1)
    return
  }
  if (val && typeof val === 'object') {
    for (const [k, v] of Object.entries(val)) {
      walk(flight, v, k === 'children', out, seen, depth + 1)
    }
  }
}

/** Collapse consecutive duplicate lines (LinkedIn doubles aria-hidden text). */
function dedupeConsecutive(lines: string[]): string[] {
  const out: string[] = []
  for (const l of lines) if (out[out.length - 1] !== l) out.push(l)
  return out
}

/**
 * The text content of one flight row's subtree, in order. Each profile card
 * (top card, about, experience list, …) is a distinct row, so this yields that
 * card's lines — the raw-fetch equivalent of reading the rendered card's
 * innerText, ready for the existing line-based domain parsers.
 */
export function rowText(flight: Flight, id: string): string[] {
  if (!flight.rows.has(id)) return []
  const out: string[] = []
  walk(flight, flight.rows.get(id), false, out, new Set([id]), 0)
  return dedupeConsecutive(out.map((s) => s.trim()).filter(Boolean))
}

/**
 * All content text across every row, in document order — the whole-page
 * equivalent of `body.innerText`. Useful for single-section `/details/` pages
 * (where the entire payload is one section) and for probing.
 */
export function walkText(flight: Flight): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const id of flight.order) {
    if (seen.has(id)) continue
    walk(flight, flight.rows.get(id), false, out, seen, 0)
  }
  return dedupeConsecutive(out.map((s) => s.trim()).filter(Boolean))
}

/**
 * Best-effort bucketing of flight content by card, for probing/inspection.
 * Returns each data row's text keyed by row id, plus an `all` concatenation.
 * The real profile parser (parseRscProfile) does structural bucketing; this is
 * the low-level view the dev probe reports against.
 */
export function flightTextByCard(flight: Flight): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const id of flight.order) {
    const t = rowText(flight, id)
    if (t.length >= 2) out[`row:${id}`] = t
  }
  out.all = walkText(flight)
  return out
}

// ── Profile parsing from the flight payload ──────────────────────────────────
//
// Empirically (see docs/research/multi-profile-per-session-investigation.md and
// the rsc-content-availability memory): a raw authenticated fetch reliably
// inlines the TOP CARD into the main page payload and the FULL experience history
// into the `/details/experience/` payload — but NOT the about body or education
// (those are client-hydrated and absent from the raw bytes). So the RSC path owns
// the two things it carries reliably — profile URN + full experience — and a
// rendered pass fills the rest (see browser/operations/profile.ts).

import {
  looksLikeDateRange,
  isDegreeOrSeparator,
  segmentEntities,
  parseExperience,
  deriveSlug,
  type Experience,
  type Profile
} from './profile'

/** The fields the RSC fetch can reliably recover. The rest come from rendering. */
export interface RscProfile {
  name?: string
  /** urn:li:fsd_profile:<id> → <id>, the best dedup key. */
  urn?: string
  slug?: string
  experience: Experience[]
}

/** Profile member name from the document `<title>` ("Name | LinkedIn"). */
function nameFromTitle(html: string): string | undefined {
  const t = html.match(/<title>([^<]*)<\/title>/)?.[1]
  if (!t) return undefined
  const name = t.replace(/\s*\|\s*LinkedIn\s*$/i, '').trim()
  return name || undefined
}

/**
 * Member profile URN id. LinkedIn occasionally double-prefixes it
 * (`fsd_profile:urn:li:fsd_profile:ACoAA…`); the `{15,}` length floor skips the
 * stray `urn` token and binds the real id.
 */
export function urnFromHtml(html: string): string | undefined {
  return html.match(/fsd_profile:([A-Za-z0-9_-]{15,})/)?.[1]
}

/**
 * A parsed experience entry is real iff it has a non-empty title AND company,
 * neither long enough to be a stray description sentence. We discriminate on
 * LENGTH only (titles/companies are short; descriptions are long) — not trailing
 * punctuation, since legitimate company names end in "." ("The Business Council
 * U.S.", "Acme Inc.", "Foo Co."). This drops the noise that featured-media items
 * and title-less board roles leave behind, without dropping real positions.
 */
function isValidExperience(e: Experience): boolean {
  return Boolean(e.title) && e.title.length <= 90 && Boolean(e.company.name) && e.company.name.length <= 70
}

/**
 * Trim a section row's text down to just its entries, removing the trailing page
 * chrome. The tail of an experience/education row is the "people also viewed"
 * sidebar + the global footer; both are date-less, so left in place they bleed
 * into the last entry's description.
 *
 * Trim is language-agnostic by structure:
 *  - the sidebar's first person carries a connection-degree badge ("· 2nd"); the
 *    two lines before it are the sidebar header + that person's name, so we cut
 *    from `firstDegreeBadge - 2`.
 *  - the global footer (nav links) is the same text the page's nav row repeats,
 *    so we also cut at the first post-entry line that appears in that footer set.
 */
function trimSectionTail(lines: string[], footer: Set<string>): string[] {
  const firstDate = lines.findIndex(looksLikeDateRange)
  if (firstDate < 0) return lines
  let cut = lines.length
  for (let i = firstDate + 1; i < lines.length; i++) {
    if (isDegreeOrSeparator(lines[i])) {
      cut = Math.min(cut, Math.max(firstDate + 1, i - 2))
      break
    }
  }
  for (let i = firstDate + 1; i < lines.length; i++) {
    if (footer.has(lines[i])) {
      cut = Math.min(cut, i)
      break
    }
  }
  return lines.slice(0, cut)
}

/**
 * Extract the full experience list from the `/details/experience/` flight.
 *
 * The list lives in ONE flight row, but several rows carry date lines (a
 * collapsed top-card echo, the "people also viewed" sidebar). Picking by raw
 * date-count is ambiguous (the collapsed echo ties the real row), so we instead
 * parse EVERY candidate row and keep the one that yields the most *valid*
 * entries — the structure-aware objective directly. Prose-titled noise (featured
 * media, board roles whose title/company didn't render as text) is filtered out.
 */
function extractExperience(flight: Flight): Experience[] {
  const footer = new Set(rowText(flight, '0'))
  let best: Experience[] = []
  for (const id of flight.order) {
    const lines = rowText(flight, id)
    if (lines.filter(looksLikeDateRange).length < 1) continue
    const entries = segmentEntities(trimSectionTail(lines, footer))
      .map(parseExperience)
      .filter((e): e is Experience => e !== null && isValidExperience(e))
    if (entries.length > best.length) best = entries
  }
  return best
}

/**
 * Parse the reliably-inlined RSC fields out of a profile's raw HTML: identity
 * (name/urn/slug) from the main page, and the FULL experience history from the
 * `/details/experience/` page. Returns `null` when neither page carries a flight
 * payload (caller then relies entirely on the rendered pass).
 */
export function parseRscProfile(
  mainHtml: string | null,
  experienceHtml: string | null,
  url: string
): RscProfile | null {
  const mainFlight = mainHtml ? extractRehydration(mainHtml) : null
  const expFlight = experienceHtml ? extractRehydration(experienceHtml) : null
  if (!mainFlight && !expFlight) return null

  const experience = expFlight ? extractExperience(expFlight) : []

  return {
    name: mainHtml ? nameFromTitle(mainHtml) : undefined,
    urn: mainHtml ? urnFromHtml(mainHtml) : undefined,
    slug: deriveSlug(url),
    experience
  }
}

/**
 * Overlay the RSC fields onto the rendered Profile: the RSC path owns the profile
 * URN and the full experience list (the deep data a raw fetch carries reliably);
 * everything else — headline, location, about, education — stays as the rendered
 * pass parsed it. `currentCompany` is recomputed from whichever experience wins.
 * If RSC recovered nothing, the rendered profile passes through unchanged.
 */
export function mergeRscIntoProfile(dom: Profile, rsc: RscProfile | null): Profile {
  if (!rsc) return dom
  const experience = rsc.experience.length ? rsc.experience : dom.experience
  const current = experience.find((e) => e.dateRange.isCurrent) ?? experience[0]
  return {
    ...dom,
    urn: rsc.urn ?? dom.urn,
    experience,
    currentCompany: current?.company.name ? current.company : dom.currentCompany
  }
}
