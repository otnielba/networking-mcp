import { describe, it, expect } from 'vitest'
import { resolveCompanyUniversalName, companyUrl } from './company'

describe('resolveCompanyUniversalName', () => {
  it('extracts the slug from a full company URL', () => {
    expect(resolveCompanyUniversalName('https://www.linkedin.com/company/stripe/')).toBe('stripe')
  })

  it('extracts the slug from a company URL with a sub-tab and query', () => {
    expect(resolveCompanyUniversalName('https://www.linkedin.com/company/stripe/about/?foo=1')).toBe('stripe')
  })

  it('accepts a /company/<slug> path', () => {
    expect(resolveCompanyUniversalName('/company/anthropicresearch')).toBe('anthropicresearch')
  })

  it('accepts a bare handle', () => {
    expect(resolveCompanyUniversalName('microsoft')).toBe('microsoft')
  })

  it('trims whitespace and a trailing slash', () => {
    expect(resolveCompanyUniversalName('  openai/  ')).toBe('openai')
  })

  it('decodes percent-encoded slugs', () => {
    expect(resolveCompanyUniversalName('https://www.linkedin.com/company/a%20b/')).toBe('a b')
  })
})

describe('companyUrl', () => {
  it('builds the canonical trailing-slash company URL', () => {
    expect(companyUrl('stripe')).toBe('https://www.linkedin.com/company/stripe/')
  })

  it('normalizes a full URL to the canonical company base', () => {
    expect(companyUrl('https://www.linkedin.com/company/stripe/about/')).toBe(
      'https://www.linkedin.com/company/stripe/'
    )
  })
})
