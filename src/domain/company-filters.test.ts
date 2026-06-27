import { describe, it, expect } from 'vitest'
import { resolveCompanySize, resolveIndustry, resolveGeo, INDUSTRIES, GEOS } from './company-filters'

describe('resolveCompanySize', () => {
  it('accepts the letter code directly', () => {
    expect(resolveCompanySize('B')).toBe('B')
    expect(resolveCompanySize('i')).toBe('I')
  })
  it('maps bracket labels regardless of separators', () => {
    expect(resolveCompanySize('1-10')).toBe('B')
    expect(resolveCompanySize('11-50')).toBe('C')
    expect(resolveCompanySize('1001-5000')).toBe('G') // matches "1,001-5,000" on digits
    expect(resolveCompanySize('10001+')).toBe('I')
  })
  it('maps self-employed', () => {
    expect(resolveCompanySize('Self-employed')).toBe('A')
    expect(resolveCompanySize('self employed')).toBe('A')
  })
  it('returns null for an unknown size', () => {
    expect(resolveCompanySize('a few people')).toBeNull()
    expect(resolveCompanySize('Z')).toBeNull()
  })
})

describe('resolveIndustry', () => {
  it('accepts a raw valid id and rejects an unknown one', () => {
    expect(resolveIndustry('4')).toBe(4)
    expect(resolveIndustry('99999')).toBeNull()
  })
  it('matches exact and substring labels (shortest wins)', () => {
    expect(resolveIndustry('Banking')).toBe(41)
    expect(resolveIndustry('software')).toBe(4) // "Computer Software" (4) over "Computer & Network Security" etc.
    expect(resolveIndustry('financial services')).toBe(43)
  })
  it('resolves modern aliases', () => {
    expect(resolveIndustry('Software Development')).toBe(4)
    expect(resolveIndustry('fintech')).toBe(43)
    expect(resolveIndustry('venture capital')).toBe(106)
  })
  it('resolves cyber-security phrasings to "Computer & Network Security" (118)', () => {
    for (const term of ['cyber', 'cybersecurity', 'cyber security', 'infosec', 'information security', 'network security']) {
      expect(resolveIndustry(term)).toBe(118)
    }
  })
  it('returns null for nonsense', () => {
    expect(resolveIndustry('underwater basket weaving')).toBeNull()
  })
  it('every taxonomy id is a positive integer with a non-empty label', () => {
    for (const [id, label] of Object.entries(INDUSTRIES)) {
      expect(Number(id)).toBeGreaterThan(0)
      expect(label.length).toBeGreaterThan(0)
    }
  })
})

describe('resolveGeo', () => {
  it('accepts a raw numeric geo id verbatim', () => {
    expect(resolveGeo('101620260')).toBe('101620260')
  })
  it('matches curated country names (case-insensitive)', () => {
    expect(resolveGeo('Israel')).toBe('101620260')
    expect(resolveGeo('united states')).toBe('103644278')
  })
  it('returns null for an unknown location (caller passes a raw id instead)', () => {
    expect(resolveGeo('Atlantis')).toBeNull()
  })
  it('every curated geo id is numeric', () => {
    for (const id of Object.values(GEOS)) expect(/^\d+$/.test(id)).toBe(true)
  })
})
