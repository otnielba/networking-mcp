import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseCompanySearchResults, dedupeCompanies } from './company-search'
import type { CompanyRef } from './company'

/**
 * Build a company-search results document from synthetic flight rows — the same
 * `__como_rehydration__` mechanism the real page uses, with NO real data (so it's
 * committed and runs in CI). Mirrors the captured structure: one cluster row
 * carrying `companyId`s + result entities, each a node whose NavigateToUrl prop
 * binds the company handle and whose children are the DOUBLED name (visible +
 * aria-hidden echo), industry, location, then description fragments + followers.
 */
function buildSearchHtml(rows: Array<[string, unknown]>): string {
  const stream = rows.map(([id, v]) => `${id}:${JSON.stringify(v)}`).join('\n')
  const payload = `window.__como_rehydration__ = ${JSON.stringify([stream])}`
  return `<!doctype html><html><body><script id="rehydrate-data">${payload}</script></body></html>`
}

/** A node that wires a company handle (via NavigateToUrl) onto its children. */
const linked = (slug: string, children: unknown[]): unknown => [
  '$',
  'div',
  null,
  { onTap: { $type: 'proto.sdui.actions.core.NavigateToUrl', url: `https://www.linkedin.com/company/${slug}/` }, children }
]

/** One company result: doubled name + the trailing fields. `companyId` rides in
 * the result wrapper's tracking props (as the real SDUI encodes it). */
const result = (slug: string, name: string, id: string, rest: unknown[]): unknown => [
  '$',
  'div',
  null,
  { viewName: 'companies-search-result', companyId: id, children: [linked(slug, [name, name, ...rest])] }
]

describe('parseCompanySearchResults — synthetic flight (committed)', () => {
  const cluster = [
    '$',
    'div',
    null,
    {
      paginationPageKey: 'search_srp_companies',
      children: [
        result('acme-ai', 'Acme AI', '104401480', ['Software Development', 'Tel Aviv, Israel', 'We build AI infra...', '2K followers', 'Visit website']),
        result('globex-cloud', 'Globex Cloud', '71228167', ['IT Services', 'London, UK', '3K followers'])
      ]
    }
  ]
  const html = buildSearchHtml([['0', ['$', 'div', null, { children: ['Footer'] }]], ['40', cluster]])
  const results = parseCompanySearchResults(html)

  it('extracts one CompanyRef per result, in order', () => {
    expect(results.map((r) => r.name)).toEqual(['Acme AI', 'Globex Cloud'])
  })

  it('binds each result to its own handle + canonical url', () => {
    expect(results[0].universalName).toBe('acme-ai')
    expect(results[0].url).toBe('https://www.linkedin.com/company/acme-ai/')
    expect(results[1].universalName).toBe('globex-cloud')
  })

  it('pairs authoritative company ids by order (urn)', () => {
    expect(results[0].urn).toBe('104401480')
    expect(results[1].urn).toBe('71228167')
  })

  it('does not treat non-doubled lines (industry/location) as results', () => {
    const names = results.map((r) => r.name)
    expect(names).not.toContain('Software Development')
    expect(names).not.toContain('Tel Aviv, Israel')
  })

  it('falls back to a by-id url for a slug-less (showcase) result', () => {
    const showcase = [
      '$',
      'div',
      null,
      {
        children: [
          ['$', 'div', null, { viewName: 'companies-search-result', companyId: '107673920', children: ['Showcase Page', 'Showcase Page', 'Education', '231 followers'] }]
        ]
      }
    ]
    const h = buildSearchHtml([['40', showcase]])
    const r = parseCompanySearchResults(h)
    expect(r).toHaveLength(1)
    expect(r[0].name).toBe('Showcase Page')
    expect(r[0].universalName).toBeUndefined()
    expect(r[0].urn).toBe('107673920')
    expect(r[0].url).toBe('https://www.linkedin.com/company/107673920/')
  })

  it('returns [] for a document with no flight payload', () => {
    expect(parseCompanySearchResults('<html><body>nope</body></html>')).toEqual([])
  })
})

/**
 * Optional regression against a REAL capture (gitignored — fetched live data).
 * Runs only when the local fixture is present; skipped in CI / fresh clones.
 */
const realFixture = join(__dirname, '../../fixtures/search/companies-ai-infrastructure-2026-06-26.html')
describe.skipIf(!existsSync(realFixture))('parseCompanySearchResults — real capture (local only)', () => {
  const results = parseCompanySearchResults(readFileSync(realFixture, 'utf8'))

  it('extracts a full page of 10 results, each with a company id', () => {
    expect(results.length).toBe(10)
    expect(results.every((r) => r.urn)).toBe(true)
  })

  it('reads the first result correctly', () => {
    expect(results[0].name).toBe('AI Infrastructure Partners')
    expect(results[0].universalName).toBe('ai-infrastructure')
    expect(results[0].urn).toBe('104401480')
    expect(results[0].url).toBe('https://www.linkedin.com/company/ai-infrastructure/')
  })

  it('handles the slug-less showcase result via its company id', () => {
    const showcase = results.find((r) => r.name === 'AI Infrastructure Engineering')
    expect(showcase?.urn).toBe('107673920')
    expect(showcase?.url).toBe('https://www.linkedin.com/company/107673920/')
  })
})

describe('dedupeCompanies', () => {
  const ref = (over: Partial<CompanyRef>): CompanyRef => ({ url: 'u', name: 'n', ...over })

  it('drops repeats by urn, keeping first-seen rank order', () => {
    const out = dedupeCompanies([
      ref({ name: 'A', urn: '1' }),
      ref({ name: 'B', urn: '2' }),
      ref({ name: 'A again', urn: '1' })
    ])
    expect(out.map((r) => r.name)).toEqual(['A', 'B'])
  })

  it('falls back to universalName then url when urn is absent', () => {
    const out = dedupeCompanies([
      ref({ name: 'A', universalName: 'a', url: 'x' }),
      ref({ name: 'A dup', universalName: 'a', url: 'y' }),
      ref({ name: 'C', url: 'z' }),
      ref({ name: 'C dup', url: 'z' })
    ])
    expect(out.map((r) => r.name)).toEqual(['A', 'C'])
  })
})
