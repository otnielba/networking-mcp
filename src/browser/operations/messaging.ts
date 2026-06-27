import type { Page, Response } from 'playwright-core'
import { classifyUrl, type PageState } from '../state'
import { humanPause } from './pacing'

const LINKEDIN = 'https://www.linkedin.com'
const INBOX = `${LINKEDIN}/messaging/`

/**
 * The inbox's conversation-list call. Unlike the company surface (a queryId-free
 * REST endpoint we hit directly), the messaging GraphQL query carries a rotating
 * `queryId` hash AND needs the caller's own `mailboxUrn` — both fragile to
 * construct. So instead of forging the request we let LinkedIn's own page fire it
 * and INTERCEPT the response. We match by the response payload key, not the url
 * (which is queryId-specific): the conversation list is delivered as
 * `messengerConversationsBySyncToken` (initial load) or
 * `messengerConversationsByCategoryQuery` (on interaction) — both same shape.
 */
const MESSAGING_GQL_RE = /\/voyager\/api\/voyagerMessagingGraphQL\/graphql/
const CONVERSATION_LIST_RE = /messengerConversations(BySyncToken|ByCategoryQuery)/

export interface ConversationsCollectResult {
  state: PageState
  /** Raw JSON bodies of each captured `messengerConversationsByCategoryQuery` response, in arrival order. */
  bodies: string[]
}

export interface CollectConversationsOptions {
  /**
   * Keep scrolling the conversation rail until at least this many category-query
   * responses have been captured (the first arrives on load; each older page is
   * one more). Defaults to 1 (the focused inbox's first ~20 threads).
   */
  targetBatches?: number
  maxScrolls?: number
}

/**
 * Open the messaging inbox and collect the conversation-list Voyager response(s).
 * Read-only: it lands on `/messaging/` (the inbox overview), which does NOT mark
 * any thread as read — only opening an individual thread does that. Classifies the
 * landed page first so a checkpoint/login redirect surfaces as that state, not a
 * silent empty.
 *
 * Pagination (older threads) streams in on scrolling the conversation rail, each
 * firing another `messengerConversationsByCategoryQuery`; we scroll human-like
 * only when more than the first page is requested.
 */
export async function collectConversations(
  page: Page,
  opts: CollectConversationsOptions = {}
): Promise<ConversationsCollectResult> {
  const targetBatches = opts.targetBatches ?? 1
  const maxScrolls = opts.maxScrolls ?? 8

  const bodies: string[] = []
  const pending: Promise<void>[] = []
  const onResponse = (res: Response): void => {
    if (!res.ok() || !MESSAGING_GQL_RE.test(res.url())) return
    pending.push(
      res
        .text()
        .then((body) => {
          // Only the list calls carry a conversations node; quick-reject the many
          // sibling messaging calls (presence, counts, seen-receipts, …).
          if (CONVERSATION_LIST_RE.test(body)) bodies.push(body)
        })
        .catch(() => {})
    )
  }
  page.on('response', onResponse)

  try {
    await page.goto(INBOX, { waitUntil: 'domcontentloaded' })
    const state = classifyUrl(page.url())
    if (state !== 'AUTHENTICATED') {
      page.off('response', onResponse)
      return { state, bodies: [] }
    }

    // Wait for the first category query to land (it fires shortly after the list
    // mounts). Poll rather than fixed-sleep so we return as soon as it arrives.
    for (let i = 0; i < 20 && bodies.length < 1; i++) await humanPause(page, 350)

    // Scroll the conversation rail for older pages only if asked. The rail sits on
    // the left; move the cursor over it so wheel events scroll the list.
    if (targetBatches > 1) {
      const vp = page.viewportSize()
      await page.mouse.move(vp ? vp.width * 0.2 : 200, vp ? vp.height / 2 : 375).catch(() => {})
      for (let i = 0; i < maxScrolls && bodies.length < targetBatches; i++) {
        await page.mouse.wheel(0, 700).catch(() => {})
        await humanPause(page, 900)
      }
    }

    await humanPause(page, 600)
    await Promise.all(pending)
    page.off('response', onResponse)
    return { state, bodies }
  } catch {
    page.off('response', onResponse)
    return { state: 'UNKNOWN', bodies }
  }
}

export interface SendResult {
  state: PageState
  /**
   * Best-effort send confirmation. true = we observed the compose box clear after
   * clicking Send (the message left the box); false = we reached the compose box
   * but could not confirm delivery; the `reason` says where it stopped.
   */
  sent: boolean
  reason?: string
}

/**
 * Send a 1:1 message to a profile by driving the UI the way a human does — open
 * the profile, click its "Message" button, type into the compose overlay, click
 * Send. This is the project's first WRITE op: unlike the read surfaces (navigate +
 * intercept a response), there is no forgeable endpoint we trust, so we generate
 * genuine user-like input events instead of POSTing a forged Voyager mutation
 * (which would need the rotating CSRF token + mailboxUrn and read as a bot).
 *
 * The caller is responsible for human approval BEFORE invoking this (the tool
 * elicits confirmation); this op just performs the already-approved send.
 *
 * Fragile by nature (it depends on LinkedIn's compose DOM). We use role/text
 * locators with class fallbacks and fail loud — a missing Message button (e.g. you
 * can't message this person without InMail) returns `sent:false` with a reason,
 * never a silent success.
 */
export async function sendDirectMessage(page: Page, profileUrl: string, text: string): Promise<SendResult> {
  try {
    await page.goto(profileUrl, { waitUntil: 'domcontentloaded' })
    let state = classifyUrl(page.url())
    if (state !== 'AUTHENTICATED') return { state, sent: false, reason: `Profile page state was ${state}.` }

    await humanPause(page, 800)

    // The profile's "Message" control is an <a> linking to
    // `/messaging/compose/?recipient=<urn>` — NOT a button. LinkedIn's class names
    // are hashed and rotate, and a direct click is intercepted by the sticky action
    // bar, so we read the href and navigate to it (stable, and the recipient urn in
    // the url pins the right person). Its absence means we can't DM this profile
    // (not connected / InMail only).
    const composeLink = page.locator('a[href*="/messaging/compose/"]').first()
    const href = await composeLink.getAttribute('href').catch(() => null)
    if (!href) {
      return { state, sent: false, reason: 'No "Message" link on this profile — you may not be able to message this person directly (not connected, or they require InMail).' }
    }
    await page.goto(href.startsWith('http') ? href : LINKEDIN + href, { waitUntil: 'domcontentloaded' })
    state = classifyUrl(page.url())
    if (state !== 'AUTHENTICATED') return { state, sent: false, reason: `Compose page state was ${state}.` }
    await humanPause(page, 700)

    // The compose form's editable body (role=textbox "Write a message…").
    const box = page
      .getByRole('textbox', { name: /write a message/i })
      .or(page.locator('div.msg-form__contenteditable[contenteditable="true"]'))
      .first()
    await box.waitFor({ state: 'visible', timeout: 10_000 })
    await humanPause(page, 500)
    await box.click()

    // Type with per-key delay so the input cadence reads human, not pasted.
    await page.keyboard.type(text, { delay: 35 + Math.random() * 45 })
    await humanPause(page, 700)

    const sendBtn = page
      .getByRole('button', { name: /^Send$/i })
      .or(page.locator('button.msg-form__send-button, button[type="submit"].msg-form__send-button'))
      .first()
    await sendBtn.waitFor({ state: 'visible', timeout: 5_000 })
    if (await sendBtn.isDisabled().catch(() => false)) {
      return { state, sent: false, reason: 'Compose box reached but the Send button stayed disabled (the text may not have registered).' }
    }
    await sendBtn.click()

    // Confirm best-effort: after a successful send LinkedIn clears the compose box.
    // Poll for it to empty rather than fixed-sleeping.
    let cleared = false
    for (let i = 0; i < 12 && !cleared; i++) {
      await humanPause(page, 300)
      const current = (await box.textContent().catch(() => null)) ?? ''
      if (current.trim() === '') cleared = true
    }
    return { state, sent: cleared, reason: cleared ? undefined : 'Clicked Send but could not confirm the compose box cleared — verify in the app.' }
  } catch (err) {
    return { state: 'UNKNOWN', sent: false, reason: `Send failed: ${err instanceof Error ? err.message : String(err)}` }
  }
}

/** A thread's message history call (rotating queryId, so we match the response body, not the url). */
const THREAD_MESSAGES_RE = /messengerMessages(BySyncToken|ByConversation|ByAnchorTimestamp)/

export interface ThreadCollectResult {
  state: PageState
  /** The inbox conversation-list body (carries participant identities + SELF marker). */
  listBody: string | null
  /** The resolved conversation id (null = target not found in the inbox). */
  conversationId: string | null
  /** The thread's message-history body(ies). */
  messageBodies: string[]
}

/**
 * The caller's domain resolver: turn the inbox list body into the target
 * conversation's `{ conversationId, threadId }`, or null if not found. Injected so
 * the browser op stays free of parsing/business logic (it just renders +
 * intercepts); the tool supplies parseConversations/findConversation.
 */
export type ThreadResolver = (listBody: string) => { conversationId: string; threadId: string } | null

/**
 * Open a specific conversation thread and collect its message history.
 *
 * Two-step in one session: render `/messaging/` to capture the inbox list (whose
 * participant identities + SELF marker the messages body lacks), let the caller's
 * `resolve` pick the target conversation, then navigate to
 * `/messaging/thread/<threadId>/` and intercept the `messengerMessages` response.
 * Like the inbox, we match by response body (the queryId hash rotates), not url.
 *
 * NOTE: opening a thread marks it as read on the target network — the same effect as a
 * human viewing it. (The inbox-list step alone does not.) The caller's tool
 * documents this; it is not destructive.
 */
export async function collectThread(page: Page, resolve: ThreadResolver): Promise<ThreadCollectResult> {
  let listBody: string | null = null
  const messageBodies: string[] = []
  const pending: Promise<void>[] = []
  const onResponse = (res: Response): void => {
    if (!res.ok() || !MESSAGING_GQL_RE.test(res.url())) return
    pending.push(
      res
        .text()
        .then((body) => {
          if (THREAD_MESSAGES_RE.test(body)) messageBodies.push(body)
          else if (!listBody && CONVERSATION_LIST_RE.test(body)) listBody = body
        })
        .catch(() => {})
    )
  }
  page.on('response', onResponse)

  try {
    await page.goto(INBOX, { waitUntil: 'domcontentloaded' })
    const state = classifyUrl(page.url())
    if (state !== 'AUTHENTICATED') {
      page.off('response', onResponse)
      return { state, listBody: null, conversationId: null, messageBodies: [] }
    }
    // Let the inbox list land (participants live here), then resolve the target.
    for (let i = 0; i < 16 && !listBody; i++) await humanPause(page, 350)
    const resolved = listBody ? resolve(listBody) : null
    if (!resolved) {
      page.off('response', onResponse)
      return { state, listBody, conversationId: null, messageBodies: [] }
    }

    // Opening /messaging/ auto-opens the most-recent thread, firing ITS messages
    // before we navigate. So we match the target thread's own messages by its
    // threadId (present in each message's backendConversationUrn), not arrival.
    const mine = (): string[] => messageBodies.filter((b) => b.includes(resolved.threadId))

    await page.goto(`${LINKEDIN}/messaging/thread/${resolved.threadId}/`, { waitUntil: 'domcontentloaded' })
    const threadState = classifyUrl(page.url())
    if (threadState !== 'AUTHENTICATED') {
      page.off('response', onResponse)
      return { state: threadState, listBody, conversationId: resolved.conversationId, messageBodies: mine() }
    }
    // Let the thread's own message history load.
    for (let i = 0; i < 20 && !mine().length; i++) await humanPause(page, 350)

    await humanPause(page, 600)
    await Promise.all(pending)
    page.off('response', onResponse)
    return { state, listBody, conversationId: resolved.conversationId, messageBodies: mine() }
  } catch {
    page.off('response', onResponse)
    return { state: 'UNKNOWN', listBody, conversationId: null, messageBodies }
  }
}
