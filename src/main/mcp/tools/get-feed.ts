import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { AppDeps } from '../../deps'
import { collectFeed } from '../../../browser/operations/feed'
import { parseFeed, parseFeedPagination, dedupeFeedPosts } from '../../../domain/feed'
import { needsHuman } from '../../../browser/state'
import { logAction } from '../../logging/logger'

const FeedAuthorShape = {
  name: z.string(),
  url: z.string().optional(),
  slug: z.string().optional(),
  headline: z.string().optional(),
  connectionDegree: z.number().optional(),
  imageUrl: z.string().optional()
}

const FeedPostShape = {
  activityUrn: z.string().optional(),
  url: z.string().optional(),
  author: z.object(FeedAuthorShape),
  text: z.string(),
  postedAt: z.string().optional(),
  edited: z.boolean().optional()
}

type Outcome =
  | { status: 'ok'; posts: z.infer<z.ZodObject<typeof FeedPostShape>>[]; count: number }
  | { status: 'needs_human'; reason: string }
  | { status: 'unavailable'; reason: string }

function reply(outcome: Outcome): {
  content: { type: 'text'; text: string }[]
  structuredContent: Outcome
} {
  return { content: [{ type: 'text', text: JSON.stringify(outcome) }], structuredContent: outcome }
}

/**
 * get_feed — the home feed as clean structured content for the client to
 * summarize. Thin by design (we don't bundle an LLM): it returns each post's
 * author + body text + relative time, letting Claude do the summarizing.
 * RSC-first (see feed-surface-investigation.md): the rendered feed is scrolled
 * like a human, and the initial document plus each scroll-triggered SDUI
 * pagination flight are parsed + deduped — no Voyager, no fragile DOM scraping.
 * Read-only and recoverable: an unauthenticated/checkpoint page returns
 * `needs_human` rather than failing.
 */
export function registerGetFeed(server: McpServer, deps: AppDeps): void {
  server.registerTool(
    'get_feed',
    {
      title: 'Get Networking Feed',
      description:
        'Fetch recent posts from your networking home feed as clean structured content — each with the author (name, headline, profile url), the post text, and a relative timestamp. Use this to answer "what happened on my feed today?" — YOU do the summarizing from the returned posts. Reads ~10 posts by default by scrolling the feed (a few seconds, human-paced). Read-only. ' +
        'Presentation: summarize the highlights, or render a clean list — for each, the author name as a markdown link to their profile `url`, the relative time, then the post text. Do NOT embed avatars as markdown images (Claude Desktop will not load them).',
      inputSchema: {
        limit: z
          .number()
          .int()
          .min(1)
          .max(30)
          .optional()
          .describe('How many posts to return (default 10). More posts = more scrolling = slower.')
      },
      outputSchema: {
        status: z.enum(['ok', 'needs_human', 'unavailable']),
        posts: z.array(z.object(FeedPostShape)).optional(),
        count: z.number().optional(),
        reason: z.string().optional()
      },
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({ limit }) => {
      const target = limit ?? 10
      // The initial document yields ~2 posts and each scroll-pagination flight ~3–4
      // NET new posts after dedupe, so ceil((target+2)/4) batches comfortably clears
      // the target; we then trim to exactly `target`. (Scrolling is capped inside.)
      const targetBatches = Math.max(1, Math.ceil((target + 2) / 4))

      const { loggedIn, result } = await deps.queue.enqueue(() =>
        deps.session.withFreshContext((page) => collectFeed(page, { targetBatches }))
      )

      if (!loggedIn) {
        return reply({
          status: 'needs_human',
          reason: 'Not signed in to Networking. Open the Networking MCP app and use "Connect Networking".'
        })
      }

      logAction('STATE_CLASSIFIED', { where: 'get_feed', state: result?.state })

      if (!result || result.state !== 'AUTHENTICATED' || (!result.initialHtml && !result.paginationBodies.length)) {
        if (result && needsHuman(result.state)) {
          return reply({
            status: 'needs_human',
            reason: `Networking returned a ${result.state} page. Open the app and resolve it (login/checkpoint).`
          })
        }
        return reply({
          status: 'unavailable',
          reason: `Could not read the feed (page state: ${result?.state ?? 'UNKNOWN'}).`
        })
      }

      // Merge the initial document with the scroll-captured pagination flights,
      // in feed order, deduped by activity URN; then trim to the requested count.
      const merged = dedupeFeedPosts([
        ...(result.initialHtml ? parseFeed(result.initialHtml) : []),
        ...result.paginationBodies.flatMap(parseFeedPagination)
      ])
      const posts = merged.slice(0, target)

      logAction('TOOL_CALL', { tool: 'get_feed', count: posts.length, batches: result.paginationBodies.length })

      return reply({ status: 'ok', posts, count: posts.length })
    }
  )
}
