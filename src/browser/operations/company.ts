import type { Page } from 'playwright-core'
import { classifyUrl, type PageState } from '../state'
import { LINKEDIN_FEED } from '../session'

const LINKEDIN = 'https://www.linkedin.com'

/**
 * Resolve a user-supplied target to a company `universalName` (the vanity slug in
 * /company/<slug>/). Accepts a full company URL, a `/company/<slug>` path, or a
 * bare slug. Pure — unit-tested. (Numeric company-id URLs aren't universalNames;
 * resolving those is a future enhancement.)
 */
export function resolveCompanyUniversalName(target: string): string {
  const t = target.trim()
  const fromUrl = t.match(/\/company\/([^/?#]+)/i)?.[1]
  const raw = fromUrl ?? t.replace(/^\/?(company\/)?/i, '').replace(/\/+$/, '')
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

/** Canonical company page URL for a target. */
export function companyUrl(target: string): string {
  return `${LINKEDIN}/company/${encodeURIComponent(resolveCompanyUniversalName(target))}/`
}

/** The decorated Voyager REST URL that returns the full company by universalName. */
function companyVoyagerUrl(universalName: string): string {
  const params = new URLSearchParams({ q: 'universalName', universalName })
  return `${LINKEDIN}/voyager/api/organization/companies?${params.toString()}`
}

const VOYAGER_HEADERS = {
  accept: 'application/vnd.linkedin.normalized+json+2.1',
  'x-restli-protocol-version': '2.0.0',
  'x-li-lang': 'en_US'
}

export interface CompanyFetchResult {
  state: PageState
  /** HTTP status of the Voyager call (0 if it never ran). 404 = no such company. */
  status: number
  /** Raw normalized-JSON body of the company entity, or null on a non-200. */
  json: string | null
}

/**
 * Fetch a company's decorated Voyager record. Unlike profiles/search (RSC), the
 * company surface exposes a clean Voyager JSON entity — but the call needs a CSRF
 * token, and LinkedIn only mints the `JSESSIONID` cookie after a real page load.
 * So we:
 *   1. Navigate to the company page (primes JSESSIONID + classifies the state —
 *      a checkpoint/login redirect surfaces here, not as empty data).
 *   2. Read the JSESSIONID cookie → `csrf-token` header.
 *   3. Call the decorated REST endpoint and return its raw JSON.
 *
 * See docs/research/company-surface-investigation.md. A non-AUTHENTICATED page
 * short-circuits (the caller hands off to the human); a `404` is surfaced as a
 * real "no such company" outcome rather than an error.
 */
export async function fetchCompany(page: Page, target: string): Promise<CompanyFetchResult> {
  const universalName = resolveCompanyUniversalName(target)

  // (1) Prime JSESSIONID + classify. The company page is the natural prime (it's
  // the human-equivalent action); a redirect to login/checkpoint lands on a
  // non-authenticated URL the state machine catches.
  await page.goto(companyUrl(target), { waitUntil: 'domcontentloaded' })
  const state = classifyUrl(page.url())
  if (state !== 'AUTHENTICATED') return { state, status: 0, json: null }

  // (2) CSRF token = the JSESSIONID cookie value (quotes stripped).
  const cookies = await page.context().cookies()
  const csrf = (cookies.find((c) => c.name === 'JSESSIONID')?.value ?? '').replace(/"/g, '')

  // (3) Decorated REST call. Falls back to a feed prime if the company-page nav
  // somehow didn't set JSESSIONID (rare), then retries once.
  const get = (token: string): Promise<{ status: number; body: string | null }> =>
    page
      .context()
      .request.get(companyVoyagerUrl(universalName), { headers: { ...VOYAGER_HEADERS, 'csrf-token': token } })
      .then(async (res) => ({ status: res.status(), body: res.ok() ? await res.text() : null }))
      .catch(() => ({ status: 0, body: null }))

  let csrfToken = csrf
  let res = await get(csrfToken)
  if (res.status === 403 && !csrfToken) {
    await page.goto(LINKEDIN_FEED, { waitUntil: 'domcontentloaded' }).catch(() => {})
    const primed = await page.context().cookies()
    csrfToken = (primed.find((c) => c.name === 'JSESSIONID')?.value ?? '').replace(/"/g, '')
    if (csrfToken) res = await get(csrfToken)
  }

  return { state, status: res.status, json: res.body }
}
