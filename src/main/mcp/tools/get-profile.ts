import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { AppDeps } from '../../deps'
import { isSupportedProfileTarget, readProfile, fetchEducationDetail } from '../../../browser/operations/profile'
import { parseProfile, deriveSlug, segmentEntities, parseEducation } from '../../../domain/profile'
import { parseRscProfile, mergeRscIntoProfile } from '../../../domain/rsc'
import { needsHuman } from '../../../browser/state'
import { logAction } from '../../logging/logger'
import { saveProfileCapture } from '../../dataset'
import { cachedOutcome, TTL } from '../cache'

const NetworkDateSchema = z.object({ year: z.number(), month: z.number().optional() })
const DateRangeSchema = z.object({
  start: NetworkDateSchema.nullable(),
  end: NetworkDateSchema.nullable(),
  isCurrent: z.boolean(),
  raw: z.string().optional()
})
const OrganizationRefSchema = z.object({
  name: z.string(),
  url: z.string().optional(),
  urn: z.string().optional(),
  id: z.string().optional(),
  logoUrl: z.string().optional()
})
const ExperienceSchema = z.object({
  title: z.string(),
  company: OrganizationRefSchema,
  employmentType: z.string().optional(),
  location: z.string().optional(),
  dateRange: DateRangeSchema,
  description: z.string().optional()
})
const EducationSchema = z.object({
  school: OrganizationRefSchema,
  degree: z.string().optional(),
  fieldOfStudy: z.string().optional(),
  dateRange: DateRangeSchema,
  description: z.string().optional()
})

const ProfileShape = {
  url: z.string(),
  name: z.string(),
  slug: z.string().optional(),
  urn: z.string().optional(),
  headline: z.string().optional(),
  location: z.string().optional(),
  imageUrl: z.string().optional(),
  connectionDegree: z.number().optional(),
  about: z.string().optional(),
  currentCompany: OrganizationRefSchema.optional(),
  connectionsCount: z.number().optional(),
  followersCount: z.number().optional(),
  openToWork: z.boolean().optional(),
  hiring: z.boolean().optional(),
  experience: z.array(ExperienceSchema),
  education: z.array(EducationSchema)
}

type Outcome =
  | { status: 'ok'; profile: z.infer<z.ZodObject<typeof ProfileShape>> }
  | { status: 'needs_human'; reason: string }
  | { status: 'unavailable'; reason: string }

function reply(outcome: Outcome): {
  content: { type: 'text'; text: string }[]
  structuredContent: Outcome
} {
  return { content: [{ type: 'text', text: JSON.stringify(outcome) }], structuredContent: outcome }
}

/**
 * get_profile — the first real read tool. Navigates to a profile in the live
 * session, classifies the page, and returns a structured profile. Recoverable,
 * never a dead end: an unauthenticated/checkpoint page returns `needs_human`
 * (so the calling LLM can tell the user to reconnect) rather than failing.
 */
export function registerGetProfile(server: McpServer, deps: AppDeps): void {
  server.registerTool(
    'get_profile',
    {
      title: 'Get Networking Profile',
      description:
        'Fetch a structured networking profile by URL or vanity handle. Returns identity (name, headline, location, handle), the about/summary text, and structured job history (experience) and education. Read-only.',
      inputSchema: {
        target: z
          .string()
          .refine(isSupportedProfileTarget, 'Expected a networking profile URL (/in/<handle>), /in/<handle> path, or bare profile handle.')
          .describe('A networking profile URL, an /in/<handle> path, or a bare vanity handle'),
        fullEducation: z
          .boolean()
          .optional()
          .describe(
            'Fetch the COMPLETE education history instead of the main-page preview. Costs an extra page render (slower); leave off unless you need every school/degree.'
          ),
        refresh: z
          .boolean()
          .optional()
          .describe('Bypass the 24h cache and re-fetch live.')
      },
      outputSchema: {
        status: z.enum(['ok', 'needs_human', 'unavailable']),
        profile: z.object(ProfileShape).optional(),
        reason: z.string().optional()
      },
      annotations: { readOnlyHint: true, openWorldHint: true }
    },
    async ({ target, fullEducation, refresh }) => {
      // Key on the slug when derivable so a handle, an /in/ path, and a full URL
      // (with tracking query params) of the same person all share one cache entry.
      const id = deriveSlug(target) ?? target.trim().toLowerCase()
      const key = `profile:${id}:${fullEducation ? 'full' : 'preview'}`
      const { outcome, cached } = await cachedOutcome(deps.store, key, TTL.profile, refresh, async (): Promise<Outcome> => {
        // The whole fetch — launch a fresh browser context, open the profile, then
        // close it — runs inside the queue so the profile-dir lock serializes calls
        // and each fetch is a reliable "nav #1". (See SessionManager for why.)
        const { loggedIn, result } = await deps.queue.enqueue(() =>
          deps.session.withFreshContext((page) => readProfile(page, target))
        )

        if (!loggedIn) {
          return {
            status: 'needs_human',
            reason: 'Not signed in to Networking. Open the Networking MCP app and use "Connect Networking".'
          }
        }

        logAction('STATE_CLASSIFIED', { where: 'get_profile', state: result?.state })

        if (!result || result.state !== 'AUTHENTICATED' || !result.raw) {
          if (result && needsHuman(result.state)) {
            return {
              status: 'needs_human',
              reason: `Networking returned a ${result.state} page. Open the app and resolve it (login/checkpoint).`
            }
          }
          return {
            status: 'unavailable',
            reason: `Could not read the profile (page state: ${result?.state ?? 'UNKNOWN'}).`
          }
        }

        // Structured-first: RSC fetch owns identity URN + the FULL experience
        // history; the rendered pass fills headline/location/about/education. If
        // the RSC payload was absent, the rendered profile passes through unchanged.
        const dom = parseProfile(result.raw)
        const rsc = parseRscProfile(result.rscMainHtml, result.rscExperienceHtml, result.raw.url)
        const profile = mergeRscIntoProfile(dom, rsc)

        // Opt-in full education: education isn't in the raw RSC bytes, so the
        // complete history needs its own fresh-process render of /details/education/.
        // Best-effort — a failed/empty detail read keeps the main-page preview.
        let educationSource: 'preview' | 'full' = 'preview'
        if (fullEducation) {
          const { result: edu } = await deps.queue.enqueue(() =>
            deps.session.withFreshContext((page) => fetchEducationDetail(page, target))
          )
          const full = segmentEntities(edu?.educationLines ?? [])
            .map(parseEducation)
            .filter((e): e is NonNullable<typeof e> => e !== null)
          if (full.length) {
            profile.education = full
            educationSource = 'full'
          }
        }

        logAction('TOOL_CALL', {
          tool: 'get_profile',
          name: profile.name,
          experience: profile.experience.length,
          education: profile.education.length,
          experienceSource: rsc?.experience.length ? 'rsc' : 'rendered',
          educationSource
        })

        // Accumulate the profile DOM dataset (offline dev/testing). Fire-and-forget
        // so persistence never delays or fails the tool response.
        if (result.html) {
          void saveProfileCapture(profile.slug ?? deriveSlug(result.raw.url) ?? profile.name, result.html, result.raw)
        }

        return { status: 'ok', profile }
      })

      if (cached) logAction('TOOL_CALL', { tool: 'get_profile', cache: 'hit', name: outcome.status === 'ok' ? outcome.profile.name : undefined })
      return reply(outcome)
    }
  )
}
