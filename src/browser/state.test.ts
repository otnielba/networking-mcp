import { describe, it, expect } from 'vitest'
import { classifyUrl, needsHuman } from './state'

describe('classifyUrl', () => {
  it('classifies authenticated surfaces', () => {
    expect(classifyUrl('https://www.linkedin.com/feed/')).toBe('AUTHENTICATED')
    expect(classifyUrl('https://www.linkedin.com/in/some-person/')).toBe('AUTHENTICATED')
    expect(classifyUrl('https://www.linkedin.com/search/results/people/?keywords=x')).toBe('AUTHENTICATED')
    expect(classifyUrl('https://www.linkedin.com/messaging/thread/123/')).toBe('AUTHENTICATED')
  })

  it('detects checkpoint first, even with redirect query params', () => {
    expect(classifyUrl('https://www.linkedin.com/checkpoint/challenge/')).toBe('CHECKPOINT')
    expect(classifyUrl('https://www.linkedin.com/checkpoint/lg/login-submit')).toBe('CHECKPOINT')
  })

  it('detects logged-out and authwall', () => {
    expect(classifyUrl('https://www.linkedin.com/login')).toBe('LOGGED_OUT')
    expect(classifyUrl('https://www.linkedin.com/uas/login?goback=x')).toBe('LOGGED_OUT')
    expect(classifyUrl('https://www.linkedin.com/authwall?sessionRedirect=x')).toBe('AUTHWALL')
  })

  it('does not mistake a redirect query for the feed', () => {
    // The path is /login; the feed only appears url-encoded in the query string.
    expect(classifyUrl('https://www.linkedin.com/login?session_redirect=%2Ffeed%2F')).toBe('LOGGED_OUT')
  })

  it('returns UNKNOWN for unrecognized paths and garbage input', () => {
    expect(classifyUrl('https://www.linkedin.com/some-new-surface')).toBe('UNKNOWN')
    expect(classifyUrl('not a url')).toBe('UNKNOWN')
  })

  it('needsHuman is true only for checkpoint/logged-out/authwall', () => {
    expect(needsHuman('CHECKPOINT')).toBe(true)
    expect(needsHuman('LOGGED_OUT')).toBe(true)
    expect(needsHuman('AUTHWALL')).toBe(true)
    expect(needsHuman('AUTHENTICATED')).toBe(false)
    expect(needsHuman('UNKNOWN')).toBe(false)
  })
})
