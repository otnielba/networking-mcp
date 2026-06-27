import { describe, expect, it } from 'vitest'
import type { BrowserContext, Page } from 'playwright-core'
import { isLoggedIn, LINKEDIN_ORIGIN, openTargetNetwork } from './session'

describe('isLoggedIn', () => {
  it('requires a non-empty LinkedIn li_at cookie', async () => {
    const context = {
      cookies: async (origin: string) => {
        expect(origin).toBe(LINKEDIN_ORIGIN)
        return [{ name: 'li_at', value: 'session' }]
      }
    } as unknown as BrowserContext

    await expect(isLoggedIn(context)).resolves.toBe(true)
  })

  it('treats missing or empty li_at cookies as logged out', async () => {
    const missing = { cookies: async () => [{ name: 'lidc', value: 'x' }] } as unknown as BrowserContext
    const empty = { cookies: async () => [{ name: 'li_at', value: '' }] } as unknown as BrowserContext

    await expect(isLoggedIn(missing)).resolves.toBe(false)
    await expect(isLoggedIn(empty)).resolves.toBe(false)
  })
})

describe('openTargetNetwork', () => {
  it('navigates to the feed and classifies the landed page', async () => {
    let navigatedTo = ''
    const page = {
      goto: async (url: string) => {
        navigatedTo = url
      },
      url: () => 'https://www.linkedin.com/login?session_redirect=%2Ffeed%2F'
    } as unknown as Page

    await expect(openTargetNetwork(page)).resolves.toBe('LOGGED_OUT')
    expect(navigatedTo).toBe('https://www.linkedin.com/feed/')
  })
})
