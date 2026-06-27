import { describe, it, expect } from 'vitest'
import { buildPeopleSearchUrl } from './search'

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
