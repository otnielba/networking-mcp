import { describe, it, expect } from 'vitest'
import { classifyVoyagerUrl } from './voyager'

const V = 'https://www.linkedin.com/voyager/api'

describe('classifyVoyagerUrl', () => {
  it('returns "other" for non-Voyager URLs', () => {
    expect(classifyVoyagerUrl('https://www.linkedin.com/feed/')).toBe('other')
    expect(classifyVoyagerUrl('https://static.licdn.com/x.js')).toBe('other')
  })

  it('classifies profile responses', () => {
    expect(classifyVoyagerUrl(`${V}/identity/dash/profiles?q=memberIdentity`)).toBe('profile')
    expect(classifyVoyagerUrl(`${V}/identity/profiles/abc/positionView`)).toBe('profile')
  })

  it('classifies messaging, feed, company, notifications', () => {
    expect(classifyVoyagerUrl(`${V}/messaging/conversations`)).toBe('messaging')
    expect(classifyVoyagerUrl(`${V}/feed/updatesV2`)).toBe('feed')
    expect(classifyVoyagerUrl(`${V}/organization/companies?q=universalName`)).toBe('company')
    expect(classifyVoyagerUrl(`${V}/voyagerNotificationsDashNotifications`)).toBe('notifications')
  })

  it('falls back to voyager-other for unrecognized Voyager endpoints', () => {
    expect(classifyVoyagerUrl(`${V}/something/totally/new`)).toBe('voyager-other')
  })
})
