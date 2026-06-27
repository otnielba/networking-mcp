import { describe, it, expect, vi } from 'vitest'
import type { Page } from 'playwright-core'
import { buildPeopleSearchUrl, fetchPeopleSearchPaged } from './search'

describe('buildPeopleSearchUrl', () => {
  it('encodes keywords and the people origin', () => {
    const url = new URL(buildPeopleSearchUrl('founder AI infrastructure'))
    expect(url.pathname).toBe('/search/results/people/')
    expect(url.searchParams.get('keywords')).toBe('founder AI infrastructure')
    expect(url.searchParams.get('origin')).toBe('FACETED_SEARCH')
    expect(url.searchParams.has('network')).toBe(false)
  })

  it('maps connection degrees to network facet tokens', () => {
    const url = new URL(buildPeopleSearchUrl('vc', { network: [2, 3] }))
    expect(url.searchParams.get('network')).toBe('["S","O"]')
  })

  it('maps 1st-degree and dedupes/ignores unknown degrees', () => {
    const url = new URL(buildPeopleSearchUrl('vc', { network: [1, 1, 9] }))
    expect(url.searchParams.get('network')).toBe('["F"]')
  })

  it('trims surrounding whitespace from keywords', () => {
    const url = new URL(buildPeopleSearchUrl('  recruiter  '))
    expect(url.searchParams.get('keywords')).toBe('recruiter')
  })

  it('wraps keyword facets (firstName/lastName/title) in literal quotes', () => {
    const url = new URL(buildPeopleSearchUrl('data analyst', { firstName: 'Shimi', lastName: 'Cohen', title: 'data analyst' }))
    expect(url.searchParams.get('firstName')).toBe('"Shimi"')
    expect(url.searchParams.get('lastName')).toBe('"Cohen"')
    expect(url.searchParams.get('title')).toBe('"data analyst"')
  })

  it('serializes id facets (geoUrn/currentCompany/pastCompany) as JSON arrays', () => {
    const url = new URL(buildPeopleSearchUrl('data analyst', { geoUrn: ['101620260'], currentCompany: ['97250'], pastCompany: ['1337', '1337'] }))
    expect(url.searchParams.get('geoUrn')).toBe('["101620260"]')
    expect(url.searchParams.get('currentCompany')).toBe('["97250"]')
    expect(url.searchParams.get('pastCompany')).toBe('["1337"]') // deduped
  })

  it('serializes the connectionOf facet (mutual connections) as a JSON array', () => {
    const url = new URL(
      buildPeopleSearchUrl('', { network: [1], connectionOf: ['ACoAAAS-L14BQGfpa3nNwyqvBUlyLEuMkkymru8'] })
    )
    expect(url.searchParams.get('network')).toBe('["F"]')
    expect(url.searchParams.get('connectionOf')).toBe('["ACoAAAS-L14BQGfpa3nNwyqvBUlyLEuMkkymru8"]')
  })

  it('omits facet params that are empty or absent', () => {
    const url = new URL(buildPeopleSearchUrl('data analyst', { firstName: '  ', geoUrn: [] }))
    expect(url.searchParams.has('firstName')).toBe(false)
    expect(url.searchParams.has('geoUrn')).toBe(false)
  })

  it('omits the page param for page 1 (or no page) — page-1 URLs stay identical', () => {
    expect(new URL(buildPeopleSearchUrl('vc')).searchParams.has('page')).toBe(false)
    expect(new URL(buildPeopleSearchUrl('vc', { page: 1 })).searchParams.has('page')).toBe(false)
  })

  it('appends &page=N for later pages', () => {
    expect(new URL(buildPeopleSearchUrl('vc', { page: 3 })).searchParams.get('page')).toBe('3')
  })

  it('supports MULTIPLE values per id facet (any-of)', () => {
    const url = new URL(
      buildPeopleSearchUrl('engineer', {
        geoUrn: ['101620260', '103644278'],
        currentCompany: ['1441', '1035'],
        pastCompany: ['97250', '1337']
      })
    )
    expect(url.searchParams.get('geoUrn')).toBe('["101620260","103644278"]')
    expect(url.searchParams.get('currentCompany')).toBe('["1441","1035"]')
    expect(url.searchParams.get('pastCompany')).toBe('["97250","1337"]')
  })
})

/**
 * Build a minimal people-search results document carrying one result (a degree
 * badge anchors each ProfileRef — see domain/search.ts). `slug` distinct per
 * page lets the paginator tell pages apart; a null slug yields a zero-result
 * (but valid) page.
 */
function searchHtml(slug: string | null): string {
  const children = slug
    ? [['$', 'div', null, { onTap: { url: `https://www.linkedin.com/in/${slug}/` }, children: [slug, '• 2nd', 'Headline'] }]]
    : ['Footer']
  const cluster = ['$', 'div', null, { memberProfileIds: slug ? [`ACoA_${slug}`] : [], children }]
  const stream = `40:${JSON.stringify(cluster)}`
  const payload = `window.__como_rehydration__ = ${JSON.stringify([stream])}`
  return `<!doctype html><html><body><script id="rehydrate-data">${payload}</script></body></html>`
}

/**
 * A fake Page whose `context().request.get` serves a results document per
 * requested `page` number, driven by a `slugForPage` map. A missing entry means
 * a non-200 (null html); `loginAtPage` simulates a mid-run redirect to /login.
 */
function pagedPage(opts: { slugForPage: Record<number, string | null>; loginAtPage?: number }): {
  page: Page
  waits: () => number
  gets: () => string[]
} {
  const state = { waits: 0, gets: [] as string[] }
  const get = vi.fn(async (url: string) => {
    state.gets.push(url)
    const n = Number(new URL(url).searchParams.get('page') ?? '1')
    if (opts.loginAtPage && n === opts.loginAtPage) {
      return { url: () => 'https://www.linkedin.com/login', ok: () => true, text: async () => '<html></html>' }
    }
    if (!(n in opts.slugForPage)) {
      return { url: () => url, ok: () => false, text: async () => '' }
    }
    return { url: () => url, ok: () => true, text: async () => searchHtml(opts.slugForPage[n]) }
  })
  const page = {
    context: () => ({ request: { get } }),
    waitForTimeout: async () => {
      state.waits++
    }
  } as unknown as Page
  return { page, waits: () => state.waits, gets: () => state.gets }
}

describe('fetchPeopleSearchPaged', () => {
  it('fetches consecutive pages up to maxPages and returns each html', async () => {
    const { page } = pagedPage({ slugForPage: { 1: 'a', 2: 'b', 3: 'c' } })
    const res = await fetchPeopleSearchPaged(page, 'eng', {}, 3)
    expect(res.state).toBe('AUTHENTICATED')
    expect(res.htmls).toHaveLength(3)
  })

  it('caps at maxPages even when more results exist', async () => {
    const harness = pagedPage({ slugForPage: { 1: 'a', 2: 'b', 3: 'c', 4: 'd' } })
    const res = await fetchPeopleSearchPaged(harness.page, 'eng', {}, 2)
    expect(res.htmls).toHaveLength(2)
  })

  it('paces between pages but never before the first fetch', async () => {
    const harness = pagedPage({ slugForPage: { 1: 'a', 2: 'b', 3: 'c' } })
    await fetchPeopleSearchPaged(harness.page, 'eng', {}, 3)
    expect(harness.waits()).toBe(2) // one pause before page 2 and page 3, none before page 1
  })

  it('stops early on a duplicate-only later page (end of results)', async () => {
    const harness = pagedPage({ slugForPage: { 1: 'a', 2: 'a' } }) // page 2 repeats page 1
    const res = await fetchPeopleSearchPaged(harness.page, 'eng', {}, 5)
    expect(res.htmls).toHaveLength(1)
  })

  it('keeps a zero-result page 1 (valid "no matches", not a failure)', async () => {
    const harness = pagedPage({ slugForPage: { 1: null } })
    const res = await fetchPeopleSearchPaged(harness.page, 'eng', {}, 5)
    expect(res.state).toBe('AUTHENTICATED')
    expect(res.htmls).toHaveLength(1)
  })

  it('stops and surfaces a non-AUTHENTICATED page mid-run', async () => {
    const harness = pagedPage({ slugForPage: { 1: 'a', 2: 'b' }, loginAtPage: 2 })
    const res = await fetchPeopleSearchPaged(harness.page, 'eng', {}, 5)
    expect(res.state).toBe('AUTHENTICATED') // page 1 set the state
    expect(res.htmls).toHaveLength(1) // page 2 (login) dropped
  })
})
