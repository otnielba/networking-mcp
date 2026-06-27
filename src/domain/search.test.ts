import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseSearchResults, dedupeProfiles } from './search'
import type { ProfileRef } from './profile'

/**
 * Build a people-search results document from synthetic flight rows — the same
 * `__como_rehydration__` mechanism the real page uses, with NO real personal data
 * (so it's committed and runs in CI). Mirrors the captured structure: one cluster
 * row carrying `memberProfileIds` + result entities, each a node whose
 * NavigateToUrl prop binds the profile slug and whose children are the name,
 * degree badge, headline, location, then interleaved mutual-connection names.
 */
function buildSearchHtml(rows: Array<[string, unknown]>): string {
  const stream = rows.map(([id, v]) => `${id}:${JSON.stringify(v)}`).join('\n')
  const payload = `window.__como_rehydration__ = ${JSON.stringify([stream])}`
  return `<!doctype html><html><body><script id="rehydrate-data">${payload}</script></body></html>`
}

/** A node that wires a profile slug (via NavigateToUrl) onto its children. */
const linked = (slug: string, children: unknown[]): unknown => [
  '$',
  'div',
  null,
  { onTap: { $type: 'proto.sdui.actions.core.NavigateToUrl', url: `https://www.linkedin.com/in/${slug}/` }, children }
]

/** A vector-image avatar payload (rootUrl + renditions), as LinkedIn encodes it. */
const avatar = (slug: string): unknown => ({
  rootUrl: `https://media.licdn.com/dms/image/v2/${slug}/profile-displayphoto-`,
  imageRenditions: [
    { width: 100, height: 100, suffixUrl: 'scale_100_100/x/0/1?e=1&v=beta&t=a' },
    { width: 400, height: 400, suffixUrl: 'scale_400_400/x/0/1?e=1&v=beta&t=b' },
    { width: 800, height: 800, suffixUrl: 'scale_800_800/x/0/1?e=1&v=beta&t=c' }
  ]
})
const BADGE2 = '• 2nd' // "• 2nd"
const BADGE1 = '• 1st'

describe('parseSearchResults — synthetic flight (committed)', () => {
  const result1 = linked('jane-doe', [
    avatar('jane-doe'),
    'Jane Doe',
    BADGE2,
    'Founder & CEO at Acme AI',
    'Tel Aviv, Israel',
    // mutual-connections block: each mutual carries its OWN slug + avatar
    linked('mike-mutual', [avatar('mike-mutual'), 'Mike Mutual']),
    'and 1 other mutual connection'
  ])
  const result2 = linked('john-smith', [avatar('john-smith'), 'John Smith', BADGE1, 'Investor at VC Partners', 'London, UK'])
  const cluster = [
    '$',
    'div',
    null,
    {
      paginationPageKey: 'search_srp_people',
      memberProfileIds: ['ACoAAAAA0001', 'ACoAAAAA0002'],
      children: [result1, result2]
    }
  ]
  const html = buildSearchHtml([['0', ['$', 'div', null, { children: ['Footer'] }]], ['40', cluster]])
  const results = parseSearchResults(html)

  it('extracts one ProfileRef per result, in order', () => {
    expect(results.map((r) => r.name)).toEqual(['Jane Doe', 'John Smith'])
  })

  it('binds each result to its own slug + url', () => {
    expect(results[0].slug).toBe('jane-doe')
    expect(results[0].url).toBe('https://www.linkedin.com/in/jane-doe/')
    expect(results[1].slug).toBe('john-smith')
  })

  it('binds each result to its own avatar (largest ≤400px), not a mutual photo', () => {
    // jane's avatar uses jane's rootUrl, and the 400px rendition is chosen.
    expect(results[0].imageUrl).toBe(
      'https://media.licdn.com/dms/image/v2/jane-doe/profile-displayphoto-scale_400_400/x/0/1?e=1&v=beta&t=b'
    )
    expect(results[1].imageUrl).toContain('/john-smith/profile-displayphoto-scale_400_400/')
    // Mike Mutual's avatar must not leak onto Jane.
    expect(results[0].imageUrl).not.toContain('mike-mutual')
  })

  it('reads headline, location, and connection degree', () => {
    expect(results[0].headline).toBe('Founder & CEO at Acme AI')
    expect(results[0].location).toBe('Tel Aviv, Israel')
    expect(results[0].connectionDegree).toBe(2)
    expect(results[1].connectionDegree).toBe(1)
  })

  it('pairs authoritative member URNs by order', () => {
    expect(results[0].urn).toBe('ACoAAAAA0001')
    expect(results[1].urn).toBe('ACoAAAAA0002')
  })

  it('does not pick up mutual-connection names as results', () => {
    expect(results.map((r) => r.name)).not.toContain('Mike Mutual')
  })

  it('returns [] for a document with no flight payload', () => {
    expect(parseSearchResults('<html><body>nope</body></html>')).toEqual([])
  })
})

describe('dedupeProfiles', () => {
  const ref = (over: Partial<ProfileRef>): ProfileRef => ({ url: 'u', name: 'n', ...over })

  it('drops repeats by urn, keeping first-seen rank order', () => {
    const out = dedupeProfiles([
      ref({ name: 'A', urn: 'ACoA1' }),
      ref({ name: 'B', urn: 'ACoA2' }),
      ref({ name: 'A again', urn: 'ACoA1' })
    ])
    expect(out.map((r) => r.name)).toEqual(['A', 'B'])
  })

  it('falls back to slug then url when urn is absent', () => {
    const out = dedupeProfiles([
      ref({ name: 'A', slug: 'a', url: 'x' }),
      ref({ name: 'A dup', slug: 'a', url: 'y' }),
      ref({ name: 'C', url: 'z' }),
      ref({ name: 'C dup', url: 'z' })
    ])
    expect(out.map((r) => r.name)).toEqual(['A', 'C'])
  })
})

/**
 * Optional regression against a REAL capture (gitignored — other people's data).
 * Runs only when the local fixture is present; skipped in CI / fresh clones.
 */
const realFixture = join(__dirname, '../../fixtures/search/people-founder-ai-infra-2026-06-26.html')
describe.skipIf(!existsSync(realFixture))('parseSearchResults — real capture (local only)', () => {
  const results = parseSearchResults(readFileSync(realFixture, 'utf8'))

  it('extracts a full page of 10 results, each with a unique slug', () => {
    expect(results.length).toBe(10)
    expect(new Set(results.map((r) => r.slug)).size).toBe(10)
  })

  it('reads the first result correctly', () => {
    expect(results[0].name).toBe('Dmitry Melnikov')
    expect(results[0].slug).toBe('dmitrymelnikov')
    expect(results[0].location).toBe('Netanya, Center District, Israel')
    expect(results[0].urn).toBe('ACoAAAGqV2YBDUZc7J5Wl1ytPNXyLxWjkNA4wPM')
    expect(results[0].imageUrl).toMatch(/^https:\/\/media\.licdn\.com\/.*profile-displayphoto/)
  })

  it('populates an avatar URL for most results', () => {
    const withImg = results.filter((r) => r.imageUrl).length
    expect(withImg).toBeGreaterThanOrEqual(8)
  })

  it('does not bleed mutual-connection names into results', () => {
    const names = results.map((r) => r.name)
    expect(names).not.toContain('Ronen Engler')
    expect(names).not.toContain('Noa Franko-Ohana')
  })
})
