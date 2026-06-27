import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { AppDeps } from '../../deps'
import { fetchCompanySearchPaged } from '../../../browser/operations/company-search'
import { parseCompanySearchResults, dedupeCompanies } from '../../../domain/company-search'
import { resolveCompanySize, resolveIndustry, resolveGeo } from '../../../domain/company-filters'
import { needsHuman } from '../../../browser/state'
import { logAction } from '../../logging/logger'

/** CompanyRef — the lightweight org identity card, the company analogue of ProfileRef. */
const CompanyRefShape = {
  url: z.string(),
  name: z.string(),
  universalName: z.string().optional(),
  urn: z.string().optional(),
  tagline: z.string().optional(),
  logoUrl: z.string().optional()
}

type Outcome =
  | { status: 'ok'; results: z.infer<z.ZodObject<typeof CompanyRefShape>>[]; count: number; appliedFilters?: Record<string, string[]>; unresolvedFilters?: string[] }
  | { status: 'needs_human'; reason: string }
  | { status: 'unavailable'; reason: string }

function reply(outcome: Outcome): {
  content: { type: 'text'; text: string }[]
  structuredContent: Outcome
} {
  return { content: [{ type: 'text', text: JSON.stringify(outcome) }], structuredContent: outcome }
}

/**
 * search_companies — find companies by keyword, the company analogue of
 * search_people. Company search is RSC-first (see
 * company-search-surface-investigation.md): a raw authenticated fetch of the
 * results page, parsed into lightweight CompanyRefs (name, handle, URN) — each
 * ready to pass to get_company for the full record. Read-only and recoverable: an
 * unauthenticated/checkpoint page returns `needs_human` rather than failing.
 *
 * Filters (all optional, all multi-select): `industry` (name or network industry
 * id), `location` (country/region name or geo id), `companySize` (employee
 * bracket). Names are resolved to the target network's ids by src/domain/company-filters.ts;
 * anything unresolvable is reported back in `unresolvedFilters` rather than
 * silently dropped. (Location coverage is countries + major regions; a city/metro
 * not in the set is reachable by passing its raw geo id.)
 */
export function registerSearchCompanies(server: McpServer, deps: AppDeps): void {
  server.registerTool(
    'search_companies',
    {
      title: 'Search Networking Companies',
      description:
        'Search Networking for companies/organizations, optionally filtered by industry, location (HQ), and company size. Returns a ranked list of matching companies — each a lightweight reference with the company name, its vanity handle (`universalName`), the company URN, and the canonical company `url`. Pass a result to get_company for the full record (industry, size, HQ, followers, about). Read-only. ' +
        'CHOOSING FILTERS — prefer structured filters over keywords for a CATEGORY/SEGMENT query. "20 Israeli cyber companies" → industry: ["cyber security"], location: ["Israel"] with EMPTY/short keywords — NOT keywords: "cyber". Keyword search matches the literal string and returns noise (multinationals with a local office, consultancies, MSSPs, job boards). Use `keywords` only for a specific company NAME, or a niche with no matching industry. ' +
        'Presentation: render the results as a clean list of text cards — for each, the company name as a markdown link to `url`. Then suggest get_company on the promising ones for full detail. If `unresolvedFilters` is non-empty, tell the user which filter values were not recognized (and retry with a corrected industry/location name rather than falling back to keywords).',
      inputSchema: {
        keywords: z
          .string()
          .describe('Free-text query — e.g. "AI infrastructure", "climate fintech", "robotics"'),
        industry: z
          .array(z.string())
          .optional()
          .describe('Filter by industry — e.g. ["Software Development"], ["Financial Services","Venture Capital"]. A network industry name (fuzzy-matched) or a raw numeric industry id. Multiple = any-of.'),
        location: z
          .array(z.string())
          .optional()
          .describe('Filter by company HQ location — e.g. ["Israel"], ["United States","United Kingdom"]. A country/region name or a raw network geo id. Multiple = any-of. Coverage is countries + major regions; for a specific city not recognized, pass its raw geo id.'),
        companySize: z
          .array(z.string())
          .optional()
          .describe('Filter by employee-count bracket — e.g. ["11-50"], ["1001-5000","10001+"]. Accepts "Self-employed", "1-10", "11-50", "51-200", "201-500", "501-1000", "1001-5000", "5001-10000", "10001+". Multiple = any-of.'),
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
        results: z.array(z.object(CompanyRefShape)).optional(),
        count: z.number().optional(),
        appliedFilters: z.record(z.string(), z.array(z.string())).optional(),
        unresolvedFilters: z.array(z.string()).optional(),
        reason: z.string().optional()
      },
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    // Search results are never cached (policy: only person/company profiles are):
    // results shift with query, filters, and paging, so every call reads live.
    async ({ keywords, industry, location, companySize, limit }) => {
      // Resolve human filter names → network tokens; collect anything unresolvable.
      const unresolved: string[] = []
      const sizeCodes: string[] = []
      for (const s of companySize ?? []) {
        const code = resolveCompanySize(s)
        if (code) sizeCodes.push(code)
        else unresolved.push(`companySize:${s}`)
      }
      const industryIds: number[] = []
      for (const i of industry ?? []) {
        const id = resolveIndustry(i)
        if (id != null) industryIds.push(id)
        else unresolved.push(`industry:${i}`)
      }
      const geoIds: string[] = []
      for (const l of location ?? []) {
        const id = resolveGeo(l)
        if (id) geoIds.push(id)
        else unresolved.push(`location:${l}`)
      }
      const filters = { size: sizeCodes, industry: industryIds, geo: geoIds }

      // Default (no limit, or ≤10) is a single page; >10 pages through up to 5.
      const maxPages = limit ? Math.min(5, Math.ceil(limit / 10)) : 1

      const { loggedIn, result } = await deps.queue.enqueue(() =>
        deps.session.withFreshContext((page) => fetchCompanySearchPaged(page, keywords, filters, maxPages))
      )

      if (!loggedIn) {
        return reply({
          status: 'needs_human',
          reason: 'Not signed in to Networking. Open the Networking MCP app and use "Connect Networking".'
        })
      }

      logAction('STATE_CLASSIFIED', { where: 'search_companies', state: result?.state })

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

      let results = dedupeCompanies(result.htmls.flatMap(parseCompanySearchResults))
      if (typeof limit === 'number') results = results.slice(0, limit)

      const appliedFilters: Record<string, string[]> = {}
      if (sizeCodes.length) appliedFilters.companySize = sizeCodes
      if (industryIds.length) appliedFilters.industry = industryIds.map(String)
      if (geoIds.length) appliedFilters.companyHqGeo = geoIds

      logAction('TOOL_CALL', { tool: 'search_companies', keywords, filters, count: results.length })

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
