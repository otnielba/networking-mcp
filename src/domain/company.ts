/**
 * LinkedIn company data model + pure parser. No IO, no Playwright — fully
 * unit-testable against captured fixtures.
 *
 * ── A company is NOT a person ──────────────────────────────────────────────
 * Organizations get their own entity (see ROADMAP "The person data model"):
 * `Company` is separate from `ProfileRef`/`Profile`. The two cross-link — a
 * `Profile.currentCompany` carries a lightweight org pointer that `get_company`
 * can resolve to a full `Company` — but they are different shapes.
 *
 * ── Source: the decorated Voyager REST entity ──────────────────────────────
 * Unlike profiles and people search (RSC/SDUI), the company surface exposes a
 * clean Voyager JSON entity (see docs/research/company-surface-investigation.md).
 * `get_company` calls `/voyager/api/organization/companies?q=universalName&
 * universalName=<slug>`; the normalized response carries the fully-decorated
 * `Company` in `included[]`, plus a `FollowingInfo` entity for the follower count.
 * This parser consumes that normalized JSON. Every enriched field is OPTIONAL —
 * real companies omit different ones (e.g. Microsoft has no `foundedOn`, Stripe
 * has no `specialities`).
 */

const LINKEDIN = 'https://www.linkedin.com'

/** A structured postal address for a company location. */
export interface CompanyLocation {
  line1?: string
  city?: string
  /** State / province / region (LinkedIn's `geographicArea`). */
  geographicArea?: string
  postalCode?: string
  /** ISO country code (LinkedIn returns e.g. "US"). */
  country?: string
}

/**
 * The lightweight identity card for an organization — the company analogue of
 * `ProfileRef`. A `Profile`'s employer pointer or a search hit can yield this
 * without a full fetch; `get_company` resolves it to the full `Company`.
 */
export interface CompanyRef {
  /** Canonical /company/<universalName>/ URL. */
  url: string
  name: string
  /** Vanity slug — LinkedIn's `universalName`. Human-stable; the get_company key. */
  universalName?: string
  /** Modern company URN id (urn:li:fsd_company:<id> → <id>). Best dedup key. */
  urn?: string
  tagline?: string
  logoUrl?: string
}

/** A full company: a CompanyRef enriched with the about/overview + facts. */
export interface Company extends CompanyRef {
  /** The about/overview text. */
  description?: string
  /** Primary industry, localized (e.g. "Software Development"). */
  industry?: string
  /** External website (LinkedIn's `companyPageUrl`). */
  website?: string
  /** Exact number of employees on LinkedIn (`staffCount`). */
  employeeCount?: number
  /** The "company size" bracket label, e.g. "5,001-10,000 employees". */
  companySize?: string
  /** LinkedIn follower count. */
  followerCount?: number
  /** Privately Held / Public Company / Nonprofit … (localized). */
  companyType?: string
  foundedYear?: number
  headquarters?: CompanyLocation
  specialties?: string[]
}

// ── Voyager normalized-JSON shapes (only the bits we read) ───────────────────

interface VoyagerEntity {
  $type?: string
  entityUrn?: string
  [k: string]: unknown
}

interface VoyagerDoc {
  included?: VoyagerEntity[]
  elements?: VoyagerEntity[]
}

const asString = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined

const asNumber = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined

/** The modern dash company id (digits) from any company URN string. */
function companyIdFromUrn(urn: string | undefined): string | undefined {
  return urn?.match(/(?:fsd_company|fs_normalized_company|company):(\d+)/)?.[1]
}

/** Localized first industry: `industries[]` is already an array of label strings. */
function firstIndustry(co: VoyagerEntity): string | undefined {
  const arr = co.industries
  if (Array.isArray(arr)) {
    const first = arr.find((x): x is string => typeof x === 'string' && x.trim().length > 0)
    if (first) return first.trim()
  }
  return undefined
}

/**
 * Format the `staffCountRange` { start, end } into LinkedIn's company-size label.
 * An open-ended top bracket (no `end`) renders as "10,001+ employees"; otherwise
 * "start-end employees". Returns undefined when the range is absent/unusable.
 */
function formatCompanySize(range: unknown): string | undefined {
  if (!range || typeof range !== 'object') return undefined
  const r = range as { start?: unknown; end?: unknown }
  const start = asNumber(r.start)
  const end = asNumber(r.end)
  const fmt = (n: number): string => n.toLocaleString('en-US')
  if (start != null && end != null) return `${fmt(start)}-${fmt(end)} employees`
  if (start != null) return `${fmt(start)}+ employees`
  return undefined
}

/** Parse the structured `headquarter` address; undefined if no field is present. */
function parseHeadquarters(hq: unknown): CompanyLocation | undefined {
  if (!hq || typeof hq !== 'object') return undefined
  const a = hq as Record<string, unknown>
  const loc: CompanyLocation = {
    line1: asString(a.line1),
    city: asString(a.city),
    geographicArea: asString(a.geographicArea),
    postalCode: asString(a.postalCode),
    country: asString(a.country)
  }
  return Object.values(loc).some((v) => v != null) ? loc : undefined
}

/**
 * Build a logo URL from the `logos.logo` vector image: `rootUrl + the largest
 * artifact's path segment` (capped at 400px — enough for a card, cheap). Null
 * when the structure is absent. (Surfaced as a URL, not rendered inline — Claude
 * Desktop won't display image blocks; see the MCP-desktop-image memory.)
 */
function parseLogoUrl(co: VoyagerEntity): string | undefined {
  const logo = (co.logos as { logo?: unknown } | undefined)?.logo
  if (!logo || typeof logo !== 'object') return undefined
  const l = logo as { rootUrl?: unknown; artifacts?: unknown }
  const root = asString(l.rootUrl)
  if (!root || !Array.isArray(l.artifacts)) return undefined
  const arts = l.artifacts
    .filter(
      (a): a is { width?: number; fileIdentifyingUrlPathSegment: string } =>
        Boolean(a) && typeof (a as { fileIdentifyingUrlPathSegment?: unknown }).fileIdentifyingUrlPathSegment === 'string'
    )
    .map((a) => ({ width: asNumber(a.width) ?? 0, seg: a.fileIdentifyingUrlPathSegment }))
  if (!arts.length) return undefined
  const capped = arts.filter((a) => a.width <= 400)
  const pick = (capped.length ? capped : arts).sort((a, b) => b.width - a.width)[0]
  return root + pick.seg
}

/** Is this included entity the org's own Company record (not a related/showcase one)? */
function isCompanyEntity(e: VoyagerEntity): boolean {
  return typeof e.$type === 'string' && e.$type.endsWith('.Company')
}

/**
 * Pick the primary Company entity. The normalized `included[]` may carry several
 * Company records (showcase pages, related companies); the primary one is the
 * record that actually carries the page payload — it has a `universalName`. Among
 * those, prefer the most-decorated (most own fields), which is the requested org.
 */
function pickCompany(doc: VoyagerDoc): VoyagerEntity | null {
  const pool = [...(doc.included ?? []), ...(doc.elements ?? [])].filter(isCompanyEntity)
  const named = pool.filter((e) => asString(e.universalName))
  const candidates = named.length ? named : pool
  let best: VoyagerEntity | null = null
  let bestFields = -1
  for (const e of candidates) {
    const n = Object.keys(e).filter((k) => !k.startsWith('$')).length
    if (n > bestFields) {
      best = e
      bestFields = n
    }
  }
  return best
}

/** The follower count from the `FollowingInfo` entity in the normalized payload. */
function followerCount(doc: VoyagerDoc): number | undefined {
  const fi = (doc.included ?? []).find((e) => typeof e.$type === 'string' && e.$type.includes('FollowingInfo'))
  return fi ? asNumber(fi.followerCount) : undefined
}

/**
 * Parse a company's decorated Voyager REST JSON into a structured `Company`.
 * Accepts the raw response text (or a pre-parsed object). Returns `null` when the
 * payload carries no Company entity (the caller then reports unavailable rather
 * than inventing an empty company). Every enriched field is best-effort/optional.
 */
export function parseCompany(input: string | unknown): Company | null {
  let doc: VoyagerDoc
  if (typeof input === 'string') {
    try {
      doc = JSON.parse(input) as VoyagerDoc
    } catch {
      return null
    }
  } else if (input && typeof input === 'object') {
    doc = input as VoyagerDoc
  } else {
    return null
  }

  const co = pickCompany(doc)
  if (!co) return null

  const name = asString(co.name)
  if (!name) return null

  const universalName = asString(co.universalName)
  const urn = companyIdFromUrn(asString(co.dashEntityUrn)) ?? companyIdFromUrn(asString(co.entityUrn))
  const url = universalName
    ? `${LINKEDIN}/company/${encodeURIComponent(universalName)}/`
    : asString(co.url) ?? `${LINKEDIN}/company/`

  const specialitiesRaw = co.specialities
  const specialties = Array.isArray(specialitiesRaw)
    ? specialitiesRaw.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).map((s) => s.trim())
    : undefined

  const companyType = (co.companyType as { localizedName?: unknown } | undefined)?.localizedName
  const foundedYear = asNumber((co.foundedOn as { year?: unknown } | undefined)?.year)

  return {
    url,
    name,
    universalName,
    urn,
    tagline: asString(co.tagline),
    logoUrl: parseLogoUrl(co),
    description: asString(co.description),
    industry: firstIndustry(co),
    website: asString(co.companyPageUrl),
    employeeCount: asNumber(co.staffCount),
    companySize: formatCompanySize(co.staffCountRange),
    followerCount: followerCount(doc),
    companyType: asString(companyType),
    foundedYear,
    headquarters: parseHeadquarters(co.headquarter),
    specialties: specialties && specialties.length ? specialties : undefined
  }
}
