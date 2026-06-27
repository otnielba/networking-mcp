import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { AppDeps } from '../../deps'
import { fetchCompany, resolveCompanyUniversalName } from '../../../browser/operations/company'
import { parseCompany } from '../../../domain/company'
import { needsHuman } from '../../../browser/state'
import { logAction } from '../../logging/logger'
import { cachedHandler, TTL } from '../cache'

const CompanyLocationSchema = z.object({
  line1: z.string().optional(),
  city: z.string().optional(),
  geographicArea: z.string().optional(),
  postalCode: z.string().optional(),
  country: z.string().optional()
})

const CompanyShape = {
  url: z.string(),
  name: z.string(),
  universalName: z.string().optional(),
  urn: z.string().optional(),
  tagline: z.string().optional(),
  logoUrl: z.string().optional(),
  description: z.string().optional(),
  industry: z.string().optional(),
  website: z.string().optional(),
  employeeCount: z.number().optional(),
  companySize: z.string().optional(),
  followerCount: z.number().optional(),
  companyType: z.string().optional(),
  foundedYear: z.number().optional(),
  headquarters: CompanyLocationSchema.optional(),
  specialties: z.array(z.string()).optional()
}

type Outcome =
  | { status: 'ok'; company: z.infer<z.ZodObject<typeof CompanyShape>> }
  | { status: 'needs_human'; reason: string }
  | { status: 'unavailable'; reason: string }

function reply(outcome: Outcome): {
  content: { type: 'text'; text: string }[]
  structuredContent: Outcome
} {
  return { content: [{ type: 'text', text: JSON.stringify(outcome) }], structuredContent: outcome }
}

/**
 * get_company — the first company-surface read tool. Unlike profiles/search
 * (RSC), the company surface exposes a clean Voyager JSON entity, so this fetches
 * the decorated `/voyager/api/organization/companies` record and parses it into a
 * structured Company (see docs/research/company-surface-investigation.md).
 * Recoverable, never a dead end: an unauthenticated/checkpoint page returns
 * `needs_human`; a non-existent company returns `unavailable`.
 */
export function registerGetCompany(server: McpServer, deps: AppDeps): void {
  server.registerTool(
    'get_company',
    {
      title: 'Get Networking Company',
      description:
        'Fetch a structured networking company by URL or vanity handle. Returns identity (name, tagline, industry, company size, headquarters, website), the about/overview text, follower + employee counts, founding year, specialties, and the canonical company URN. Read-only.',
      inputSchema: {
        target: z
          .string()
          .describe(
            'A networking company URL, a /company/<handle> path, or a bare company handle'
          ),
        refresh: z.boolean().optional().describe('Bypass the 24h cache and re-fetch live.')
      },
      outputSchema: {
        status: z.enum(['ok', 'needs_human', 'unavailable']),
        company: z.object(CompanyShape).optional(),
        reason: z.string().optional()
      },
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    // Key on the company slug (universalName) so a URL, a /company/<slug> path,
    // and a bare handle of the same company all share one 24h cache entry.
    cachedHandler(deps.store, TTL.company, ({ target }) => `company:${resolveCompanyUniversalName(target).toLowerCase()}`, async ({ target }) => {
      const { loggedIn, result } = await deps.queue.enqueue(() =>
        deps.session.withFreshContext((page) => fetchCompany(page, target))
      )

      if (!loggedIn) {
        return reply({
          status: 'needs_human',
          reason: 'Not signed in to Networking. Open the Networking MCP app and use "Connect Networking".'
        })
      }

      logAction('STATE_CLASSIFIED', { where: 'get_company', state: result?.state, status: result?.status })

      if (!result || result.state !== 'AUTHENTICATED') {
        if (result && needsHuman(result.state)) {
          return reply({
            status: 'needs_human',
            reason: `Networking returned a ${result.state} page. Open the app and resolve it (login/checkpoint).`
          })
        }
        return reply({
          status: 'unavailable',
          reason: `Could not read the company (page state: ${result?.state ?? 'UNKNOWN'}).`
        })
      }

      // A 401 mid-call means the session died; a 404 means no such company.
      if (result.status === 401) {
        return reply({
          status: 'needs_human',
          reason: 'Networking rejected the request (session expired). Open the app and reconnect.'
        })
      }
      const company = result.json ? parseCompany(result.json) : null
      if (!company) {
        return reply({
          status: 'unavailable',
          reason:
            result.status === 404
              ? `No networking company found for "${target}".`
              : `Could not read the company (status ${result.status || 'unknown'}).`
        })
      }

      logAction('TOOL_CALL', {
        tool: 'get_company',
        name: company.name,
        urn: company.urn,
        followers: company.followerCount,
        employees: company.employeeCount
      })

      return reply({ status: 'ok', company })
    })
  )
}
