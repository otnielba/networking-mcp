import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { AppDeps } from '../../deps'
import { collectConversations } from '../../../browser/operations/messaging'
import { parseConversations, splitInbox, conversationLabels, type Conversation } from '../../../domain/conversation'
import { needsHuman } from '../../../browser/state'
import { logAction } from '../../logging/logger'

const ParticipantShape = {
  name: z.string(),
  url: z.string().optional(),
  headline: z.string().optional(),
  connectionDegree: z.number().optional(),
  imageUrl: z.string().optional(),
  isOrganization: z.boolean().optional()
}

const MessageShape = {
  text: z.string(),
  sender: z.enum(['me', 'them', 'other']),
  senderName: z.string().optional(),
  sentAt: z.number()
}

const ConversationShape = {
  id: z.string(),
  url: z.string().optional(),
  participants: z.array(z.object(ParticipantShape)),
  isGroup: z.boolean(),
  lastMessage: z.object(MessageShape).nullable(),
  unread: z.boolean(),
  unreadCount: z.number(),
  lastActivityAt: z.number(),
  categories: z.array(z.string()),
  isInMail: z.boolean(),
  isSponsored: z.boolean(),
  isStarred: z.boolean(),
  awaitingReply: z.boolean(),
  labels: z.array(z.string())
}

const SummaryShape = {
  total: z.number(),
  unread: z.number(),
  awaitingReply: z.number(),
  inmail: z.number(),
  sponsored: z.number(),
  today: z.number()
}

type LabeledConversation = Conversation & { labels: string[] }

type Outcome =
  | {
      status: 'ok'
      /** Real conversations with contacts / existing threads, most-relevant-first. */
      conversations: LabeledConversation[]
      /** InMail + sponsored cold outreach — show last / in a separate table. */
      outreach: LabeledConversation[]
      summary: z.infer<z.ZodObject<typeof SummaryShape>>
    }
  | { status: 'needs_human'; reason: string }
  | { status: 'unavailable'; reason: string }

function reply(outcome: Outcome): { content: { type: 'text'; text: string }[]; structuredContent: Outcome } {
  return { content: [{ type: 'text', text: JSON.stringify(outcome) }], structuredContent: outcome }
}

/**
 * list_conversations — the messaging inbox as a labeled overview, built to answer
 * "do I have any new messages?".
 *
 * The inbox is a Voyager surface (see messaging-surface-investigation.md); we
 * render `/messaging/`, intercept the conversation-list response, and parse each
 * thread's participants, last message + sender, read state, and type flags.
 *
 * Nothing is hidden — every recent thread is returned — but the inbox is split
 * into two relevance groups so the client renders them in the right order:
 *   - `conversations` (primary): real threads with contacts / existing threads,
 *     unread-first then most-recent. This is what matters; show it first.
 *   - `outreach`: InMail + sponsored cold outreach, shown last / in a separate
 *     table.
 * Each thread is tagged with `labels` (recency bucket + unread/awaiting-reply/
 * inmail/sponsored/…) and carries `lastMessage.text` so Claude makes the final
 * judgment calls. Read-only: opening the inbox list does not mark anything read.
 */
export function registerListConversations(server: McpServer, deps: AppDeps): void {
  server.registerTool(
    'list_conversations',
    {
      title: 'List Networking Conversations (inbox)',
      description:
        'Get your recent networking messaging inbox — use this to answer "do I have any new messages?". Nothing is hidden, but the result is split into two relevance groups: `conversations` (real threads with your contacts / existing conversations, the relevant ones — already ordered unread-first then most-recent) and `outreach` (InMail + sponsored cold outreach, shown last). ' +
        'Each thread includes the other participant(s), the last message text + who sent it (`lastMessage.sender`: me/them), `unread` state, flags (`isInMail`, `isSponsored`, `isStarred`, `awaitingReply` = you sent the last message), and a `labels` array (recency bucket `today`/`yesterday`/`this-week`/`older` plus `unread`/`awaiting-reply`/`inmail`/`sponsored`/`starred`/`group`). Use `lastMessage.text` for any judgment calls. ' +
        'Read-only (does not mark anything read). ' +
        'PRESENTATION — render TWO Markdown tables (not prose), each with columns | From | Last message | When | Status |. ' +
        'FIRST a main table from `conversations` (the relevant messages); THEN, only if `outreach` is non-empty, a second table titled "Promotions & InMail" from `outreach`. ' +
        'Keep each table in the EXACT order returned (do NOT re-sort). "From" = participant name as a markdown link to their `url`; "Last message" = one-line preview of `lastMessage.text` (prefix "You: " when `lastMessage.sender` is "me"), ~60 chars; "When" = the recency label; "Status" = the relevant labels as short tags (unread, awaiting-reply, InMail, sponsored) or "—". **Bold** unread rows. Do NOT embed avatar images. End with a one-line summary (e.g. "3 unread, 1 awaiting your reply; 9 cold outreach hidden below").',
      inputSchema: {
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe('Max recent conversations to return (default 25, most-recent-first).')
      },
      outputSchema: {
        status: z.enum(['ok', 'needs_human', 'unavailable']),
        conversations: z.array(z.object(ConversationShape)).optional(),
        outreach: z.array(z.object(ConversationShape)).optional(),
        summary: z.object(SummaryShape).optional(),
        reason: z.string().optional()
      },
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({ limit }) => {
      const target = limit ?? 25

      const { loggedIn, result } = await deps.queue.enqueue(() =>
        deps.session.withFreshContext((page) => collectConversations(page))
      )

      if (!loggedIn) {
        return reply({
          status: 'needs_human',
          reason: 'Not signed in to Networking. Open the Networking MCP app and use "Connect Networking".'
        })
      }

      logAction('STATE_CLASSIFIED', { where: 'list_conversations', state: result?.state })

      if (!result || result.state !== 'AUTHENTICATED' || !result.bodies.length) {
        if (result && needsHuman(result.state)) {
          return reply({
            status: 'needs_human',
            reason: `Networking returned a ${result.state} page. Open the app and resolve it (login/checkpoint).`
          })
        }
        return reply({
          status: 'unavailable',
          reason: `Could not read the inbox (page state: ${result?.state ?? 'UNKNOWN'}).`
        })
      }

      // Parse + dedupe by conversation id across captured batches, then rank.
      const seen = new Set<string>()
      const all: Conversation[] = []
      for (const body of result.bodies) {
        let json: unknown
        try {
          json = JSON.parse(body)
        } catch {
          continue
        }
        for (const c of parseConversations(json)) {
          if (seen.has(c.id)) continue
          seen.add(c.id)
          all.push(c)
        }
      }

      // No filtering — take the most recent `target` threads, then split into the
      // relevant (primary) group and the cold-outreach group, each ordered + labeled.
      const now = Date.now()
      const recent = [...all].sort((a, b) => b.lastActivityAt - a.lastActivityAt).slice(0, target)
      const { primary, outreach } = splitInbox(recent)
      const label = (c: Conversation): LabeledConversation => ({ ...c, labels: conversationLabels(c, now) })
      const conversations = primary.map(label)
      const outreachLabeled = outreach.map(label)

      const summary = {
        total: all.length,
        unread: all.filter((c) => c.unread).length,
        awaitingReply: all.filter((c) => c.awaitingReply).length,
        inmail: all.filter((c) => c.isInMail).length,
        sponsored: all.filter((c) => c.isSponsored).length,
        today: recent.filter((c) => conversationLabels(c, now).includes('today')).length
      }

      logAction('TOOL_CALL', {
        tool: 'list_conversations',
        primary: conversations.length,
        outreach: outreachLabeled.length,
        ...summary
      })

      return reply({ status: 'ok', conversations, outreach: outreachLabeled, summary })
    }
  )
}
