import { chromium } from 'playwright-core'
import type { BrowserContext, Page } from 'playwright-core'
import { classifyUrl, type PageState } from './state'

/**
 * Persistent browser session (S1). The user logs into LinkedIn ONCE in a real,
 * headed Chrome window; the profile persists to `userDataDir` on disk and every
 * later launch is already authenticated. We never touch cookies or ask the user
 * to export anything. See ARCHITECTURE.md §2.1.
 *
 * Browser-layer primitives only — no Electron, no business logic.
 */
export const LINKEDIN_ORIGIN = 'https://www.linkedin.com'
export const LINKEDIN_FEED = `${LINKEDIN_ORIGIN}/feed/`
export const LINKEDIN_LOGIN = `${LINKEDIN_ORIGIN}/login`

export interface SessionHandle {
  context: BrowserContext
  page: Page
}

/**
 * Launch (or re-open) the persistent context. Uses a DEDICATED automation
 * profile dir — never the user's everyday Chrome profile (recent Chrome refuses
 * to be automated against the default profile). Headed + real Chrome + the
 * automation-controlled flag disabled is the lowest-detection configuration.
 */
export async function launchSession(userDataDir: string): Promise<SessionHandle> {
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    channel: 'chrome',
    viewport: null,
    // Keep Chrome's own sandbox on (Playwright disables it by default, which
    // both shows an "unsupported flag --no-sandbox" banner and weakens security).
    chromiumSandbox: true,
    // Drop Playwright's default --enable-automation: it shows the "controlled by
    // automated software" infobar and is a well-known bot-detection signal.
    ignoreDefaultArgs: ['--enable-automation'],
    args: [
      '--disable-blink-features=AutomationControlled',
      // Keep the headed window (anti-detection, §2.1) but small and parked in the
      // top-left corner so it stays out of the way. Reads are RSC-first raw
      // fetches; the visible window is only really needed for login + writes.
      '--window-size=1000,750',
      '--window-position=40,40',
      // Don't throttle a background/occluded window's rendering + timers. The
      // feed and messaging reads render and scroll the page; if the user clicks
      // away (or we later minimize the fetch window), Chrome would otherwise
      // stall rAF/timers and the scroll-pagination would stop. (ROADMAP tech-debt.)
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling'
    ]
  })
  const page = context.pages()[0] ?? (await context.newPage())
  return { context, page }
}

/** Authenticated iff a non-empty `li_at` cookie is present for linkedin.com. */
export async function isLoggedIn(context: BrowserContext): Promise<boolean> {
  const cookies = await context.cookies(LINKEDIN_ORIGIN)
  return cookies.some((c) => c.name === 'li_at' && c.value.length > 0)
}

/**
 * Navigate to LinkedIn and report the resulting page state. If the session is
 * live this lands on the feed (AUTHENTICATED); otherwise LinkedIn redirects to
 * login/authwall, which the state machine reports so the caller can prompt the
 * human to log in.
 */
export async function openTargetNetwork(page: Page): Promise<PageState> {
  await page.goto(LINKEDIN_FEED, { waitUntil: 'domcontentloaded' })
  return classifyUrl(page.url())
}
