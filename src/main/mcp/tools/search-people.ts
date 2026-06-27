import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { AppDeps } from '../../deps'
import { fetchPeopleSearchPaged } from '../../../browser/operations/search'
import { resolveCompanyId } from '../../../browser/operations/company-search'
import { parseSearchResults, dedupeProfiles } from '../../../domain/search'
import { resolveGeo } from '../../../domain/company-filters'
import { needsHuman } from '../../../browser/state'
import { logAction } from '../../logging/logger'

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
  | { status: 'ok'; results: z.infer<z.ZodObject<typeof ProfileRefShape>>[]; count: number; appliedFilters?: Record<string, string[]>; unresolvedFilters?: string[] }
  | { status: 'needs_human'; reason: string }
  | { status: 'unavailable'; reason: string }

function reply(outcome: Outcome): {
  content: { type: 'text'; text: string }[]
  structuredContent: Outcome
} {
  return { content: [{ type: 'text', text: JSON.stringify(outcome) }], structuredContent: outcome }
}

/**
 * search_people — find people by keyword, with an optional connection-degree
 * filter. Search is RSC-first (see search-surface-investigation.md): a raw
 * authenticated fetch of the results page, parsed into ProfileRefs — the same
 * person model get_profile returns, at lower fidelity. Read-only and recoverable:
 * an unauthenticated/checkpoint page returns `needs_human` rather than failing.
 *
 * Filters: `network` (connection degree); the keyword facets `firstName` /
 * `lastName` / `title`; and the id facets `location` (HQ geo — same geo-id space
 * as get_company, name-resolved with raw-id passthrough) and `currentCompany` /
 * `pastCompany` (company name resolved to its id via a company search, or a raw
 * id). Unresolvable values are reported in `unresolvedFilters`. `imageUrl` is
 * returned but not rendered: Claude Desktop won't display image blocks inline — a
 * real photo card is the deferred MCP Apps work (ROADMAP debt).
 */
export function registerSearchPeople(server: McpServer, deps: AppDeps): void {
  server.registerTool(
    'search_people',
    {
      title: 'Search Networking People',
      description:
        'Search Networking for people by keywords (name, title, company, skills…), optionally filtered by name, title, location, current/past company, and connection degree. Returns a ranked list of matching profiles — each with name, headline, location, connection degree, the profile `url`, and an `imageUrl`. Ready to pass to get_profile for full detail. Read-only. ' +
        'Presentation: render the results as a clean list of text cards — for each, the name as a markdown link to `url`, then headline · location · connection degree. Do NOT embed the avatar as a markdown image (Claude Desktop will not load it and shows a broken "Show Image" box). If `unresolvedFilters` is non-empty, tell the user which filter values were not recognized.',
      inputSchema: {
        keywords: z
          .string()
          .describe('Free-text query — e.g. "founder AI infrastructure", "react developer Berlin"'),
        network: z
          .array(z.number().int().min(1).max(3))
          .optional()
          .describe('Filter by connection degree: 1 = 1st, 2 = 2nd, 3 = 3rd+. Omit for all degrees.'),
        firstName: z.string().optional().describe('Filter by first name (e.g. "Shimi").'),
        lastName: z.string().optional().describe('Filter by last name (e.g. "Cohen").'),
        title: z.string().optional().describe('Filter by current job title (e.g. "data analyst", "VP Engineering").'),
        location: z
          .array(z.string())
          .optional()
          .describe('Filter by location — e.g. ["Israel"], ["United States","United Kingdom"]. A country/region name or a raw network geo id. Multiple = any-of. Coverage is countries + major regions; for a specific city not recognized, pass its raw geo id.'),
        currentCompany: z
          .array(z.string())
          .optional()
          .describe('Filter by CURRENT employer — e.g. ["Wix"], ["Google","Meta"]. A company name (resolved to its network id via a company search) or a raw company id. Multiple = any-of.'),
        pastCompany: z
          .array(z.string())
          .optional()
          .describe('Filter by PAST employer — same format as currentCompany.'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe(
            'Max results to return (1–50). Omit or pass ≤10 for just the first page (~10, one fetch). Higher values page through additional results (up to 5 pages) with human-like pacing — slower, and best used only when the first page is not enough.'
          )
      },
      outputSchema: {
        status: z.enum(['ok', 'needs_human', 'unavailable']),
        results: z.array(z.object(ProfileRefShape)).optional(),
        count: z.number().optional(),
        appliedFilters: z.record(z.string(), z.array(z.string())).optional(),
        unresolvedFilters: z.array(z.string()).optional(),
        reason: z.string().optional()
      },
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    // Search results are never cached (policy: only person/company profiles are):
    // results shift with query, filters, and paging, so every call reads live.
    async ({ keywords, network, firstName, lastName, title, location, currentCompany, pastCompany, limit }) => {
      // Location resolves purely (curated geo table); company names need a live
      // company search, so they resolve inside the fresh context below.
      const unresolved: string[] = []
      const geoIds: string[] = []
      for (const l of location ?? []) {
        const id = resolveGeo(l)
        if (id) geoIds.push(id)
        else unresolved.push(`location:${l}`)
      }
      const currentCompanyIds: string[] = []
      const pastCompanyIds: string[] = []

      // Default (no limit, or ≤10) is a single page; >10 pages through up to 5.
      const maxPages = limit ? Math.min(5, Math.ceil(limit / 10)) : 1

      const { loggedIn, result } = await deps.queue.enqueue(() =>
        deps.session.withFreshContext(async (page) => {
          for (const term of currentCompany ?? []) {
            const id = await resolveCompanyId(page, term)
            if (id) currentCompanyIds.push(id)
            else unresolved.push(`currentCompany:${term}`)
          }
          for (const term of pastCompany ?? []) {
            const id = await resolveCompanyId(page, term)
            if (id) pastCompanyIds.push(id)
            else unresolved.push(`pastCompany:${term}`)
          }
          return fetchPeopleSearchPaged(
            page,
            keywords,
            {
              network,
              firstName,
              lastName,
              title,
              geoUrn: geoIds,
              currentCompany: currentCompanyIds,
              pastCompany: pastCompanyIds
            },
            maxPages
          )
        })
      )

      if (!loggedIn) {
        return reply({
          status: 'needs_human',
          reason: 'Not signed in to Networking. Open the Networking MCP app and use "Connect Networking".'
        })
      }

      logAction('STATE_CLASSIFIED', { where: 'search_people', state: result?.state })

      if (!result || result.state !== 'AUTHENTICATED' || !result.htmls.length) {
        if (result && needsHuman(result.state)) {
          return reply({
            status: 'needs_human',
            reason: `Networking returned a ${result.state} page. Open the app and resolve it (login/checkpoint).`
          })
        }
        return reply({
          status: 'unavailable',
          reason: `Could not run the search (page state: ${result?.state ?? 'UNKNOWN'}).`
        })
      }

      let results = dedupeProfiles(result.htmls.flatMap(parseSearchResults))
      if (typeof limit === 'number') results = results.slice(0, limit)

      const appliedFilters: Record<string, string[]> = {}
      if (network?.length) appliedFilters.network = network.map(String)
      if (firstName) appliedFilters.firstName = [firstName]
      if (lastName) appliedFilters.lastName = [lastName]
      if (title) appliedFilters.title = [title]
      if (geoIds.length) appliedFilters.geoUrn = geoIds
      if (currentCompanyIds.length) appliedFilters.currentCompany = currentCompanyIds
      if (pastCompanyIds.length) appliedFilters.pastCompany = pastCompanyIds

      logAction('TOOL_CALL', {
        tool: 'search_people',
        keywords,
        filters: { network, firstName, lastName, title, geoIds, currentCompanyIds, pastCompanyIds },
        count: results.length
      })

      return reply({
        status: 'ok',
        results,
        count: results.length,
        ...(Object.keys(appliedFilters).length ? { appliedFilters } : {}),
        ...(unresolved.length ? { unresolvedFilters: unresolved } : {})
      })
    }
  )
}
