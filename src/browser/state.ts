/**
 * Page state machine — the single most important error-handling primitive.
 * Every navigation is classified BEFORE we extract or act, so we never scrape a
 * checkpoint/login page as if it were content (which would silently return empty
 * data). See ARCHITECTURE.md §2.3.
 *
 * This module covers the URL-derivable states (pure, unit-tested). DOM-text
 * states (RATE_WARNING, CONSENT_BANNER, INTERSTITIAL) are layered on in a later
 * milestone via a richer classifier that also inspects the page.
 */
export type PageState =
  | 'AUTHENTICATED' // a normal logged-in surface — proceed
  | 'CHECKPOINT' // 2FA / CAPTCHA / device challenge — hand to the human
  | 'LOGGED_OUT' // login page — session is gone
  | 'AUTHWALL' // guest wall — treat as logged out
  | 'UNKNOWN' // unrecognized — fail loud, do not assume "no data"

/** Authenticated surfaces, matched by URL path prefix. */
const AUTHENTICATED_PREFIXES = [
  '/feed',
  '/in/',
  '/search',
  '/messaging',
  '/mynetwork',
  '/notifications',
  '/company',
  '/school',
  '/jobs',
  '/groups',
  '/posts',
  '/today',
  '/learning'
]

/**
 * Classify a page by its URL alone. Checks the path PREFIX and ignores the query
 * string (a `?session_redirect=%2Ffeed%2F` must not be mistaken for the feed).
 * Order matters: checkpoint and auth states are checked before authenticated.
 */
export function classifyUrl(rawUrl: string): PageState {
  let path: string
  try {
    path = new URL(rawUrl).pathname.toLowerCase()
  } catch {
    return 'UNKNOWN'
  }

  if (path.startsWith('/checkpoint')) return 'CHECKPOINT'
  if (path.startsWith('/login') || path.startsWith('/uas/login') || path.startsWith('/uas/consumer')) {
    return 'LOGGED_OUT'
  }
  if (path.startsWith('/authwall') || path.startsWith('/signup')) return 'AUTHWALL'

  if (AUTHENTICATED_PREFIXES.some((prefix) => path === prefix || path.startsWith(prefix))) {
    return 'AUTHENTICATED'
  }

  return 'UNKNOWN'
}

/** Whether a state means the human must intervene before automation continues. */
export function needsHuman(state: PageState): boolean {
  return state === 'CHECKPOINT' || state === 'LOGGED_OUT' || state === 'AUTHWALL'
}
