import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { AppDeps } from '../../deps'
import { collectThread } from '../../../browser/operations/messaging'
import {
  parseConversations,
  findConversation,
  threadIdFromConversation,
  parseThread,
  type ConversationThread
} from '../../../domain/conversation'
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

const ThreadShape = {
  id: z.string(),
  url: z.string().optional(),
  participants: z.array(z.object(ParticipantShape)),
  isGroup: z.boolean(),
  messages: z.array(z.object(MessageShape))
}

type Outcome =
  | { status: 'ok'; thread: ConversationThread }
  | { status: 'not_found'; reason: string }
  | { status: 'needs_human'; reason: string }
  | { status: 'unavailable'; reason: string }

function reply(outcome: Outcome): { content: { type: 'text'; text: string }[]; structuredContent: Outcome } {
  return { content: [{ type: 'text', text: JSON.stringify(outcome) }], structuredContent: outcome }
}

/**
 * read_conversation — the full message history of one thread, to answer "what did
 * <person> last say to me?" / "show my conversation with <person>".
 *
 * Resolves `with` (a participant name, or a conversation id from
 * list_conversations) against the inbox, then opens that thread and parses its
 * `messengerMessages` history in chronological order. The inbox list supplies the
 * participant identities + the SELF marker the messages body lacks (see
 * messaging-surface-investigation.md). The name→thread resolution is injected into
 * the browser op so it stays mechanical.
 *
 * NOTE: opening a conversation marks it as read on the target network (same as viewing it
 * normally) — so this is NOT flagged readOnly. It does not send anything.
 */
export function registerReadConversation(server: McpServer, deps: AppDeps): void {
  server.registerTool(
    'read_conversation',
    {
      title: 'Read a Networking Conversation',
      description:
        'Read the full message history of one networking conversation — use this for "what did Shimi last say to me?" or "show my chat with <person>". ' +
        'Pass `with` = the other person\'s name (resolved against your inbox; the most-recent match wins) OR a conversation `id` from list_conversations. ' +
        'Returns the thread participants and `messages` in chronological order (oldest→newest), each with `text`, `sender` (me/them/other), `senderName`, and `sentAt` (epoch ms). ' +
        'IMPORTANT: opening a conversation marks it as READ on the target network (same as if you viewed it yourself) — it does not send anything. ' +
        'Presentation: render the messages as a chat transcript (each line: sender name + message), oldest first; render participant names as markdown links to their `url`; do NOT embed avatar images.',
      inputSchema: {
        with: z
          .string()
          .min(1)
          .describe("The other participant's name, or a conversation id from list_conversations."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe('Max messages to return, most-recent kept (default 50).')
      },
      outputSchema: {
        status: z.enum(['ok', 'not_found', 'needs_human', 'unavailable']),
        thread: z.object(ThreadShape).optional(),
        reason: z.string().optional()
      },
      annotations: { readOnlyHint: false, openWorldHint: true }
    },
    async ({ with: target, limit }) => {
      // Injected resolver: parse the inbox list, find the target conversation, and
      // return its id + thread-id segment (keeps the browser op free of parsing).
      const resolve = (listBody: string): { conversationId: string; threadId: string } | null => {
        let json: unknown
        try {
          json = JSON.parse(listBody)
        } catch {
          return null
        }
        const match = findConversation(parseConversations(json), target)
        const threadId = match ? threadIdFromConversation(match.id) : null
        return match && threadId ? { conversationId: match.id, threadId } : null
      }

      const { loggedIn, result } = await deps.queue.enqueue(() =>
        deps.session.withFreshContext((page) => collectThread(page, resolve))
      )

      if (!loggedIn) {
        return reply({
          status: 'needs_human',
          reason: 'Not signed in to Networking. Open the Networking MCP app and use "Connect Networking".'
        })
      }

      logAction('STATE_CLASSIFIED', { where: 'read_conversation', state: result?.state })

      if (!result || result.state !== 'AUTHENTICATED') {
        if (result && needsHuman(result.state)) {
          return reply({
            status: 'needs_human',
            reason: `Networking returned a ${result.state} page. Open the app and resolve it (login/checkpoint).`
          })
        }
        return reply({
          status: 'unavailable',
          reason: `Could not read messages (page state: ${result?.state ?? 'UNKNOWN'}).`
        })
      }

      if (!result.conversationId || !result.listBody) {
        return reply({
          status: 'not_found',
          reason: `No conversation matching "${target}" was found in your recent inbox. Try list_conversations first, or a different name/id.`
        })
      }

      if (!result.messageBodies.length) {
        return reply({
          status: 'unavailable',
          reason: 'Found the conversation but could not load its messages. Try again.'
        })
      }

      let listJson: unknown
      try {
        listJson = JSON.parse(result.listBody)
      } catch {
        return reply({ status: 'unavailable', reason: 'Could not parse the inbox response.' })
      }

      // Merge + dedupe messages across captured bodies (by text+sentAt), chronological.
      const seen = new Set<string>()
      const messages: ConversationThread['messages'] = []
      let base: ConversationThread | null = null
      for (const body of result.messageBodies) {
        let msgJson: unknown
        try {
          msgJson = JSON.parse(body)
        } catch {
          continue
        }
        const thread = parseThread(listJson, msgJson, result.conversationId)
        if (!thread) continue
        if (!base) base = thread
        for (const m of thread.messages) {
          const key = `${m.sentAt}|${m.text}`
          if (seen.has(key)) continue
          seen.add(key)
          messages.push(m)
        }
      }

      if (!base) {
        return reply({ status: 'unavailable', reason: 'Could not parse the conversation messages.' })
      }

      messages.sort((a, b) => a.sentAt - b.sentAt)
      // Keep the most-recent `limit` messages, preserving chronological order.
      const kept = messages.slice(Math.max(0, messages.length - (limit ?? 50)))
      const thread: ConversationThread = { ...base, messages: kept }

      logAction('READ_MESSAGES', { tool: 'read_conversation', id: thread.id, count: kept.length })

      return reply({ status: 'ok', thread })
    }
  )
}
