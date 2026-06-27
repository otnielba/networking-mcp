import { describe, it, expect } from 'vitest'
import {
  parseConversations,
  splitInbox,
  isOutreach,
  conversationLabels,
  findConversation,
  threadIdFromConversation,
  parseThread,
  type Conversation
} from './conversation'

const SELF = 'urn:li:fsd_profile:SELF'

/** A synthetic Voyager conversation element (only the fields the parser reads). */
function makeElement(opts: {
  id: string
  other: { urn: string; first: string; last: string; headline?: string; distance?: string; org?: boolean }
  last: { text: string; senderUrn: string; deliveredAt?: number }
  read?: boolean
  unreadCount?: number
  lastActivityAt?: number
  categories?: string[]
  typeText?: string
  groupChat?: boolean
}): unknown {
  const at = (text: string) => ({ text })
  const otherParticipant = opts.other.org
    ? {
        hostIdentityUrn: opts.other.urn,
        participantType: { organization: { name: at(opts.other.first), pageUrl: 'https://www.linkedin.com/company/x/' } }
      }
    : {
        hostIdentityUrn: opts.other.urn,
        participantType: {
          member: {
            firstName: at(opts.other.first),
            lastName: at(opts.other.last),
            ...(opts.other.headline ? { headline: at(opts.other.headline) } : {}),
            profileUrl: `https://www.linkedin.com/in/${opts.other.urn}`,
            distance: opts.other.distance ?? 'DISTANCE_1'
          }
        }
      }
  return {
    entityUrn: opts.id,
    conversationUrl: `https://www.linkedin.com/messaging/thread/${opts.id}/`,
    conversationParticipants: [
      { hostIdentityUrn: SELF, participantType: { member: { firstName: at('Me'), lastName: at('Self'), distance: 'SELF' } } },
      otherParticipant
    ],
    messages: { elements: [{ body: at(opts.last.text), deliveredAt: opts.last.deliveredAt ?? 1000, sender: { hostIdentityUrn: opts.last.senderUrn } }] },
    read: opts.read ?? true,
    unreadCount: opts.unreadCount ?? 0,
    lastActivityAt: opts.lastActivityAt ?? opts.last.deliveredAt ?? 1000,
    categories: opts.categories ?? ['INBOX', 'PRIMARY_INBOX'],
    groupChat: opts.groupChat ?? false,
    conversationTypeText: opts.typeText ? at(opts.typeText) : null
  }
}

function body(...elements: unknown[]): unknown {
  return { data: { messengerConversationsByCategoryQuery: { elements } } }
}

describe('parseConversations', () => {
  it('returns [] for an unexpected shape', () => {
    expect(parseConversations(null)).toEqual([])
    expect(parseConversations({})).toEqual([])
    expect(parseConversations({ data: { messengerConversationsByCategoryQuery: {} } })).toEqual([])
  })

  it('parses a 1:1 conversation and excludes self from participants', () => {
    const [c] = parseConversations(
      body(
        makeElement({
          id: 'c1',
          other: { urn: 'urn:li:fsd_profile:OREN', first: 'Oren', last: 'Shabtay', headline: 'CEO' },
          last: { text: 'Hi Oren, sure. I’m free between 14 and 16.', senderUrn: SELF }
        })
      )
    )
    expect(c.id).toBe('c1')
    expect(c.url).toContain('/messaging/thread/c1/')
    expect(c.participants).toHaveLength(1)
    expect(c.participants[0]).toMatchObject({ name: 'Oren Shabtay', headline: 'CEO', connectionDegree: 1 })
    expect(c.lastMessage).toMatchObject({ sender: 'me', text: expect.stringContaining('free between') })
  })

  it('marks the last speaker as them when the other party sent it, with senderName', () => {
    const [c] = parseConversations(
      body(
        makeElement({
          id: 'c2',
          other: { urn: 'urn:li:fsd_profile:GAV', first: 'Gavriel', last: 'Bernstein' },
          last: { text: 'Are you using Tableau?', senderUrn: 'urn:li:fsd_profile:GAV' },
          read: false,
          unreadCount: 1
        })
      )
    )
    expect(c.lastMessage).toMatchObject({ sender: 'them', senderName: 'Gavriel Bernstein' })
    expect(c.unread).toBe(true)
  })

  it('flags a paid "Sponsored" message from an org as marketing', () => {
    const [c] = parseConversations(
      body(
        makeElement({
          id: 'c3',
          other: { urn: 'urn:li:fsd_company:3185', first: 'Salesforce', last: '', org: true },
          last: { text: 'Hi Otniel, this is your SMB team at Salesforce…', senderUrn: 'urn:li:fsd_company:3185' },
          categories: ['INBOX', 'PRIMARY_INBOX', 'INMAIL'],
          typeText: 'Sponsored'
        })
      )
    )
    expect(c.isSponsored).toBe(true)
    expect(c.isInMail).toBe(true)
    expect(c.participants[0]).toMatchObject({ name: 'Salesforce', isOrganization: true })
  })

  it('flags an InMail from a real person but does NOT treat it as marketing (it is not sponsored)', () => {
    const [c] = parseConversations(
      body(
        makeElement({
          id: 'c4',
          other: { urn: 'urn:li:fsd_profile:MAX', first: 'Max', last: 'Wahba', distance: 'DISTANCE_2' },
          last: { text: 'Hi, Max here CEO of…', senderUrn: 'urn:li:fsd_profile:MAX' },
          categories: ['INBOX', 'PRIMARY_INBOX', 'INMAIL'],
          typeText: 'InMail'
        })
      )
    )
    expect(c.isInMail).toBe(true)
    expect(c.isSponsored).toBe(false)
  })

  it('counts my last message as awaiting a reply — even a sign-off (no dead-thread guessing)', () => {
    const [signoff] = parseConversations(
      body(
        makeElement({
          id: 'c6',
          other: { urn: 'urn:li:fsd_profile:SUZY', first: 'Suzy', last: 'M' },
          last: { text: 'אוקיי תודה', senderUrn: SELF }
        })
      )
    )
    expect(signoff.lastMessage?.sender).toBe('me')
    expect(signoff.awaitingReply).toBe(true)

    const [substantive] = parseConversations(
      body(
        makeElement({
          id: 'c7',
          other: { urn: 'urn:li:fsd_profile:OREN', first: 'Oren', last: 'S' },
          last: { text: 'Hi Oren, sure. I’m free between 14 and 16, does that work?', senderUrn: SELF }
        })
      )
    )
    expect(substantive.awaitingReply).toBe(true)
  })
})

const mk = (over: Partial<Conversation>): Conversation => ({
  id: over.id ?? 'x',
  participants: [],
  isGroup: false,
  lastMessage: { text: 'hi', sender: 'them', sentAt: 0 },
  unread: false,
  unreadCount: 0,
  lastActivityAt: 0,
  categories: [],
  isInMail: false,
  isSponsored: false,
  isStarred: false,
  awaitingReply: false,
  ...over
})

describe('findConversation / threadIdFromConversation', () => {
  const convos = parseConversations(
    body(
      makeElement({ id: 'urn:li:msg_conversation:(x,2-AAA==)', other: { urn: 'u:OREN', first: 'Oren', last: 'Shabtay' }, last: { text: 'hi', senderUrn: 'u:OREN' }, lastActivityAt: 100 }),
      makeElement({ id: 'urn:li:msg_conversation:(x,2-BBB==)', other: { urn: 'u:ORLY', first: 'Orly', last: 'Levi' }, last: { text: 'hey', senderUrn: 'u:ORLY' }, lastActivityAt: 200 })
    )
  )

  it('matches by exact id', () => {
    expect(findConversation(convos, 'urn:li:msg_conversation:(x,2-AAA==)')?.id).toContain('2-AAA')
  })
  it('matches by participant name (case-insensitive substring)', () => {
    expect(findConversation(convos, 'oren')?.participants[0].name).toBe('Oren Shabtay')
  })
  it('returns null when nothing matches', () => {
    expect(findConversation(convos, 'nobody')).toBeNull()
  })
  it('extracts the 2-… thread id from a conversation urn', () => {
    expect(threadIdFromConversation('urn:li:msg_conversation:(urn:li:fsd_profile:ME,2-AbC_d=)')).toBe('2-AbC_d=')
    expect(threadIdFromConversation('no-thread-here')).toBeNull()
  })
})

describe('parseThread', () => {
  const id = 'urn:li:msg_conversation:(x,2-AAA==)'
  const listBody = body(
    makeElement({ id, other: { urn: 'u:OREN', first: 'Oren', last: 'Shabtay', headline: 'CEO' }, last: { text: 'latest', senderUrn: 'u:OREN' } })
  )
  const at = (text: string) => ({ text })
  const msgBody = {
    data: {
      messengerMessagesBySyncToken: {
        elements: [
          { body: at('second from me'), deliveredAt: 200, sender: { hostIdentityUrn: SELF } },
          { body: at('first from Oren'), deliveredAt: 100, sender: { hostIdentityUrn: 'u:OREN' } }
        ]
      }
    }
  }

  it('parses messages chronologically with sender + participants', () => {
    const thread = parseThread(listBody, msgBody, id)
    expect(thread).not.toBeNull()
    expect(thread!.participants[0]).toMatchObject({ name: 'Oren Shabtay', headline: 'CEO' })
    expect(thread!.messages.map((m) => [m.sender, m.text])).toEqual([
      ['them', 'first from Oren'],
      ['me', 'second from me']
    ])
    expect(thread!.messages[0].senderName).toBe('Oren Shabtay')
  })

  it('returns null when the conversation id is not in the list body', () => {
    expect(parseThread(listBody, msgBody, 'urn:li:msg_conversation:(x,2-ZZZ==)')).toBeNull()
  })
})

describe('splitInbox / isOutreach', () => {
  it('routes InMail and sponsored to outreach, real threads to primary', () => {
    expect(isOutreach(mk({ isInMail: true }))).toBe(true)
    expect(isOutreach(mk({ isSponsored: true }))).toBe(true)
    expect(isOutreach(mk({}))).toBe(false)
  })

  it('primary is unread-first then most-recent; outreach is recency-only; nothing dropped', () => {
    const unreadOld = mk({ id: 'unreadOld', unread: true, lastActivityAt: 100 })
    const unreadNew = mk({ id: 'unreadNew', unread: true, lastActivityAt: 400 })
    const readNew = mk({ id: 'readNew', lastActivityAt: 500 }) // newest overall, but read
    const inmail = mk({ id: 'inmail', isInMail: true, unread: true, lastActivityAt: 300 })
    const sponsored = mk({ id: 'sponsored', isSponsored: true, lastActivityAt: 600 })

    const { primary, outreach } = splitInbox([readNew, unreadOld, inmail, unreadNew, sponsored])
    // Primary: unread (newest→oldest) before read; readNew sinks below the unread ones.
    expect(primary.map((c) => c.id)).toEqual(['unreadNew', 'unreadOld', 'readNew'])
    // Outreach: recency desc, InMail + sponsored both here.
    expect(outreach.map((c) => c.id)).toEqual(['sponsored', 'inmail'])
    expect(primary.length + outreach.length).toBe(5)
  })
})

describe('conversationLabels', () => {
  const NOW = new Date(2026, 5, 27, 12, 0, 0).getTime() // 2026-06-27 noon, local
  const at = (y: number, m: number, d: number): number => new Date(y, m, d, 10, 0, 0).getTime()

  it('buckets recency relative to now', () => {
    expect(conversationLabels(mk({ lastActivityAt: at(2026, 5, 27) }), NOW)).toContain('today')
    expect(conversationLabels(mk({ lastActivityAt: at(2026, 5, 26) }), NOW)).toContain('yesterday')
    expect(conversationLabels(mk({ lastActivityAt: at(2026, 5, 23) }), NOW)).toContain('this-week')
    expect(conversationLabels(mk({ lastActivityAt: at(2026, 4, 1) }), NOW)).toContain('older')
  })

  it('emits status tags for the thread', () => {
    const labels = conversationLabels(
      mk({ lastActivityAt: NOW, unread: true, awaitingReply: true, isInMail: true, isStarred: true, isGroup: true }),
      NOW
    )
    expect(labels).toEqual(expect.arrayContaining(['today', 'unread', 'awaiting-reply', 'inmail', 'starred', 'group']))
  })

  it('tags sponsored ads', () => {
    expect(conversationLabels(mk({ lastActivityAt: NOW, isSponsored: true }), NOW)).toContain('sponsored')
  })

  it('a plain read thread gets only a recency bucket', () => {
    expect(conversationLabels(mk({ lastActivityAt: NOW }), NOW)).toEqual(['today'])
  })
})
