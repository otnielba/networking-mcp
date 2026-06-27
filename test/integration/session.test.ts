import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchSession, isLoggedIn, type SessionHandle } from '../../src/browser/session'
import { attachVoyager, type VoyagerEvent } from '../../src/browser/voyager'
import { classifyUrl } from '../../src/browser/state'

// Opt-in: launches a real headed Chrome. Run with `pnpm test:browser`.
const RUN = Boolean(process.env.RUN_BROWSER_TESTS)

describe.skipIf(!RUN)('browser session (headed Chrome smoke)', () => {
  let dir: string
  let handle: SessionHandle | undefined
  const voyagerEvents: VoyagerEvent[] = []

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'lmcp-profile-'))
  })

  afterAll(async () => {
    await handle?.context.close().catch(() => {})
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it('launches a persistent context with the real Chrome and navigates', async () => {
    handle = await launchSession(dir)
    attachVoyager(handle.page, (evt) => voyagerEvents.push(evt))
    await handle.page.goto('https://example.com/', { waitUntil: 'domcontentloaded' })
    expect(await handle.page.title()).toContain('Example')
  }, 60_000)

  it('reports not-logged-in for a fresh profile', async () => {
    expect(handle).toBeDefined()
    expect(await isLoggedIn(handle!.context)).toBe(false)
  })

  it('captures no Voyager responses on a non-LinkedIn page', () => {
    expect(voyagerEvents).toHaveLength(0)
    expect(classifyUrl('https://example.com/')).toBe('UNKNOWN')
  })
})
