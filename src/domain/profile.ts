/**
 * LinkedIn person data model + pure parsers. No IO, no Playwright — fully
 * unit-testable against captured fixtures.
 *
 * ── Design: one generic model, many surfaces ──────────────────────────────
 * A person shows up all over the target network — as a full profile page, but also as a
 * row in a search result, a mutual-connection list, a "people also viewed"
 * card, a message participant, a connections list. Those are all the SAME
 * shape, just at different fidelity. So the model is layered:
 *
 *   ProfileRef   the lightweight identity card (name + handle + headline +
 *                location + image + degree). This is the shared currency: every
 *                surface that *references* a person yields at least a ProfileRef.
 *   Profile      a ProfileRef enriched with the deep sections (about,
 *                experience[], education[], counts, flags). A "full" profile.
 *
 * Because Profile extends ProfileRef, a search result and a fully-scraped
 * profile differ only by which fields are populated — not by type. Anything we
 * can't (or don't yet) fetch is optional or an empty array, so a partially
 * hydrated profile is still a valid Profile. This mirrors a multi-source design
 * (one entity, many record sources) without binding the model to any scraper.
 *
 * ── Source-agnostic on purpose ────────────────────────────────────────────
 * OrganizationRef / DateRange carry url/urn/id/month fields that DOM-text
 * extraction can't always fill but a Voyager (LinkedIn's own JSON API) capture
 * can. The model is the union of what any source can provide; each source fills
 * what it has. v1 fills from on-page text; Voyager wiring fills the rest later.
 *
 * NOTE on Unicode: bidi/bullet marks are matched by numeric codepoint (not
 * literal glyphs or \u escapes) because literal control/bullet chars get
 * normalized by tooling and mangled by the bundler. Codepoints are plain ASCII
 * and survive.
 */

/** A LinkedIn date — the API exposes month + year granularity (no day). */
export interface LinkedInDate {
  year: number
  /** 1–12 when known; absent when the source only gave a year. */
  month?: number
}

/** A start→end span. `end: null` with `isCurrent` means an ongoing role/study. */
export interface DateRange {
  start: LinkedInDate | null
  end: LinkedInDate | null
  isCurrent: boolean
  /** The original text ("Jan 2020 - Present · 4 yrs"), kept for fallback/debug. */
  raw?: string
}

/**
 * A reference to an organization attached to a position or education entry.
 * Deliberately generic: identical shape whether it's an employer or a school.
 */
export interface OrganizationRef {
  name: string
  /** Canonical /company/<slug> or /school/<slug> URL, when known. */
  url?: string
  /** Raw entity URN (e.g. urn:li:fsd_company:1441), when known. */
  urn?: string
  /** Slug or numeric id derived from url/urn — the stable dedup key. */
  id?: string
  logoUrl?: string
}

/** One position in a person's job history. */
export interface Experience {
  title: string
  company: OrganizationRef
  /** Full-time, Contract, Internship… (localized; optional). */
  employmentType?: string
  location?: string
  dateRange: DateRange
  description?: string
}

/** One entry in a person's education history. */
export interface Education {
  school: OrganizationRef
  degree?: string
  fieldOfStudy?: string
  dateRange: DateRange
  description?: string
}

/**
 * The lightweight identity card that appears everywhere — search results,
 * mutual connections, "people also viewed", message participants, connection
 * lists. The shared currency of the model.
 */
export interface ProfileRef {
  url: string
  name: string
  /** Vanity slug from /in/<slug>. Human-stable; usually present. */
  slug?: string
  /** Profile entity URN id (urn:li:fsd_profile:<id> → <id>). Best dedup key. */
  urn?: string
  headline?: string
  location?: string
  imageUrl?: string
  /** 1 / 2 / 3 connection degree, when the surface exposes it. */
  connectionDegree?: number
}

/** A full profile: a ProfileRef enriched with the deep sections. */
export interface Profile extends ProfileRef {
  about?: string
  /** Denormalized pointer to the current employer, for quick reference. */
  currentCompany?: OrganizationRef
  connectionsCount?: number
  followersCount?: number
  openToWork?: boolean
  hiring?: boolean
  experience: Experience[]
  education: Education[]
}

/**
 * The raw text the browser layer extracts from a profile page. Lines are the
 * trimmed, non-empty innerText of each card; experience/education arrive as one
 * line-array per entity row. Keeping this as plain text keeps the parser pure.
 */
export interface RawProfile {
  url: string
  /** innerText lines of [data-view-name="profile-top-card"]. */
  topCardLines: string[]
  /** Avatar URL scoped to the top card (the profile owner's photo), if present. */
  imageUrl?: string
  /** innerText lines of [data-view-name="profile-card-about"]. */
  aboutLines: string[]
  /**
   * Flat innerText lines of the whole experience card (section title, then each
   * role's lines back-to-back). LinkedIn no longer wraps each role in a stable
   * per-entity element, so we segment this flat list in the parser. Most-recent
   * role first.
   */
  experienceCardLines?: string[]
  /** Flat innerText lines of the whole education card. */
  educationCardLines?: string[]
}

// Unicode bidi control marks LinkedIn injects around RTL text:
// LRM, RLM, LRE, RLE, PDF, LRO, RLO, LRI, RLI, FSI, PDI.
const BIDI_CONTROLS = new Set([
  0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069
])

// Bullet/separator glyphs: middot, bullet, bullet-operator, hyphenation-point,
// katakana middle dot, dot-operator.
const BULLET_CODEPOINTS = new Set([0x00b7, 0x2022, 0x2219, 0x2027, 0x30fb, 0x22c5])

// Dash glyphs that separate a date range's start and end: hyphen-minus, en dash,
// em dash, figure dash, horizontal bar.
const DASH_CODEPOINTS = new Set([0x002d, 0x2013, 0x2014, 0x2012, 0x2015])

const ELLIPSIS = 0x2026

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12
}

/** Strip bidi control marks and surrounding whitespace. */
export function cleanText(s: string): string {
  let out = ''
  for (const ch of s) {
    if (!BIDI_CONTROLS.has(ch.codePointAt(0) ?? 0)) out += ch
  }
  return out.trim()
}

function isBullet(cp: number): boolean {
  return BULLET_CODEPOINTS.has(cp)
}

function containsCodepoint(s: string, cp: number): boolean {
  for (const ch of s) if ((ch.codePointAt(0) ?? 0) === cp) return true
  return false
}

/**
 * Canonical profile URL: drop query/hash noise (`?isSelfProfile=true`, tracking
 * params) and any trailing slash, lower-casing the origin. So the same person
 * always yields one stable `url` (and one cache key), regardless of how they were
 * reached. Falls back to the trimmed input if it isn't a parseable /in/ URL.
 */
export function canonicalProfileUrl(url: string): string {
  const slug = deriveSlug(url)
  if (slug) return `https://www.linkedin.com/in/${encodeURIComponent(slug)}/`
  return url.trim().replace(/[?#].*$/, '').replace(/\/+$/, '')
}

/** Vanity slug from a profile URL (/in/<slug>), decoded; undefined if absent. */
export function deriveSlug(url: string): string | undefined {
  const m = url.match(/\/in\/([^/?#]+)/i)
  if (!m) return undefined
  try {
    return decodeURIComponent(m[1])
  } catch {
    return m[1]
  }
}

// ── Date parsing ───────────────────────────────────────────────────────────

/** Split a string at its first bullet glyph → [before, after?]. */
function splitAtBullet(s: string): [string, string | undefined] {
  const chars = [...s]
  for (let i = 0; i < chars.length; i++) {
    if (isBullet(chars[i].codePointAt(0) ?? 0)) {
      const after = chars.slice(i + 1).join('').trim()
      return [chars.slice(0, i).join('').trim(), after || undefined]
    }
  }
  return [s.trim(), undefined]
}

/** Drop a trailing "· <duration>" segment, keeping only the leading date span. */
function stripDuration(s: string): string {
  return splitAtBullet(s)[0]
}

/** Split a date span on a space-padded dash → [start, end?]. */
function splitDateSpan(s: string): [string, string | undefined] {
  const chars = [...s]
  for (let i = 1; i < chars.length - 1; i++) {
    const cp = chars[i].codePointAt(0) ?? 0
    if (DASH_CODEPOINTS.has(cp) && chars[i - 1] === ' ' && chars[i + 1] === ' ') {
      const end = chars.slice(i + 1).join('').trim()
      return [chars.slice(0, i).join('').trim(), end || undefined]
    }
  }
  return [s.trim(), undefined]
}

function parseDatePart(s: string): LinkedInDate | null {
  const t = s.trim()
  const year = t.match(/\d{4}/)
  if (!year) return null
  const monthToken = t.match(/[A-Za-z]{3,}/)
  const month = monthToken ? MONTHS[monthToken[0].slice(0, 3).toLowerCase()] : undefined
  return month ? { year: Number(year[0]), month } : { year: Number(year[0]) }
}

/**
 * Parse a LinkedIn date-range string into a structured DateRange.
 * Handles "Jan 2020 - Present · 4 yrs", "2016 - 2018", "2020", "May 2019 - Jun 2021",
 * and localized "present" tokens ("נוכחי", "Heute", …). The rule is
 * language-agnostic: an end side with a start year but NO parseable end date is
 * an ongoing role (isCurrent). Month names beyond English degrade to year-only;
 * the raw text is always kept.
 */
export function parseDateRange(raw: string): DateRange {
  const cleaned = cleanText(raw)
  const span = stripDuration(cleaned)
  const [startStr, endStr] = splitDateSpan(span)
  const start = startStr ? parseDatePart(startStr) : null
  const end = endStr != null ? parseDatePart(endStr) : null
  // An end token that exists but isn't a date (e.g. "Present"/"נוכחי") = ongoing.
  const isCurrent = start != null && endStr != null && end == null
  return { start, end, isCurrent, raw: cleaned || undefined }
}

/**
 * Heuristic: does a line read like a date range? It must carry a *plausible*
 * 4-digit year (1900–2099 — so prose like "Karma, 1500+ members" doesn't match),
 * be short (date lines are; prose isn't), and either have a range dash
 * (start–end / "start - Present") or be a bare date. This keeps a description
 * sentence that merely contains a year and a hyphen from being read as a date.
 */
export function looksLikeDateRange(line: string): boolean {
  const m = line.match(/\b(\d{4})\b/)
  if (!m) return false
  const year = Number(m[1])
  if (year < 1900 || year > 2099) return false
  if (line.length > 60) return false
  if (containsCodepoint(line, 0x2013) || containsCodepoint(line, 0x2014) || / - /.test(line)) return true
  return line.trim().split(/\s+/).length <= 3
}

/** Heuristic: a short, sentence-free line right after the date reads like a place. */
function looksLikeLocation(line: string): boolean {
  return line.length <= 70 && !/[.!?](\s|$)/.test(line)
}

/**
 * Heuristic: a description/prose line (vs a title/company header). Used to tell
 * `[desc, role-title, date]` (stay in this entry) from `[title, company, date]`
 * (a new entry) when segmenting — prose is long or ends in sentence punctuation.
 */
function isProse(line: string): boolean {
  return line.length > 45 || /[.!?]$/.test(line.trim())
}

/** A "…see more" expander row: a short line that is essentially just an ellipsis. */
function isSeeMoreExpander(line: string): boolean {
  return containsCodepoint(line, ELLIPSIS) && line.length <= 15
}

/**
 * A "total tenure" line that heads a grouped multi-role company — e.g.
 * "17 yrs 10 mos" / "17 שנים ו-10 חודשים". The discriminator vs a date line is:
 * it carries a number-then-word ("3 yrs"), but NO 4-digit year and no range.
 * Detected structurally (a digit run immediately followed by whitespace then a
 * letter) so it survives localization. Best-effort: a company literally named
 * like "800 Flowers" could false-match, but only in the company slot, which is rare.
 */
function looksLikeDurationLine(line: string): boolean {
  const t = line.trim()
  // A tenure leads with its number ("17 yrs…"); this rejects skills/“+N” lines
  // like "CDO, Data Architecture +2 skills" that merely contain "<n> <word>".
  if (!/^\d/.test(t)) return false
  if (/\b\d{4}\b/.test(t)) return false
  if (t.length > 40) return false
  return /\d\s+\p{L}/u.test(t)
}

/** Trailing "+N more roles/skills" marker (e.g. "+2"), pure noise for parsing. */
function isCountMarker(line: string): boolean {
  return /^\+?\d+$/.test(line.trim())
}

/**
 * Segment a flat experience/education card (section title, then each entry's
 * lines back-to-back) into one line-group per ENTRY, ready for
 * parseExperience/parseEducation. LinkedIn no longer marks entries with a stable
 * element; every entry has exactly one date line, so date lines anchor the walk.
 *
 * Two shapes exist and both are normalized to the same `[title, company, date,
 * location?, …desc]` order:
 *  - Ungrouped: `[title, company, date, location?, …desc]` — emitted as-is.
 *  - Grouped (one company, several stacked roles): `[company, totalDuration,
 *    location?, then N×(roleTitle, roleDate, …desc)]`. The duration line (a
 *    tenure with no year) marks the group; each nested role is re-emitted as a
 *    synthetic `[roleTitle, company, roleDate, location?, …desc]` so the entity
 *    parsers need no special case.
 *
 * Entries with no date line aren't segmented (rare; the Voyager backfill is the
 * real fix). Pure → unit-tested.
 */
export function segmentEntities(cardLines: string[]): string[][] {
  const lines = cardLines.map(cleanText).filter(Boolean)
  if (lines.length === 0) return []
  // Drop the leading localized section title ("Experience" / "ניסיון" / …).
  const body = lines.slice(1)
  const n = body.length

  const isDate = (i: number): boolean => i >= 0 && i < n && looksLikeDateRange(body[i])
  const isDur = (i: number): boolean => i >= 0 && i < n && looksLikeDurationLine(body[i])
  const isNoise = (i: number): boolean => i >= 0 && i < n && (isSeeMoreExpander(body[i]) || isCountMarker(body[i]))

  // Description/location lines after a date, up to the next entry's header. Only
  // a non-prose, non-noise line can START the next entry — so a description that
  // happens to be followed by a date (e.g. a grouped role's title two lines on)
  // isn't mistaken for a header.
  const collectTail = (start: number): { tail: string[]; end: number } => {
    const tail: string[] = []
    let j = start
    while (j < n) {
      if (isDate(j) || isDur(j)) break
      const header = !isProse(body[j]) && !isNoise(j)
      // Next grouped role: header line immediately followed by a date.
      if (header && isDate(j + 1)) break
      // Next group header: company line immediately followed by a duration.
      if (header && isDur(j + 1)) break
      // Next ungrouped entry: title, company, then a date.
      if (header && j + 2 < n && isDate(j + 2) && !isDate(j + 1)) break
      if (!isNoise(j)) tail.push(body[j])
      j++
    }
    return { tail, end: j }
  }

  const segments: string[][] = []
  let i = 0
  let groupCompany: string | null = null
  let groupLocation: string | null = null

  while (i < n) {
    if (isNoise(i)) {
      i++
      continue
    }

    // GROUP HEADER: company name + a no-year duration line (+ optional location).
    if (!isDate(i) && !isDur(i) && isDur(i + 1)) {
      groupCompany = body[i]
      groupLocation = null
      i += 2
      // A line that is NOT itself a role (a role is title→date) is the group's location.
      if (i < n && !isDate(i) && !isDate(i + 1)) {
        groupLocation = body[i]
        i += 1
      }
      continue
    }

    // GROUPED ROLE: title + date, company inherited from the active group header.
    if (groupCompany != null && !isDate(i) && isDate(i + 1)) {
      const { tail, end } = collectTail(i + 2)
      const loc = groupLocation ? [groupLocation] : []
      segments.push([body[i], groupCompany, body[i + 1], ...loc, ...tail])
      i = end
      continue
    }

    // UNGROUPED ENTRY: title + company + date (+ location/desc). Ends any group.
    if (!isDate(i) && !isDate(i + 1) && isDate(i + 2)) {
      groupCompany = null
      groupLocation = null
      const { tail, end } = collectTail(i + 3)
      segments.push([body[i], body[i + 1], body[i + 2], ...tail])
      i = end
      continue
    }

    // UNGROUPED ENTRY with no separate company line: title + date.
    if (!isDate(i) && isDate(i + 1)) {
      groupCompany = null
      groupLocation = null
      const { tail, end } = collectTail(i + 2)
      segments.push([body[i], body[i + 1], ...tail])
      i = end
      continue
    }

    i++
  }
  return segments
}

// ── Entity parsing ───────────────────────────────────────────────────────────

/**
 * LinkedIn duplicates visible text into an aria-hidden sibling, so innerText
 * often repeats each line twice in a row. Collapse consecutive duplicates.
 */
function dedupeConsecutive(lines: string[]): string[] {
  const out: string[] = []
  for (const l of lines) if (out[out.length - 1] !== l) out.push(l)
  return out
}

/**
 * Parse one experience entity's text lines. Expected (post-dedupe) shape:
 *   [ title, "Company · EmploymentType", "Jan 2020 - Present · 4 yrs", location?, ...description ]
 * Best-effort and tolerant: missing middle fields shift, not break. Grouped
 * multi-role companies (nested entities) aren't fully modeled yet — the most
 * common single-role shape is handled cleanly.
 */
export function parseExperience(rawLines: string[]): Experience | null {
  const lines = dedupeConsecutive(rawLines.map(cleanText).filter(Boolean))
  if (lines.length === 0) return null
  const title = lines[0]
  let i = 1
  let company: OrganizationRef = { name: '' }
  let employmentType: string | undefined
  if (lines[i] != null && !looksLikeDateRange(lines[i])) {
    const [name, type] = splitAtBullet(lines[i])
    company = { name }
    employmentType = type
    i++
  }
  let dateRange: DateRange = { start: null, end: null, isCurrent: false }
  if (lines[i] != null && looksLikeDateRange(lines[i])) {
    dateRange = parseDateRange(lines[i])
    i++
  }
  let location: string | undefined
  if (lines[i] != null && !looksLikeDateRange(lines[i]) && looksLikeLocation(lines[i])) {
    location = lines[i]
    i++
  }
  const description = lines.slice(i).filter((l) => !isSeeMoreExpander(l)).join('\n') || undefined
  if (!title && !company.name) return null
  return { title, company, employmentType, location, dateRange, description }
}

/**
 * Parse one education entity's text lines. Expected (post-dedupe) shape:
 *   [ "School Name", "Degree, Field of study", "2016 - 2018", ...description ]
 */
export function parseEducation(rawLines: string[]): Education | null {
  const lines = dedupeConsecutive(rawLines.map(cleanText).filter(Boolean))
  if (lines.length === 0) return null
  const school: OrganizationRef = { name: lines[0] }
  let i = 1
  let degree: string | undefined
  let fieldOfStudy: string | undefined
  if (lines[i] != null && !looksLikeDateRange(lines[i])) {
    const comma = lines[i].indexOf(',')
    if (comma >= 0) {
      degree = lines[i].slice(0, comma).trim()
      fieldOfStudy = lines[i].slice(comma + 1).trim() || undefined
    } else {
      degree = lines[i]
    }
    i++
  }
  let dateRange: DateRange = { start: null, end: null, isCurrent: false }
  if (lines[i] != null && looksLikeDateRange(lines[i])) {
    dateRange = parseDateRange(lines[i])
    i++
  }
  const description = lines.slice(i).filter((l) => !isSeeMoreExpander(l)).join('\n') || undefined
  if (!school.name) return null
  return { school, degree, fieldOfStudy, dateRange, description }
}

// ── Top-card / about parsing ─────────────────────────────────────────────────

// A degree badge / separator is SHORT and contains a bullet glyph. We check for
// a bullet anywhere in a short line (not just position 0) so a stray leading
// invisible char can't hide it. Real headlines/locations are longer or bulletless.
export function isDegreeOrSeparator(line: string): boolean {
  if (line.length === 0 || line.length > 14) return false
  for (const ch of line) {
    if (isBullet(ch.codePointAt(0) ?? 0)) return true
  }
  return false
}

/**
 * The connection-degree number from a top-card badge ("1st"/"2nd"/"3rd", possibly
 * bulleted like "· 1st"). Scans the short lines after the name. Undefined for self,
 * out-of-network, or a localized badge we can't read as a digit (English-only — a
 * best-effort signal, not a guarantee). Bounded length + the ordinal suffix keep
 * it from matching a number inside a real headline.
 */
export function degreeFromTopCard(lines: string[]): number | undefined {
  for (const line of lines) {
    if (line.length > 20) continue
    const m = line.match(/(?:^|[^\d])([123])(?:st|nd|rd)\b/i)
    if (m) return Number(m[1])
  }
  return undefined
}

/**
 * The about-card innerText leads with the localized section title ("About" /
 * "על אודות") and may trail with a "…see more" expander. Drop both, keep the
 * body. Language-agnostic: the title is the first line; the expander is a short
 * trailing line containing an ellipsis.
 */
function parseAbout(aboutLines: string[]): string {
  const cleaned = aboutLines.map(cleanText).filter(Boolean)
  if (cleaned.length <= 1) return ''
  const body = cleaned.slice(1)
  const last = body[body.length - 1]
  if (last && containsCodepoint(last, ELLIPSIS) && last.length <= 15) body.pop()
  return body.join('\n')
}

/**
 * Parse a RawProfile into a structured Profile. Top card → name/headline/
 * location; about card → about; experience/education cards → the deep sections.
 * Fields the source didn't provide are left undefined (or empty arrays).
 */
export function parseProfile(raw: RawProfile): Profile {
  const lines = raw.topCardLines.map(cleanText).filter(Boolean)
  const name = lines[0] ?? ''
  // After the name, other people's profiles include a connection-degree badge
  // ("· 3rd" / "· שלישית") and bullet separators. Drop those; the first two
  // remaining lines are the headline and location.
  const afterName = lines.slice(1)
  const rest = afterName.filter((l) => !isDegreeOrSeparator(l))
  const connectionDegree = degreeFromTopCard(afterName)

  const experience = segmentEntities(raw.experienceCardLines ?? [])
    .map(parseExperience)
    .filter((e): e is Experience => e !== null)
  const education = segmentEntities(raw.educationCardLines ?? [])
    .map(parseEducation)
    .filter((e): e is Education => e !== null)

  const about = parseAbout(raw.aboutLines)
  const current = experience.find((e) => e.dateRange.isCurrent) ?? experience[0]

  return {
    url: canonicalProfileUrl(raw.url),
    name,
    slug: deriveSlug(raw.url),
    headline: rest[0] || undefined,
    location: rest[1] || undefined,
    connectionDegree,
    imageUrl: raw.imageUrl,
    about: about || undefined,
    currentCompany: current?.company.name ? current.company : undefined,
    experience,
    education
  }
}
