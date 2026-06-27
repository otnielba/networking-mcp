import { describe, it, expect } from 'vitest'
import { isSupportedProfileTarget, resolveProfileUrl } from './profile'

describe('resolveProfileUrl', () => {
  it('passes through full URLs', () => {
    expect(resolveProfileUrl('https://www.linkedin.com/in/foo/')).toBe('https://www.linkedin.com/in/foo/')
  })

  it('normalizes full LinkedIn profile URLs and strips tracking routes', () => {
    expect(resolveProfileUrl('https://www.linkedin.com/in/foo/details/experience/?trk=x')).toBe(
      'https://www.linkedin.com/in/foo/'
    )
  })

  it('builds a profile URL from a bare vanity slug', () => {
    expect(resolveProfileUrl('foo-bar')).toBe('https://www.linkedin.com/in/foo-bar/')
  })

  it('accepts an /in/<slug> path and trims slashes', () => {
    expect(resolveProfileUrl('/in/foo/')).toBe('https://www.linkedin.com/in/foo/')
    expect(resolveProfileUrl('in/foo')).toBe('https://www.linkedin.com/in/foo/')
  })

  it('rejects absolute non-LinkedIn URLs instead of navigating to them', () => {
    expect(isSupportedProfileTarget('https://example.com/in/foo/')).toBe(false)
    expect(() => resolveProfileUrl('https://example.com/in/foo/')).toThrow(/LinkedIn profile URL/)
  })
})
