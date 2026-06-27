import { describe, it, expect } from 'vitest'
import { buildCompanySearchUrl } from './company-search'

describe('buildCompanySearchUrl', () => {
  it('encodes keywords and the faceted-search origin on the companies tab', () => {
    const url = new URL(buildCompanySearchUrl('AI infrastructure'))
    expect(url.pathname).toBe('/search/results/companies/')
    expect(url.searchParams.get('keywords')).toBe('AI infrastructure')
    expect(url.searchParams.get('origin')).toBe('FACETED_SEARCH')
  })

  it('trims surrounding whitespace from keywords', () => {
    const url = new URL(buildCompanySearchUrl('  fintech  '))
    expect(url.searchParams.get('keywords')).toBe('fintech')
  })

  it('omits facet params when no filters are given', () => {
    const url = new URL(buildCompanySearchUrl('ai'))
    expect(url.searchParams.has('companySize')).toBe(false)
    expect(url.searchParams.has('industryCompanyVertical')).toBe(false)
    expect(url.searchParams.has('companyHqGeo')).toBe(false)
  })

  it('serializes each facet as a JSON array of string tokens', () => {
    const url = new URL(buildCompanySearchUrl('ai', { size: ['B', 'C'], industry: [4], geo: ['101620260'] }))
    expect(url.searchParams.get('companySize')).toBe('["B","C"]')
    expect(url.searchParams.get('industryCompanyVertical')).toBe('["4"]')
    expect(url.searchParams.get('companyHqGeo')).toBe('["101620260"]')
  })

  it('dedupes repeated facet values', () => {
    const url = new URL(buildCompanySearchUrl('ai', { geo: ['101620260', '101620260'] }))
    expect(url.searchParams.get('companyHqGeo')).toBe('["101620260"]')
  })

  it('supports MULTIPLE values per facet (any-of)', () => {
    const url = new URL(
      buildCompanySearchUrl('capital', { size: ['C', 'D'], industry: [43, 106], geo: ['103644278', '101165590'] })
    )
    expect(url.searchParams.get('companySize')).toBe('["C","D"]')
    expect(url.searchParams.get('industryCompanyVertical')).toBe('["43","106"]')
    expect(url.searchParams.get('companyHqGeo')).toBe('["103644278","101165590"]')
  })

  it('omits the page param for page 1 (or no page), appends &page=N otherwise', () => {
    expect(new URL(buildCompanySearchUrl('ai')).searchParams.has('page')).toBe(false)
    expect(new URL(buildCompanySearchUrl('ai', { page: 1 })).searchParams.has('page')).toBe(false)
    expect(new URL(buildCompanySearchUrl('ai', { page: 4 })).searchParams.get('page')).toBe('4')
  })
})
