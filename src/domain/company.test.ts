import { describe, it, expect } from 'vitest'
import { parseCompany, type Company } from './company'

/**
 * Build a normalized Voyager document the way `/voyager/api/organization/companies
 * ?q=universalName` returns it: a top-level `included[]` of entities. Synthetic
 * (no scraped data) so it's committed and runs in CI; field shapes mirror the
 * real capture (see docs/research/company-surface-investigation.md).
 */
function doc(included: unknown[]): string {
  return JSON.stringify({ data: {}, included })
}

const company = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  $type: 'com.linkedin.voyager.dash.organization.Company',
  entityUrn: 'urn:li:fs_normalized_company:2135371',
  dashEntityUrn: 'urn:li:fsd_company:2135371',
  universalName: 'acme',
  name: 'Acme',
  tagline: 'We make everything.',
  description: 'Acme builds programmable widgets for the whole world.',
  companyPageUrl: 'https://acme.example',
  industries: ['Software Development'],
  staffCount: 16031,
  staffCountRange: { start: 5001, end: 10000, $type: 'com.linkedin.voyager.organization.shared.StaffCountRange' },
  companyType: { localizedName: 'Privately Held', code: 'PRIVATELY_HELD' },
  foundedOn: { year: 2010 },
  headquarter: {
    country: 'US',
    geographicArea: 'California',
    city: 'South San Francisco',
    postalCode: '94080',
    line1: '354 Oyster Point Blvd',
    $type: 'com.linkedin.common.Address'
  },
  specialities: ['Payments', 'Billing'],
  logos: {
    logo: {
      rootUrl: 'https://media.licdn.com/dms/image/v2/ABC/company-logo_',
      artifacts: [
        { width: 100, fileIdentifyingUrlPathSegment: '100_100/x?e=1&t=a' },
        { width: 400, fileIdentifyingUrlPathSegment: '400_400/x?e=1&t=b' },
        { width: 800, fileIdentifyingUrlPathSegment: '800_800/x?e=1&t=c' }
      ]
    }
  },
  ...over
})

const following = (count: number): Record<string, unknown> => ({
  $type: 'com.linkedin.voyager.dash.feed.FollowingInfo',
  entityUrn: 'urn:li:fs_followingInfo:urn:li:company:2135371',
  followerCount: count
})

describe('parseCompany', () => {
  it('parses the full decorated company', () => {
    const c = parseCompany(doc([company(), following(1508017)])) as Company
    expect(c).not.toBeNull()
    expect(c.name).toBe('Acme')
    expect(c.universalName).toBe('acme')
    expect(c.urn).toBe('2135371')
    expect(c.url).toBe('https://www.linkedin.com/company/acme/')
    expect(c.tagline).toBe('We make everything.')
    expect(c.description).toContain('programmable widgets')
    expect(c.industry).toBe('Software Development')
    expect(c.website).toBe('https://acme.example')
    expect(c.employeeCount).toBe(16031)
    expect(c.companySize).toBe('5,001-10,000 employees')
    expect(c.followerCount).toBe(1508017)
    expect(c.companyType).toBe('Privately Held')
    expect(c.foundedYear).toBe(2010)
    expect(c.specialties).toEqual(['Payments', 'Billing'])
    expect(c.headquarters).toEqual({
      line1: '354 Oyster Point Blvd',
      city: 'South San Francisco',
      geographicArea: 'California',
      postalCode: '94080',
      country: 'US'
    })
  })

  it('prefers the modern dash URN id, falling back to the legacy one', () => {
    const noDash = company()
    delete (noDash as Record<string, unknown>).dashEntityUrn
    expect((parseCompany(doc([noDash])) as Company).urn).toBe('2135371')
  })

  it('builds the logo URL from rootUrl + the largest artifact capped at 400px', () => {
    const c = parseCompany(doc([company()])) as Company
    expect(c.logoUrl).toBe('https://media.licdn.com/dms/image/v2/ABC/company-logo_400_400/x?e=1&t=b')
  })

  it('formats an open-ended size bracket as "N+ employees"', () => {
    const c = parseCompany(doc([company({ staffCountRange: { start: 10001 } })])) as Company
    expect(c.companySize).toBe('10,001+ employees')
  })

  it('tolerates missing enriched fields (e.g. no foundedOn / no specialties)', () => {
    const sparse = company()
    delete (sparse as Record<string, unknown>).foundedOn
    delete (sparse as Record<string, unknown>).specialities
    delete (sparse as Record<string, unknown>).headquarter
    const c = parseCompany(doc([sparse])) as Company
    expect(c.foundedYear).toBeUndefined()
    expect(c.specialties).toBeUndefined()
    expect(c.headquarters).toBeUndefined()
    expect(c.name).toBe('Acme')
  })

  it('picks the most-decorated named company over showcase/related ones', () => {
    const showcase = {
      $type: 'com.linkedin.voyager.dash.organization.Company',
      entityUrn: 'urn:li:fs_normalized_company:84060087',
      name: 'Acme Showcase'
    }
    const c = parseCompany(doc([showcase, company(), following(10)])) as Company
    expect(c.name).toBe('Acme')
    expect(c.universalName).toBe('acme')
  })

  it('returns null when there is no Company entity', () => {
    expect(parseCompany(doc([following(10)]))).toBeNull()
  })

  it('returns null on non-JSON / empty input', () => {
    expect(parseCompany('not json')).toBeNull()
    expect(parseCompany('')).toBeNull()
    expect(parseCompany(null)).toBeNull()
  })
})
