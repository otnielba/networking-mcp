/**
 * Messaging-inbox parsing + the "smart inbox" signal model. Pure — no IO, no
 * Playwright; unit-tested against synthetic Voyager fixtures.
 *
 * ── Where inbox data lives (empirical — see messaging-surface-investigation.md) ──
 * Unlike profiles/search/feed (RSC/SDUI), the messaging inbox is a classic
 * **Voyager GraphQL** surface. A rendered `/messaging/` nav fires
 *   GET /voyager/api/voyagerMessagingGraphQL/graphql
 *       ?queryId=messengerConversations.<hash>
 *       &variables=(query:(predicateUnions:List((conversationCategoryPredicate:
 *                  (category:PRIMARY_INBOX)))),count:20,mailboxUrn:<self>,…)
 * whose JSON body is `data.messengerConversationsByCategoryQuery.elements[]` —
 * one element per conversation, each carrying the participants, the latest
 * message, read state, categories, and a type label. The raw document has NO
 * rehydration flight, so this is intercept-the-Voyager-response, not raw-fetch.
 *
 * ── Thin by design: Claude decides, we just label ─────────────────────────────
 * The inbox tool does NO filtering — every recent thread is returned. We attach a
 * small set of deterministic signals/labels so the client's LLM can triage
 * however the user asked ("what's unread today?", "ignore the InMail spam", …):
 *   - lastSpeaker  — did I or the other person send the last message?
 *   - awaitingReply — I sent the last message (so I'm waiting on them). No
 *                     dead-thread guessing: a thread I signed off on still counts.
 *   - isInMail / isSponsored / isStarred — InMail vs a paid "Sponsored" ad, etc.
 *   - conversationLabels() — those plus a recency bucket (today/yesterday/…), the
 *                     ready-made category tags Claude groups by.
 * Each thread carries its last-message text so Claude makes every judgment call.
 */

/** Self-contained participant card (a person OR an organization, e.g. sponsored InMail). */
export interface ConversationParticipant {
  name: string
  /** Profile (`/in/…`) or company (`/company/…`) url, when present. */
  url?: string
  headline?: string
  /** 1/2/3 for member distance; undefined for self, orgs, or out-of-network. */
  connectionDegree?: number
  imageUrl?: string
  isOrganization?: boolean
}

/** The latest message in a conversation (the inbox preview). */
export interface ConversationMessage {
  text: string
  /** 'me' = I sent it; 'them' = the other party; 'other' = a third party in a group. */
  sender: 'me' | 'them' | 'other'
  senderName?: string
  /** Epoch ms the message was delivered. */
  sentAt: number
}

export interface Conversation {
  /** `urn:li:msg_conversation:(…)` — the stable id. */
  id: string
  /** Thread url, when present. */
  url?: string
  /** Everyone except me (1:1 → one entry; group → several). */
  participants: ConversationParticipant[]
  isGroup: boolean
  lastMessage: ConversationMessage | null
  unread: boolean
  unreadCount: number
  /** Epoch ms of the last activity (used for recency sort). */
  lastActivityAt: number
  /** Raw LinkedIn categories (INBOX, PRIMARY_INBOX, INMAIL, STARRED, …). */
  categories: string[]
  /** InMail (cold outreach, often a real person — flagged, not hidden). */
  isInMail: boolean
  /** Sponsored = a paid message ad. This is the "pure marketing" we filter out. */
  isSponsored: boolean
  isStarred: boolean
  // ── derived smart-inbox signals ──
  /** I sent the last message — I'm waiting on them. (Raw: no dead-thread guessing.) */
  awaitingReply: boolean
}

/** A full conversation thread: the participants + the message history, oldest→newest. */
export interface ConversationThread {
  /** `urn:li:msg_conversation:(…)` — the stable id. */
  id: string
  url?: string
  /** Everyone except me. */
  participants: ConversationParticipant[]
  isGroup: boolean
  /** Messages in chronological order (oldest first). */
  messages: ConversationMessage[]
}

// ── Voyager shape (only the bits we read) ────────────────────────────────────

interface AttributedText {
  text?: string
}
interface VectorArtifact {
  width?: number
  fileIdentifyingUrlPathSegment?: string
}
interface VectorImage {
  rootUrl?: string
  artifacts?: VectorArtifact[]
}
interface MemberInfo {
  firstName?: AttributedText
  lastName?: AttributedText
  headline?: AttributedText
  profileUrl?: string
  distance?: string
  profilePicture?: VectorImage
}
interface OrgInfo {
  name?: AttributedText
  pageUrl?: string
  logo?: VectorImage
}
interface ParticipantType {
  member?: MemberInfo | null
  organization?: OrgInfo | null
}
interface Participant {
  hostIdentityUrn?: string
  participantType?: ParticipantType
}
interface Message {
  body?: AttributedText
  /** Plain-text stand-in when the body is non-text (an image/attachment/share). */
  renderContentFallbackText?: string
  deliveredAt?: number
  sender?: { hostIdentityUrn?: string }
}
interface ConversationElement {
  entityUrn?: string
  conversationUrl?: string
  conversationParticipants?: Participant[]
  messages?: { elements?: Message[] }
  unreadCount?: number
  read?: boolean
  lastActivityAt?: number
  categories?: string[]
  groupChat?: boolean
  conversationTypeText?: AttributedText | null
}

/** Largest artifact ≤400px from a messaging VectorImage (artifacts + path segment). */
function imageUrl(img: VectorImage | null | undefined): string | undefined {
  if (!img?.rootUrl || !Array.isArray(img.artifacts)) return undefined
  const valid = img.artifacts.filter(
    (a): a is VectorArtifact & { fileIdentifyingUrlPathSegment: string } =>
      typeof a.fileIdentifyingUrlPathSegment === 'string'
  )
  if (!valid.length) return undefined
  const capped = valid.filter((a) => (a.width ?? 0) <= 400)
  const pick = (capped.length ? capped : valid).sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0]
  return img.rootUrl + pick.fileIdentifyingUrlPathSegment
}

/** Member distance enum → numeric degree (1/2/3); undefined for self/out-of-network. */
function degreeFromDistance(distance: string | undefined): number | undefined {
  const m = distance?.match(/DISTANCE_(\d)/)
  return m ? Number(m[1]) : undefined
}

const txt = (a: AttributedText | null | undefined): string => (a?.text ?? '').trim()

function toParticipant(p: Participant): ConversationParticipant | null {
  const member = p.participantType?.member
  if (member) {
    const name = `${txt(member.firstName)} ${txt(member.lastName)}`.trim()
    if (!name) return null
    return {
      name,
      ...(member.profileUrl ? { url: member.profileUrl } : {}),
      ...(txt(member.headline) ? { headline: txt(member.headline) } : {}),
      ...(degreeFromDistance(member.distance) !== undefined ? { connectionDegree: degreeFromDistance(member.distance) } : {}),
      ...(imageUrl(member.profilePicture) ? { imageUrl: imageUrl(member.profilePicture) } : {})
    }
  }
  const org = p.participantType?.organization
  if (org) {
    const name = txt(org.name)
    if (!name) return null
    return {
      name,
      isOrganization: true,
      ...(org.pageUrl ? { url: org.pageUrl } : {}),
      ...(imageUrl(org.logo) ? { imageUrl: imageUrl(org.logo) } : {})
    }
  }
  return null
}

/**
 * Index a conversation element's participants: parse each once (keyed by urn for
 * sender lookup), find the SELF urn (the mailbox owner, `member.distance==='SELF'`),
 * and list everyone but me.
 */
function participantIndex(allParticipants: Participant[]): {
  byUrn: Map<string, ConversationParticipant>
  self: string | undefined
  others: ConversationParticipant[]
} {
  const self = allParticipants.find((p) => p.participantType?.member?.distance === 'SELF')?.hostIdentityUrn
  const byUrn = new Map<string, ConversationParticipant>()
  for (const p of allParticipants) {
    const parsed = toParticipant(p)
    if (parsed && p.hostIdentityUrn) byUrn.set(p.hostIdentityUrn, parsed)
  }
  const others = allParticipants
    .filter((p) => p.hostIdentityUrn !== self)
    .map((p) => (p.hostIdentityUrn ? byUrn.get(p.hostIdentityUrn) : toParticipant(p)))
    .filter((p): p is ConversationParticipant => p != null)
  return { byUrn, self, others }
}

/** Build a normalized message from a raw Voyager message (shared by inbox + thread). */
function buildMessage(
  raw: Message,
  byUrn: Map<string, ConversationParticipant>,
  self: string | undefined,
  isGroup: boolean,
  fallbackAt = 0
): ConversationMessage {
  const senderUrn = raw.sender?.hostIdentityUrn
  const isMe = Boolean(self) && senderUrn === self
  const senderName = isMe ? undefined : senderUrn ? byUrn.get(senderUrn)?.name : undefined
  return {
    text: txt(raw.body) || (raw.renderContentFallbackText ?? '').trim(),
    // 1:1 → 'them'; group + not me → 'other' (a third party).
    sender: isMe ? 'me' : isGroup ? 'other' : 'them',
    ...(senderName ? { senderName } : {}),
    sentAt: raw.deliveredAt ?? fallbackAt
  }
}

/** Find the `data.<key>` node whose key has the given prefix and an `elements` array. */
function elementsByPrefix(body: unknown, prefix: string): unknown[] | null {
  const data = (body as { data?: Record<string, { elements?: unknown }> })?.data
  if (!data) return null
  for (const [k, v] of Object.entries(data)) {
    if (k.startsWith(prefix) && Array.isArray(v?.elements)) return v.elements
  }
  return null
}

/**
 * Parse a messaging-inbox Voyager body into Conversations with smart-inbox
 * signals derived. Accepts the already-JSON.parsed response object (from either
 * `messengerConversationsBySyncToken` or `…ByCategoryQuery`); returns [] when the
 * expected shape is absent (caller surfaces that rather than a silent empty).
 */
export function parseConversations(body: unknown): Conversation[] {
  const elements = elementsByPrefix(body, 'messengerConversations')
  if (!elements) return []

  const out: Conversation[] = []
  for (const raw of elements as ConversationElement[]) {
    if (!raw?.entityUrn) continue
    const { byUrn, self, others: participants } = participantIndex(raw.conversationParticipants ?? [])

    const lastRaw = raw.messages?.elements?.[0] ?? null
    const lastMessage = lastRaw ? buildMessage(lastRaw, byUrn, self, Boolean(raw.groupChat), raw.lastActivityAt) : null

    const categories = raw.categories ?? []
    const typeText = txt(raw.conversationTypeText)
    const isSponsored = /sponsored/i.test(typeText)
    const isInMail = categories.includes('INMAIL') || /inmail/i.test(typeText)
    const isStarred = categories.includes('STARRED')

    // I sent the last message → I'm waiting on them. No dead-thread guessing.
    const awaitingReply = lastMessage?.sender === 'me'

    out.push({
      id: raw.entityUrn,
      ...(raw.conversationUrl ? { url: raw.conversationUrl } : {}),
      participants,
      isGroup: Boolean(raw.groupChat),
      lastMessage,
      unread: !raw.read || (raw.unreadCount ?? 0) > 0,
      unreadCount: raw.unreadCount ?? 0,
      lastActivityAt: raw.lastActivityAt ?? lastMessage?.sentAt ?? 0,
      categories,
      isInMail,
      isSponsored,
      isStarred,
      awaitingReply
    })
  }
  return out
}

/**
 * Resolve a user-supplied target to one conversation: an exact id (`urn:li:msg…`)
 * match wins; otherwise a case-insensitive participant-name match (substring), and
 * among name matches the most-recently-active conversation. Returns null if none.
 */
export function findConversation(conversations: Conversation[], target: string): Conversation | null {
  const t = target.trim().toLowerCase()
  if (!t) return null
  const byId = conversations.find((c) => c.id.toLowerCase() === t)
  if (byId) return byId
  const named = conversations
    .filter((c) => c.participants.some((p) => p.name.toLowerCase().includes(t)))
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
  return named[0] ?? null
}

/**
 * The thread-id segment used in `/messaging/thread/<id>/` urls — the `2-…` id at
 * the tail of a conversation urn (`urn:li:msg_conversation:(<mailbox>,2-…)`).
 */
export function threadIdFromConversation(idOrUrl: string): string | null {
  return idOrUrl.match(/(2-[A-Za-z0-9_=-]+)/)?.[1] ?? null
}

/**
 * Parse a full thread: the message history (oldest→newest) plus participants,
 * from the thread's `messengerMessages*` body and the inbox list body (which
 * carries the participant identities + the SELF marker the messages body lacks).
 * `conversationId` selects which inbox element supplies the participants. Returns
 * null when the conversation isn't found or no messages decode.
 */
export function parseThread(listBody: unknown, messagesBody: unknown, conversationId: string): ConversationThread | null {
  const listElements = elementsByPrefix(listBody, 'messengerConversations') as ConversationElement[] | null
  const element = listElements?.find((e) => e?.entityUrn === conversationId)
  if (!element) return null
  const { byUrn, self, others } = participantIndex(element.conversationParticipants ?? [])
  const isGroup = Boolean(element.groupChat)

  const msgElements = (elementsByPrefix(messagesBody, 'messengerMessages') ?? []) as Message[]
  const messages = msgElements
    .map((m) => buildMessage(m, byUrn, self, isGroup))
    .sort((a, b) => a.sentAt - b.sentAt)

  return {
    id: conversationId,
    ...(element.conversationUrl ? { url: element.conversationUrl } : {}),
    participants: others,
    isGroup,
    messages
  }
}

/** Sort conversations most-recent-first by last activity. */
export function sortByRecency(conversations: Conversation[]): Conversation[] {
  return [...conversations].sort((a, b) => b.lastActivityAt - a.lastActivityAt)
}

/**
 * Cold outreach = InMail or a paid Sponsored ad — messages from people/orgs you
 * aren't already in a conversation with. These belong at the bottom (or a
 * separate table); real conversations with contacts go first.
 */
export function isOutreach(c: Conversation): boolean {
  return c.isInMail || c.isSponsored
}

/**
 * Relevance order for real conversations: unread first (a new message from a
 * contact / an existing thread is what matters most), then most-recent-first.
 * Within the unread and read groups alike, newer sits above older.
 */
export function sortRelevant(conversations: Conversation[]): Conversation[] {
  return [...conversations].sort((a, b) => {
    if (a.unread !== b.unread) return a.unread ? -1 : 1
    return b.lastActivityAt - a.lastActivityAt
  })
}

/**
 * Split the inbox into the two groups the user triages by — `primary` (real
 * conversations with contacts / existing threads, relevance-ordered) and
 * `outreach` (InMail + sponsored cold outreach, recency-ordered, shown last /
 * in a separate table). Nothing is dropped; every thread lands in one group.
 */
export function splitInbox(conversations: Conversation[]): { primary: Conversation[]; outreach: Conversation[] } {
  const primary: Conversation[] = []
  const outreach: Conversation[] = []
  for (const c of conversations) (isOutreach(c) ? outreach : primary).push(c)
  return { primary: sortRelevant(primary), outreach: sortByRecency(outreach) }
}

/** Calendar-bucket a timestamp relative to `now` (local time). */
function recencyBucket(ts: number, now: number): 'today' | 'yesterday' | 'this-week' | 'older' {
  if (!ts) return 'older'
  const day = (ms: number): number => {
    const d = new Date(ms)
    return Math.floor(new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 86_400_000)
  }
  const diff = day(now) - day(ts)
  if (diff <= 0) return 'today'
  if (diff === 1) return 'yesterday'
  if (diff <= 7) return 'this-week'
  return 'older'
}

/**
 * The category labels for a conversation, for a Claude-decides-the-rest inbox.
 * We do NO filtering — every thread is returned — and instead hand Claude a small
 * set of deterministic tags so it can group/triage however the user asked
 * ("what's unread today?", "ignore the InMail", …). `now` is injected so the
 * function stays pure/testable.
 */
export function conversationLabels(c: Conversation, now: number): string[] {
  const labels: string[] = [recencyBucket(c.lastActivityAt, now)]
  if (c.unread) labels.push('unread')
  if (c.awaitingReply) labels.push('awaiting-reply')
  if (c.isInMail) labels.push('inmail')
  if (c.isSponsored) labels.push('sponsored')
  if (c.isStarred) labels.push('starred')
  if (c.isGroup) labels.push('group')
  return labels
}
