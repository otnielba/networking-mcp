import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { AppDeps } from '../../deps'
import { fetchPeopleSearch } from '../../../browser/operations/search'
import { fetchProfileUrn, isSupportedProfileTarget } from '../../../browser/operations/profile'
import { parseSearchResults } from '../../../domain/search'
import { needsHuman } from '../../../browser/state'
import { logAction } from '../../logging/logger'
import { cachedHandler, TTL } from '../cache'

/** ProfileRef — the lightweight identity card every people surface yields. */
const ProfileRefShape = {
  url: z.string(),
  name: z.string(),
  slug: z.string().optional(),
  urn: z.string().optional(),
  headline: z.string().optional(),
  location: z.string().optional(),
  imageUrl: z.string().optional(),
  connectionDegree: z.number().optional()
}

type Outcome =
  | { status: 'ok'; results: z.infer<z.ZodObject<typeof ProfileRefShape>>[]; count: number; urn: string }
  | { status: 'needs_human'; reason: string }
  | { status: 'unavailable'; reason: string }

function reply(outcome: Outcome): {
  content: { type: 'text'; text: string }[]
  structuredContent: Outcome
} {
  return { content: [{ type: 'text', text: JSON.stringify(outcome) }], structuredContent: outcome }
}

/** A raw member URN id (`ACoA…`) embedded in the target, or null. */
function memberUrnFromTarget(target: string): string | null {
  return target.match(/ACoA[A-Za-z0-9_-]+/)?.[0] ?? null
}

/**
 * get_mutual_connections — list the people you and a given profile both know.
 * Mechanically this is the target network's mutual-connections search: a people search
 * with `connectionOf=[<their member URN>]` and `network=["F"]` (your 1st-degree
 * who are also theirs). RSC-first like search_people (see
 * search-surface-investigation.md): we resolve the profile to its member URN with
 * one raw GET, then a second raw fetch of the filtered results, parsed into
 * ProfileRefs — the same person model get_profile returns, at lower fidelity.
 * Read-only and recoverable: an unauthenticated/checkpoint page returns
 * `needs_human` rather than failing.
 */
export function registerGetMutualConnections(server: McpServer, deps: AppDeps): void {
  server.registerTool(
    'get_mutual_connections',
    {
      title: 'Get Networking Mutual Connections',
      description:
        'List the mutual connections between you and another person — the people you both know (your 1st-degree connections who are also connected to them). Pass the target as a profile URL, an /in/<handle> path, a bare vanity handle, or a member URN (ACoA…). Optionally narrow with `keywords` (e.g. "founder", "Google") to find mutuals matching a term. Returns a ranked list of profiles — each with name, headline, location, connection degree, the profile `url`, and an `imageUrl`. Ready to pass to get_profile for full detail. Read-only. ' +
        'Presentation: render the results as a clean list of text cards — for each, the name as a markdown link to `url`, then headline · location. Do NOT embed the avatar as a markdown image (Claude Desktop will not load it and shows a broken "Show Image" box).',
      inputSchema: {
        target: z
          .string()
          .refine(
            (target) => Boolean(memberUrnFromTarget(target)) || isSupportedProfileTarget(target),
            'Expected a networking profile URL (/in/<handle>), /in/<handle> path, bare profile handle, or member URN.'
          )
          .describe('The other person: a networking profile URL, an /in/<handle> path, a bare vanity handle, or a member URN (ACoA…).'),
        keywords: z
          .string()
          .optional()
          .describe('Optional free-text filter — only return mutual connections matching this term (e.g. "founder", "Wix", "Berlin").'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(10)
          .optional()
          .describe('Max results to return (1–10, one page). Defaults to all results on the first page.'),
        refresh: z.boolean().optional().describe('Bypass the 1h cache and re-fetch live.')
      },
      outputSchema: {
        status: z.enum(['ok', 'needs_human', 'unavailable']),
        results: z.array(z.object(ProfileRefShape)).optional(),
        count: z.number().optional(),
        urn: z.string().optional(),
        reason: z.string().optional()
      },
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    cachedHandler(
      deps.store,
      TTL.mutuals,
      ({ target, keywords, limit }) => `mutuals:${JSON.stringify({ target: target.trim().toLowerCase(), keywords, limit })}`,
      async ({ target, keywords, limit }) => {
      const { loggedIn, result } = await deps.queue.enqueue(() =>
        deps.session.withFreshContext(async (page) => {
          // A raw URN target skips the resolve fetch; otherwise one raw GET of the
          // profile recovers its member URN (the `connectionOf` facet id).
          const direct = memberUrnFromTarget(target)
          const resolved = direct ? { state: 'AUTHENTICATED' as const, urn: direct } : await fetchProfileUrn(page.context(), target)
          if (resolved.state !== 'AUTHENTICATED') return { urn: null, state: resolved.state, search: null }
          if (!resolved.urn) return { urn: null, state: resolved.state, search: null }
          const search = await fetchPeopleSearch(page, keywords ?? '', {
            network: [1],
            connectionOf: [resolved.urn]
          })
          return { urn: resolved.urn, state: resolved.state, search }
        })
      )

      if (!loggedIn) {
        return reply({
          status: 'needs_human',
          reason: 'Not signed in to Networking. Open the Networking MCP app and use "Connect Networking".'
        })
      }

      logAction('STATE_CLASSIFIED', { where: 'get_mutual_connections', state: result?.search?.state ?? result?.state })

      // Resolved the profile but no URN — likely a private/redirected profile, not a session problem.
      if (result && result.state === 'AUTHENTICATED' && !result.urn) {
        return reply({
          status: 'unavailable',
          reason: 'Could not determine the profile’s member id (it may be private, deleted, or out of network).'
        })
      }

      const search = result?.search
      if (!search || search.state !== 'AUTHENTICATED' || !search.html) {
        const state = search?.state ?? result?.state
        if (state && needsHuman(state)) {
          return reply({
            status: 'needs_human',
            reason: `Networking returned a ${state} page. Open the app and resolve it (login/checkpoint).`
          })
        }
        return reply({
          status: 'unavailable',
          reason: `Could not list mutual connections (page state: ${state ?? 'UNKNOWN'}).`
        })
      }

      let results = parseSearchResults(search.html)
      if (typeof limit === 'number') results = results.slice(0, limit)

      logAction('TOOL_CALL', {
        tool: 'get_mutual_connections',
        urn: result?.urn,
        keywords,
        count: results.length
      })

      return reply({ status: 'ok', results, count: results.length, urn: result!.urn! })
    })
  )
}
