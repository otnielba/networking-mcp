import type { BrowserContext, Page } from 'playwright-core'
import { classifyUrl, type PageState } from '../state'
import { profileSelectors } from '../selectors/profile'
import { deriveSlug, type RawProfile } from '../../domain/profile'
import { urnFromHtml } from '../../domain/rsc'

const LINKEDIN = 'https://www.linkedin.com'

function isLinkedInHost(hostname: string): boolean {
  const h = hostname.toLowerCase()
  return h === 'linkedin.com' || h.endsWith('.linkedin.com')
}

/** Whether a user target can be resolved without navigating away from LinkedIn. */
export function isSupportedProfileTarget(target: string): boolean {
  const t = target.trim()
  if (!t) return false
  if (!/^https?:\/\//i.test(t)) return Boolean(t.replace(/^\/?(in\/)?/i, '').replace(/\/+$/, ''))
  try {
    const url = new URL(t)
    return isLinkedInHost(url.hostname) && Boolean(deriveSlug(url.pathname))
  } catch {
    return false
  }
}

/**
 * Resolve a user-supplied target to a profile URL. Accepts a full URL, a
 * `/in/<slug>` path, or a bare vanity slug. Pure — unit-tested.
 */
export function resolveProfileUrl(target: string): string {
  const t = target.trim()
  if (/^https?:\/\//i.test(t)) {
    const url = new URL(t)
    if (!isLinkedInHost(url.hostname)) throw new Error('Expected a LinkedIn profile URL or profile handle.')
    const slug = deriveSlug(url.pathname)
    if (!slug) throw new Error('Expected a LinkedIn /in/<handle> profile URL or profile handle.')
    return `${LINKEDIN}/in/${encodeURIComponent(slug)}/`
  }
  const slug = t.replace(/^\/?(in\/)?/i, '').replace(/\/+$/, '')
  return `${LINKEDIN}/in/${encodeURIComponent(slug)}/`
}

/** Canonical `https://www.linkedin.com/in/<slug>/` base (trailing slash) for a target. */
function profileBase(target: string): string {
  const resolved = resolveProfileUrl(target)
  const slug = deriveSlug(resolved)
  return slug ? `${LINKEDIN}/in/${encodeURIComponent(slug)}/` : resolved
}

export interface OpenProfileResult {
  state: PageState
  raw: RawProfile | null
  /** Full rendered page HTML at extraction time, for the offline profile dataset. */
  html: string | null
}

/**
 * Read the profile owner's avatar URL — scoped to the top card so it can't pick
 * up a "people also viewed" sidebar face. LinkedIn serves a multi-size `srcset`;
 * we take the largest variant up to 400px (enough for display, small enough to
 * inline). Returns null when no display photo is present (e.g. a ghost avatar).
 */
function readAvatarUrl(page: Page, topCardSelector: string): Promise<string | null> {
  return page
    .evaluate((sel) => {
      const card = document.querySelector(sel)
      if (!(card instanceof HTMLElement)) return null
      const img = card.querySelector(
        'img[src*="profile-displayphoto"], img[srcset*="profile-displayphoto"]'
      )
      if (!(img instanceof HTMLImageElement)) return null
      const srcset = img.getAttribute('srcset')
      if (srcset) {
        const candidates = srcset
          .split(',')
          .map((part) => {
            const [url, w] = part.trim().split(/\s+/)
            return { url, width: Number((w ?? '').replace(/\D/g, '')) || 0 }
          })
          .filter((c) => c.url)
        const capped = candidates.filter((c) => c.width <= 400)
        const pick = (capped.length ? capped : candidates).sort((a, b) => b.width - a.width)[0]
        if (pick) return pick.url
      }
      return img.getAttribute('src')
    }, topCardSelector)
    .catch(() => null)
}


/** Read the trimmed, non-empty innerText lines of the first element matching a selector. */
function readLines(page: Page, selector: string, max: number): Promise<string[]> {
  return page.evaluate(
    ({ selector, max }) => {
      const el = document.querySelector(selector)
      const text = el instanceof HTMLElement ? el.innerText : ''
      return text
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, max)
    },
    { selector, max }
  )
}

/**
 * Scroll a section card into view (so its virtualized content mounts) and read
 * its whole innerText as flat lines. LinkedIn no longer wraps each entry in a
 * stable per-entity element, so we capture the flat block and let the pure
 * parser segment it into entries.
 *
 * We drop in-card navigation text (e.g. "Show all 12 experiences"), keyed off
 * the `/details/` link href and `see-all` view-name rather than its localized
 * label, so it can't leak into an entry's description. Best-effort: a missing
 * card yields [].
 */
async function readSection(page: Page, cardSelector: string): Promise<string[]> {
  await page
    .locator(cardSelector)
    .first()
    .scrollIntoViewIfNeeded({ timeout: 6000 })
    .catch(() => {})
  await page.waitForTimeout(700)
  return page
    .evaluate((selector) => {
      const card = document.querySelector(selector)
      if (!(card instanceof HTMLElement)) return [] as string[]
      const navText = new Set<string>()
      card.querySelectorAll('a[href*="/details/"], [data-view-name*="see-all"]').forEach((n) => {
        const t = n instanceof HTMLElement ? n.innerText.trim() : ''
        if (t) navText.add(t)
      })
      return card.innerText
        .split('\n')
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && !navText.has(s))
        .slice(0, 200)
    }, cardSelector)
    .catch(() => [] as string[])
}

/** Poll the top card (querySelector-based) for real content, up to ~15s. */
async function pollTopCard(page: Page): Promise<string[]> {
  let lines: string[] = []
  for (let i = 0; i < 30; i++) {
    lines = await readLines(page, profileSelectors.topCard, 6)
    if (lines.length >= 2) return lines
    await page.waitForTimeout(500)
  }
  return lines
}

/**
 * Navigate to a profile and extract the raw top-card + about text. Classifies
 * the landed page first; only extracts when AUTHENTICATED (otherwise the caller
 * gets the state — e.g. CHECKPOINT/LOGGED_OUT — and hands off to the human).
 *
 * Profile cards are virtualized (unmount when scrolled out of view), so we read
 * the top card while it's in view BEFORE scrolling down to the about card.
 */
export async function openProfile(page: Page, target: string): Promise<OpenProfileResult> {
  await page.goto(resolveProfileUrl(target), { waitUntil: 'domcontentloaded' })
  const state = classifyUrl(page.url())
  if (state !== 'AUTHENTICATED') return { state, raw: null, html: null }

  // Top card: poll for its text via querySelector (NOT locator.waitFor — its
  // visibility heuristic can falsely time out on some profiles). The card
  // attaches before its text hydrates. If a soft-navigation didn't hydrate in
  // time, a hard reload forces a fresh load; retry the reload up to twice for
  // heavy/slow profiles.
  let topCardLines = await pollTopCard(page)
  for (let attempt = 0; attempt < 2 && topCardLines.length < 2; attempt++) {
    await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {})
    topCardLines = await pollTopCard(page)
  }

  // Avatar URL — read while the top card is still mounted (scoped to the top card
  // so it's the profile owner). Best-effort; null when there's no display photo.
  // (We surface the URL, not the bytes: Claude Desktop won't render image content
  // blocks inline — see ROADMAP tech-debt "MCP Apps". A future UI card uses it.)
  const imageUrl = (await readAvatarUrl(page, profileSelectors.topCard)) ?? undefined

  // About card: scroll it into view (this may unmount the top card — already read).
  await page
    .locator(profileSelectors.aboutCard)
    .first()
    .scrollIntoViewIfNeeded({ timeout: 6000 })
    .catch(() => {})
  await page.waitForTimeout(700)
  const aboutLines = await readLines(page, profileSelectors.aboutCard, 40)

  // Experience & education: read each card's entity rows in turn. Cards are
  // virtualized, so we read each right after scrolling it into view; earlier
  // cards may unmount, but we've already captured them. The main profile page
  // shows the top handful per section — full lists live on the /details/ pages
  // (a later enhancement); this covers the most-relevant recent entries.
  const experienceCardLines = await readSection(page, profileSelectors.experienceCard)
  const educationCardLines = await readSection(page, profileSelectors.educationCard)

  // Capture the fully-rendered DOM for the offline profile dataset — lets us
  // develop/test parsers and new selectors without re-hitting LinkedIn.
  const html = await page.content().catch(() => null)

  return {
    state,
    raw: { url: page.url(), topCardLines, imageUrl, aboutLines, experienceCardLines, educationCardLines },
    html
  }
}

const RSC_FETCH_HEADERS = {
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'accept-language': 'en-US,en;q=0.9'
}

/** Raw HTML of a profile's main page and its `/details/experience/` sub-page. */
export interface RscFetchResult {
  mainHtml: string | null
  experienceHtml: string | null
}

/**
 * Authenticated raw HTTP GET of the profile's main page and its
 * `/details/experience/` sub-page — no browser rendering. These carry the RSC
 * (`window.__como_rehydration__`) payload from which we recover the profile URN
 * and the FULL experience history (the main page only previews it). A non-200 or
 * a thrown request yields `null` for that page; the caller degrades to the
 * rendered pass. (about/education are NOT in these raw bytes — see
 * docs/research/multi-profile-per-session-investigation.md.)
 */
export async function fetchProfileRsc(context: BrowserContext, target: string): Promise<RscFetchResult> {
  const base = profileBase(target)
  const get = async (url: string): Promise<string | null> => {
    try {
      const res = await context.request.get(url, { headers: RSC_FETCH_HEADERS })
      return res.ok() ? await res.text() : null
    } catch {
      return null
    }
  }
  const [mainHtml, experienceHtml] = await Promise.all([get(base), get(`${base}details/experience/`)])
  return { mainHtml, experienceHtml }
}

export interface ProfileUrnResult {
  state: PageState
  /** The member profile URN id (`ACoA…`), or null when not present / non-200. */
  urn: string | null
}

/**
 * Resolve a profile target to its member URN id (`ACoA…`) with a single
 * authenticated raw GET of the main page — no rendering. The URN is the id the
 * `connectionOf` people-search facet wants (mutual connections). Classifies the
 * landed URL so an authwall/login redirect surfaces as a non-AUTHENTICATED state
 * rather than a silent null.
 */
export async function fetchProfileUrn(context: BrowserContext, target: string): Promise<ProfileUrnResult> {
  try {
    const res = await context.request.get(profileBase(target), { headers: RSC_FETCH_HEADERS })
    const state = classifyUrl(res.url())
    if (state !== 'AUTHENTICATED' || !res.ok()) return { state, urn: null }
    return { state, urn: urnFromHtml(await res.text()) ?? null }
  } catch {
    return { state: 'UNKNOWN', urn: null }
  }
}

/** A rendered profile read plus the raw RSC HTML for the structured-first merge. */
export interface HybridProfileResult extends OpenProfileResult {
  rscMainHtml: string | null
  rscExperienceHtml: string | null
}

/**
 * The profile read path: a structured-first RSC fetch (identity + full
 * experience) combined with a rendered pass (about + education + reliable
 * top-card fallback), both in the one fresh context. The raw fetches run
 * concurrently with the render since `context.request` is independent of page
 * navigation. The caller merges the two (see domain/rsc.mergeRscIntoProfile).
 */
export async function readProfile(page: Page, target: string): Promise<HybridProfileResult> {
  const [rsc, rendered] = await Promise.all([
    fetchProfileRsc(page.context(), target),
    openProfile(page, target)
  ])
  return { ...rendered, rscMainHtml: rsc.mainHtml, rscExperienceHtml: rsc.experienceHtml }
}

/** Full education list read from the rendered `/details/education/` page. */
export interface EducationDetailResult {
  state: PageState
  /** Flat innerText lines of the education-details container, for the parser. */
  educationLines: string[]
}

/**
 * Render the dedicated `/details/education/` page (as nav #1 in its own fresh
 * context — the caller supplies it) and read the full education list. Education
 * is NOT in the raw RSC bytes, so this rendered read is the only source of the
 * complete history (the main-page card is a preview). Returns the page state and
 * the container's flat innerText lines (segmented by the pure parser). A missing
 * container yields `[]` — never a silent wrong answer; the caller keeps the
 * preview in that case.
 */
export async function fetchEducationDetail(page: Page, target: string): Promise<EducationDetailResult> {
  await page.goto(`${profileBase(target)}details/education/`, { waitUntil: 'domcontentloaded' })
  const state = classifyUrl(page.url())
  if (state !== 'AUTHENTICATED') return { state, educationLines: [] }

  // The list hydrates after the container attaches; cheaply poll its text length
  // (up to ~10s), then read+segment the container once.
  const selector = profileSelectors.educationDetailsView
  for (let i = 0; i < 20; i++) {
    const len = await page
      .evaluate((sel) => {
        const el = document.querySelector(sel)
        return el instanceof HTMLElement ? el.innerText.trim().length : 0
      }, selector)
      .catch(() => 0)
    if (len > 30) break
    await page.waitForTimeout(500)
  }
  return { state, educationLines: await readSection(page, selector) }
}
