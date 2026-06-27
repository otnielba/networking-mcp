import { describe, it, expect } from 'vitest'
import { nameScore } from './send-message'

/**
 * The auto-send rule (send without approval) fires only when a name resolves to a
 * single 1st-degree result that is an EXACT name match — i.e. nameScore === 100.
 * These tests pin the boundary so a nickname/partial match can never silently
 * cross into auto-send.
 */
describe('nameScore — exact-match boundary for auto-send', () => {
  it('scores an exact match 100 (the only score that auto-sends)', () => {
    expect(nameScore('John Doe', 'John Doe')).toBe(100)
  })

  it('is case- and diacritic-insensitive for exactness', () => {
    expect(nameScore('john doe', 'John Doe')).toBe(100)
    expect(nameScore('Pavel Kaminsky', 'Pavel Kaminský')).toBe(100)
  })

  it('does NOT treat a nickname/extra-token name as exact (so it still confirms)', () => {
    // "Pavel 'PK' Kaminsky" carries an extra token → all query tokens present (80), not exact.
    expect(nameScore('Pavel Kaminsky', "Pavel 'PK' Kaminsky")).toBe(80)
    expect(nameScore('John Doe', 'John Michael Doe')).toBe(80)
  })

  it('scores same tokens in a different order below exact', () => {
    expect(nameScore('Doe John', 'John Doe')).toBe(90)
  })

  it('scores a partial / single-token overlap well below exact', () => {
    expect(nameScore('John Doe', 'John Smith')).toBe(10)
  })

  it('scores an unrelated name 0 (dropped from candidates)', () => {
    expect(nameScore('John Doe', 'Alice Brown')).toBe(0)
  })
})
