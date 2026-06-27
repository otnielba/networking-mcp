/**
 * Feed parsing. Pure — no IO, no Playwright; unit-tested against synthetic
 * flight fixtures.
 *
 * ── Where feed data lives (empirical — see feed-probe + ARCHITECTURE.md §2.2) ──
 * The /feed/ page is an RSC/SDUI document, exactly like modern profiles and
 * people search — NOT a Voyager XHR surface (a rendered nav fires 0 feed-bearing
 * /voyager/api/ calls) and NOT a DOM-stable surface (rendered classes are
 * obfuscated and the list is virtualized). A raw authenticated fetch inlines the
 * top posts into the `window.__como_rehydration__` flight (reused via rsc.ts).
 *
 * ── How a post is encoded ─────────────────────────────────────────────────────
 * Each post is one flight row carrying the SDUI `feed-full-update` viewName. Text
 * is tagged by the nearest `viewName` (set from `viewTrackingSpecs.viewName`):
 *     feed-actor               → author name + degree badge ("• 1st")
 *     feed-actor-sub-description→ relative timestamp ("11h •", "1d • Edited •")
 *     feed-commentary          → the post body text
 *     feed-full-update         → the author's headline/subtitle
 * The author profile url rides on a `NavigateToUrl` action under feed-actor-image;
 * the activity URN (`urn:li:activity:<id>`) is the row's dedup key + permalink.
 *
 * The raw fetch inlines a handful of top posts; LinkedIn streams the rest via
 * SDUI server requests on scroll — that pagination is deferred (shared with the
 * other RSC search tools).
 */

import { extractRehydration, parseRawFlight, type Flight } from './rsc'
import { cleanText, deriveSlug, isDegreeOrSeparator } from './profile'

const LINKEDIN = 'https://www.linkedin.com'

export interface FeedAuthor {
  name: string
  /** Profile url, when the actor links to a member (`/in/<slug>`). */
  url?: string
  slug?: string
  /** Author headline/subtitle ("Partner at …"), best-effort. */
  headline?: string
  /** Connection degree to the author (1/2/3), from the actor badge. */
  connectionDegree?: number
  imageUrl?: string
}

export interface FeedPost {
  /** `urn:li:activity:<id>` — the dedup key. */
  activityUrn?: string
  /** Permalink to the post. */
  url?: string
  author: FeedAuthor
  /** The commentary body text. */
  text: string
  /** Relative time as LinkedIn shows it ("11h", "1d"). */
  postedAt?: string
  edited?: boolean
}

/** A walked token: a content line plus the viewName scope it sits under. */
interface Token {
  vn: string | null
  text: string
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
 * Build an avatar URL from LinkedIn's vector-image payload (`{ rootUrl,
 * imageRenditions: [{ width, suffixUrl }] }`) — full url = rootUrl + suffixUrl,
 * largest rendition up to 400px. Null when the object isn't an image payload.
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

interface PostScan {
  tokens: Token[]
  authorUrl?: string
  authorImage?: string
}

/**
 * Walk a post's flight subtree, emitting text tokens (only under `children`, so
 * trigger/request metadata can't leak), each tagged with the nearest viewName.
 * Also captures the first member profile url and the first avatar image found.
 */
function scanPost(flight: Flight, val: unknown, vn: string | null, underChildren: boolean, acc: PostScan, seen: Set<string>, depth: number): void {
  if (depth > 240 || val == null) return
  if (typeof val === 'string') {
    if (val === '' || val === '$undefined') return
    if (val[0] === '$') {
      const ref = refId(val)
      if (ref && flight.rows.has(ref) && !seen.has(ref)) {
        seen.add(ref)
        scanPost(flight, flight.rows.get(ref), vn, underChildren, acc, seen, depth + 1)
        seen.delete(ref)
      }
      return
    }
    // Bind the author url to the ACTOR scope only — a reshare's `feed-header-*`
    // carries the original author/resharer, which must not be mistaken for the
    // post's actor (the name comes from `feed-actor`, so the url must too).
    if (!acc.authorUrl && (vn === 'feed-actor' || vn === 'feed-actor-image') && /\/in\/[^/?#]+/.test(val) && val.includes('linkedin.com')) {
      acc.authorUrl = val
    }
    if (underChildren) {
      const t = cleanText(val)
      if (t) acc.tokens.push({ vn, text: t })
    }
    return
  }
  if (isElement(val)) {
    scanPost(flight, val[3], vn, false, acc, seen, depth + 1)
    return
  }
  if (Array.isArray(val)) {
    for (const v of val) scanPost(flight, v, vn, underChildren, acc, seen, depth + 1)
    return
  }
  if (val && typeof val === 'object') {
    const obj = val as Record<string, unknown>
    let here = vn
    const specs = obj.viewTrackingSpecs as { viewName?: unknown } | undefined
    if (specs && typeof specs.viewName === 'string') here = specs.viewName
    if (typeof obj.viewName === 'string') here = obj.viewName
    // The actor avatar is under feed-actor-image; a reshare's feed-header avatar
    // is a different person, so only bind the image in the actor scope.
    if (!acc.authorImage && here === 'feed-actor-image') {
      const img = imageUrlFromPayload(obj)
      if (img) acc.authorImage = img
    }
    for (const [k, v] of Object.entries(obj)) {
      if (k === 'viewName' || k === 'viewTrackingSpecs') continue
      scanPost(flight, v, here, k === 'children', acc, seen, depth + 1)
    }
  }
}

/** Connection degree from an actor badge ("• 1st" → 1). Undefined if absent. */
function degreeFromBadge(line: string): number | undefined {
  const m = line.match(/(\d)(?:st|nd|rd|th)/)
  return m ? Number(m[1]) : undefined
}

/** Normalize a sub-description ("1d • Edited •") into a clean relative time + edited flag. */
function parseSubDescription(parts: string[]): { postedAt?: string; edited: boolean } {
  const joined = parts.join(' ')
  const edited = /edited/i.test(joined)
  // The time chip is the leading segment before the first bullet separator
  // ("1d • Edited •" → "1d"); LinkedIn packs the whole sub-description into one
  // bullet-delimited string, so split on the separators and take the first.
  const first = joined
    .split(/[•·|]/)
    .map((s) => s.trim())
    .find(Boolean)
  const postedAt = first && /\d/.test(first) ? first : undefined
  return { postedAt, edited }
}

/** Row ids that hold a post (carry the `feed-full-update` viewName). */
function postRowIds(flight: Flight): string[] {
  return flight.order.filter((id) => JSON.stringify(flight.rows.get(id)).includes('"feed-full-update"'))
}

/** Assemble a FeedPost from one post row's scan, or null if it has no usable content. */
function buildPost(flight: Flight, rowId: string): FeedPost | null {
  const acc: PostScan = { tokens: [] }
  scanPost(flight, flight.rows.get(rowId), null, false, acc, new Set([rowId]), 0)

  const textsFor = (vn: string): string[] => acc.tokens.filter((t) => t.vn === vn).map((t) => t.text)

  const actor = textsFor('feed-actor')
  const name = actor.find((t) => !isDegreeOrSeparator(t))
  if (!name) return null

  const degreeBadge = actor.find((t) => isDegreeOrSeparator(t))
  const connectionDegree = degreeBadge ? degreeFromBadge(degreeBadge) : undefined

  const text = textsFor('feed-commentary').join('\n').trim()

  // Headline: the longest feed-full-update-scoped text that isn't the author
  // name or the short "Feed post" aria chrome — best-effort.
  const headline = textsFor('feed-full-update')
    .filter((t) => t !== name && t.length > 15)
    .sort((a, b) => b.length - a.length)[0]

  const { postedAt, edited } = parseSubDescription(textsFor('feed-actor-sub-description'))

  const rowStr = JSON.stringify(flight.rows.get(rowId))
  const activityUrn = rowStr.match(/urn:li:activity:[0-9]+/)?.[0]
  const slug = acc.authorUrl ? deriveSlug(acc.authorUrl) : undefined

  return {
    ...(activityUrn ? { activityUrn, url: `${LINKEDIN}/feed/update/${activityUrn}/` } : {}),
    author: {
      name,
      ...(acc.authorUrl ? { url: acc.authorUrl } : {}),
      ...(slug ? { slug } : {}),
      ...(headline ? { headline } : {}),
      ...(connectionDegree ? { connectionDegree } : {}),
      ...(acc.authorImage ? { imageUrl: acc.authorImage } : {})
    },
    text,
    ...(postedAt ? { postedAt } : {}),
    ...(edited ? { edited } : {})
  }
}

/** Posts from a decoded flight, in document (feed) order; authorless rows dropped. NOT deduped. */
function postsFromFlight(flight: Flight): FeedPost[] {
  const posts: FeedPost[] = []
  for (const rowId of postRowIds(flight)) {
    const post = buildPost(flight, rowId)
    if (post) posts.push(post)
  }
  return posts
}

/**
 * Dedupe posts by activity URN, preserving first-seen (feed) order. Posts with no
 * URN are kept as-is (can't be deduped). Used to merge the initial document with
 * the pagination flights collected during scroll.
 */
export function dedupeFeedPosts(posts: FeedPost[]): FeedPost[] {
  const seen = new Set<string>()
  const out: FeedPost[] = []
  for (const p of posts) {
    if (p.activityUrn) {
      if (seen.has(p.activityUrn)) continue
      seen.add(p.activityUrn)
    }
    out.push(p)
  }
  return out
}

/**
 * Parse a /feed/ document into FeedPosts, in document (feed) order. Each
 * `feed-full-update` flight row becomes a post. Returns [] when the document
 * carries no flight payload (caller surfaces that rather than a silent empty).
 * Posts with no author are dropped; deduped by activity URN.
 */
export function parseFeed(html: string): FeedPost[] {
  const flight = extractRehydration(html)
  if (!flight) return []
  return dedupeFeedPosts(postsFromFlight(flight))
}

/**
 * Parse a feed pagination flight body — the wrapper-free RSC stream the
 * `…/rsc-action/actions/pagination?sduiid=…feed.mainFeed` action returns on
 * scroll (see feed-surface-investigation.md). Same `feed-full-update` rows as the
 * initial document, just without the `__como_rehydration__` HTML wrapper. [] when
 * the body carries no decodable flight.
 */
export function parseFeedPagination(body: string): FeedPost[] {
  const flight = parseRawFlight(body)
  if (!flight) return []
  return dedupeFeedPosts(postsFromFlight(flight))
}
