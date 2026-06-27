import { describe, expect, it } from 'vitest'
import { isAllowedMcpOrigin } from './server'

describe('isAllowedMcpOrigin', () => {
  it('allows non-browser clients with no Origin header', () => {
    expect(isAllowedMcpOrigin(undefined)).toBe(true)
  })

  it('allows explicit loopback origins', () => {
    expect(isAllowedMcpOrigin('http://127.0.0.1:8765')).toBe(true)
    expect(isAllowedMcpOrigin('http://localhost:8765')).toBe(true)
    expect(isAllowedMcpOrigin('http://[::1]:8765')).toBe(true)
  })

  it('rejects cross-site, null, and malformed origins', () => {
    expect(isAllowedMcpOrigin('https://evil.example')).toBe(false)
    expect(isAllowedMcpOrigin('null')).toBe(false)
    expect(isAllowedMcpOrigin('not a url')).toBe(false)
  })
})
