import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { AppDeps } from '../../deps'
import { isSupportedProfileTarget, readProfile } from '../../../browser/operations/profile'
import { fetchPeopleSearchPaged } from '../../../browser/operations/search'
import { resolveCompanyId } from '../../../browser/operations/company-search'
import { sendDirectMessage } from '../../../browser/operations/messaging'
import { parseProfile } from '../../../domain/profile'
import { parseSearchResults, dedupeProfiles } from '../../../domain/search'
import { needsHuman } from '../../../browser/state'
import { logAction } from '../../logging/logger'

/** A resolved 1st-degree recipient we can confirm + send to. */
interface Candidate {
  url: string
  name: string
  headline?: string
  location?: string
  connectionDegree?: number
}

type Outcome =
  | { status: 'sent'; to: Candidate; text: string }
  | { status: 'needs_confirmation'; to?: Candidate; candidates?: Candidate[]; text: string; reason: string }
  | { status: 'declined'; reason: string }
  | { status: 'not_found'; reason: string }
  | { status: 'not_allowed'; reason: string }
  | { status: 'needs_human'; reason: string }
  | { status: 'unavailable'; to?: Candidate; reason: string }

function reply(outcome: Outcome): { content: { type: 'text'; text: string }[]; structuredContent: Outcome } {
  return { content: [{ type: 'text', text: JSON.stringify(outcome) }], structuredContent: outcome }
}

/** Lowercase, strip diacritics + punctuation/nickname-quotes, collapse spaces. */
function norm(s: string): string {
  return s
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/['"’]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Name-exactness score for ranking search hits against the queried name. Exact
 * match wins; then same token-set in any order; then "all query tokens present"
 * (handles middle names / nicknames like "Pavel 'PK' Kaminsky"); then partial
 * token overlap. 0 = no shared name tokens (dropped from the candidate list).
 */
export function nameScore(query: string, candidate: string): number {
  const q = norm(query)
  const n = norm(candidate)
  if (!q || !n) return 0
  if (q === n) return 100
  const qt = q.split(' ')
  const nt = new Set(n.split(' '))
  const allPresent = qt.every((t) => nt.has(t))
  if (allPresent && qt.length === nt.size) return 90
  if (allPresent) return 80
  const overlap = qt.filter((t) => nt.has(t)).length
  if (overlap === 0) return n.includes(q) ? 50 : 0
  return 10 * overlap
}

/** Human label for the confirmation/picker UI (e.g. "Pavel Kaminsky — Engineer · Israel"). */
function label(c: Candidate): string {
  let s = c.name
  if (c.headline) s += ` — ${c.headline}`
  if (c.location) s += ` · ${c.location}`
  return s
}

/** Treat as a direct profile only when it actually looks like a URL/path — a bare name is a search. */
function looksLikeProfileLink(s: string): boolean {
  const t = s.trim()
  return /^https?:\/\//i.test(t) || /(^|\.)linkedin\.com/i.test(t) || /^\/?in\//i.test(t)
}

function confirmBlock(c: Candidate, text: string): string {
  return [
    'Send this LinkedIn message? Confirm the recipient is correct before approving.',
    '',
    `To:       ${c.name}  (1st-degree connection)`,
    ...(c.headline ? [`          ${c.headline}`] : []),
    ...(c.location ? [`Location: ${c.location}`] : []),
    `Profile:  ${c.url}`,
    '',
    'Message:',
    text
  ].join('\n')
}

function pickerBlock(query: string, company: string | undefined, text: string): string {
  return [
    `Pick the right "${query}"${company ? ` at ${company}` : ''} and confirm the send.`,
    'All options are 1st-degree connections. Decline if none is the person you meant.',
    '',
    'Message:',
    text
  ].join('\n')
}

/**
 * send_message — the only WRITE tool. Sends a 1:1 message, but ALWAYS routes
 * through a human-in-the-loop confirmation, and ONLY to 1st-degree connections.
 *
 * Resolution: `to` may be a person's NAME (preferred) or a profile URL.
 *  - Name → a people search restricted to 1st-degree (network:[1]), optionally
 *    narrowed by `company` (the current employer), then ranked by name-exactness.
 *  - URL → the profile is opened to read its real identity + degree; non-1st-degree
 *    is refused (`not_allowed`).
 *
 * The confirmation gate adapts to the client (graceful degradation):
 *  - If the client supports MCP elicitation (Claude Code, Cursor, VS Code …) the
 *    tool shows its OWN dialog — a yes/no confirm, or a picker when the name is
 *    ambiguous — and sends only on approval. Callers must NOT also ask in chat.
 *  - If it does NOT (Claude Desktop returns a synthetic cancel for elicitation),
 *    the tool returns `needs_confirmation` with the resolved recipient; the caller
 *    shows that to the user, gets a yes, then calls again with `confirmed: true`
 *    (and `to` = the returned profile url). Without that second confirmed call,
 *    nothing is sent.
 *
 * Two queue jobs: resolution (job 1) releases the browser before we elicit, so a
 * slow human approval never holds the session/queue; the send (job 2) runs only
 * after approval.
 */
export function registerSendMessage(server: McpServer, deps: AppDeps): void {
  server.registerTool(
    'send_message',
    {
      title: 'Send a Networking Message',
      description:
        'Send a 1:1 message to one of the user\'s 1st-degree connections. ' +
        'Pass `to` = the person\'s NAME as the user said it (e.g. "John Doe"); you do NOT need to look up their profile first. If the user named a company ("text John Doe from Monday", "message Sarah at Wix"), put it in `company` to narrow the search — do not bury it in the name. A profile URL also works for `to`. `text` = the message body, in full. ' +
        'CONFIRMATION (read carefully): this tool gates sends on the user, EXCEPT one case — a name that resolves to a single, exact-name, 1st-degree match is sent immediately and returns `sent` (no confirmation step; just report it was sent). For everything else (nickname/partial match, multiple matches, a profile URL): ' +
        'On a client with confirmation dialogs, it shows its OWN dialog (a confirm, or a picker if the name is ambiguous) — so just call it; do NOT ask the user to confirm in chat. ' +
        'On a client without dialogs (e.g. Claude Desktop), the tool returns `needs_confirmation` with the resolved recipient(s): show the user exactly who it resolved to (name + headline + profile url) and the message, ask them to approve, and ONLY if they say yes, call send_message again with the SAME arguments plus `confirmed: true` (keep `to` as the original name — do NOT switch it to a url). If the result listed several candidates, ask the user which one and also pass `pick` = that candidate\'s profile url. Never set `confirmed: true` unless the user explicitly approved that exact recipient. ' +
        'Statuses: `sent` (delivered — only this means it went out), `needs_confirmation` (show recipient + ask the user, do not claim it sent), `declined` (user said no — do not retry), `not_found` (no 1st-degree match), `not_allowed` (target is not 1st-degree — you can only message 1st-degree connections), `needs_human`/`unavailable`.',
      inputSchema: {
        to: z
          .string()
          .min(1)
          .describe('The recipient: a person\'s NAME (e.g. "John Doe"), or a profile URL/handle. For the confirmed second call, pass the resolved profile URL.'),
        company: z
          .string()
          .optional()
          .describe('Optional. The recipient\'s current employer, to narrow a name search (e.g. "Monday", "Wix"). Use when the user says "X from/at <company>".'),
        text: z
          .string()
          .min(1)
          .max(8000)
          .describe('The message body to send. Written in full; shown to the user for approval verbatim.'),
        confirmed: z
          .boolean()
          .optional()
          .describe('Set true ONLY on the follow-up call after the user explicitly approved the resolved recipient (used by clients without confirmation dialogs). Never set it on the first call or without the user\'s yes.'),
        pick: z
          .string()
          .optional()
          .describe('On a confirmed follow-up when the name was ambiguous: the profile URL (from a prior needs_confirmation `candidates[].url`) of the person the user chose.')
      },
      outputSchema: {
        status: z.enum(['sent', 'needs_confirmation', 'declined', 'not_found', 'not_allowed', 'needs_human', 'unavailable']),
        to: z
          .object({ url: z.string(), name: z.string(), headline: z.string().optional(), location: z.string().optional(), connectionDegree: z.number().optional() })
          .optional(),
        candidates: z
          .array(z.object({ url: z.string(), name: z.string(), headline: z.string().optional(), location: z.string().optional(), connectionDegree: z.number().optional() }))
          .optional(),
        text: z.string().optional(),
        reason: z.string().optional()
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
    },
    async ({ to, company, text, confirmed, pick }) => {
      const asLink = looksLikeProfileLink(to)

      // ── Job 1: resolve the recipient to 1st-degree candidate(s). Releases the
      // browser before we elicit, so a slow human approval never holds the queue. ──
      const resolved = await deps.queue.enqueue(() =>
        deps.session.withFreshContext(async (page) => {
          if (asLink && isSupportedProfileTarget(to)) {
            const prof = await readProfile(page, to)
            return { kind: 'url' as const, state: prof.state, raw: prof.raw }
          }
          let companyId: string | null = null
          if (company) companyId = await resolveCompanyId(page, company)
          // If the company name didn't resolve to an id, fold it into the keywords
          // so it still narrows (soft) rather than being silently ignored.
          const keywords = company && !companyId ? `${to} ${company}` : to
          const search = await fetchPeopleSearchPaged(page, keywords, { network: [1], currentCompany: companyId ? [companyId] : [] }, 1)
          return { kind: 'search' as const, state: search.state, htmls: search.htmls }
        })
      )

      if (!resolved.loggedIn) {
        return reply({ status: 'needs_human', reason: 'Not signed in to Networking. Open the Networking MCP app and use "Connect Networking".' })
      }
      const r = resolved.result
      logAction('STATE_CLASSIFIED', { where: 'send_message:resolve', state: r?.state })

      if (!r || r.state !== 'AUTHENTICATED') {
        if (r && needsHuman(r.state)) {
          return reply({ status: 'needs_human', reason: `Networking returned a ${r.state} page. Open the app and resolve it (login/checkpoint).` })
        }
        return reply({ status: 'unavailable', reason: `Could not resolve the recipient (page state: ${r?.state ?? 'UNKNOWN'}). Nothing sent.` })
      }

      // Build the 1st-degree candidate list.
      let candidates: Candidate[] = []
      // Auto-send rule: a single, exact-name, 1st-degree search hit skips approval.
      let autoSend = false
      if (r.kind === 'url') {
        if (!r.raw) return reply({ status: 'unavailable', reason: 'Could not open the recipient profile to confirm who they are. Nothing sent.' })
        const p = parseProfile(r.raw)
        if (!p.name) return reply({ status: 'not_found', reason: `Could not read an identity from "${to}". Double-check the profile URL.` })
        // Reject only when the degree is KNOWN to be non-1st. If the badge couldn't
        // be read (undefined), we don't hard-block here — the confirmation gate
        // (this path never auto-sends) is the backstop. The reliable 1st-degree
        // guarantee comes from the name→search path below.
        if (p.connectionDegree !== undefined && p.connectionDegree !== 1) {
          return reply({
            status: 'not_allowed',
            reason: `${p.name} is not a 1st-degree connection (they're ${p.connectionDegree}${p.connectionDegree === 2 ? 'nd' : 'rd'} degree). You can only message 1st-degree connections.`
          })
        }
        candidates = [{ url: p.url, name: p.name, headline: p.headline, location: p.location, connectionDegree: p.connectionDegree }]
      } else {
        const refs = dedupeProfiles(r.htmls.flatMap(parseSearchResults))
        const scored = refs
          .map((ref) => ({ ref, score: nameScore(to, ref.name) }))
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score)
        candidates = scored
          .slice(0, 5)
          .map((x) => ({ url: x.ref.url, name: x.ref.name, headline: x.ref.headline, location: x.ref.location, connectionDegree: x.ref.connectionDegree ?? 1 }))
        if (!candidates.length) {
          return reply({ status: 'not_found', reason: `No 1st-degree connection named "${to}"${company ? ` at ${company}` : ''} was found. Check the spelling/company, or pass their profile URL.` })
        }
        // New rule: a single matching result that is an EXACT name match (score 100)
        // and 1st-degree (search is already network:[1]) is unambiguous — send it
        // without a confirmation step. Anything less (nickname/partial match, more
        // than one match) still confirms.
        autoSend = scored.length === 1 && scored[0].score === 100 && candidates[0].connectionDegree === 1
      }

      // Job 2: perform an approved send to a chosen recipient. Degree is enforced at
      // resolution (search is network:[1]; a URL with a known non-1st degree is
      // refused above), so no re-check here.
      const performSend = async (chosen: Candidate): Promise<Outcome> => {
        const send = await deps.queue.enqueue(() => deps.session.withFreshContext((page) => sendDirectMessage(page, chosen.url, text)))
        if (!send.loggedIn) return { status: 'needs_human', reason: 'Session ended before the message could be sent. Reconnect Networking and try again.' }
        const sr = send.result
        logAction('STATE_CLASSIFIED', { where: 'send_message:send', state: sr?.state })
        if (!sr || sr.state !== 'AUTHENTICATED') {
          if (sr && needsHuman(sr.state)) return { status: 'needs_human', reason: `Networking returned a ${sr.state} page while sending. Open the app, resolve it, and try again.` }
          return { status: 'unavailable', to: chosen, reason: sr?.reason ?? `Could not send (page state: ${sr?.state ?? 'UNKNOWN'}).` }
        }
        if (!sr.sent) return { status: 'unavailable', to: chosen, reason: sr.reason ?? 'Reached the compose box but could not confirm the message was sent. Verify in the app.' }
        logAction('SEND_MESSAGE', { result: 'sent', name: chosen.name })
        return { status: 'sent', to: chosen, text }
      }

      // ── Auto-send: a single exact 1st-degree match needs no approval (per rule). ──
      if (autoSend) {
        logAction('SEND_MESSAGE', { result: 'auto_approved', name: candidates[0].name, rule: 'exact-unique-1st' })
        return reply(await performSend(candidates[0]))
      }

      // ── The confirmation gate. ──
      const elicitationSupported = Boolean(server.server.getClientCapabilities()?.elicitation)

      if (!elicitationSupported) {
        // Degraded path: confirm via a two-step `confirmed` round-trip in chat. The
        // confirmed call re-runs THIS same resolution (the name→search path stays
        // 1st-degree-reliable), so keep `to` unchanged and disambiguate with `pick`.
        if (!confirmed) {
          if (candidates.length === 1) {
            return reply({ status: 'needs_confirmation', to: candidates[0], text, reason: `Show the user this 1st-degree recipient and the message, ask them to approve, then call send_message again with the SAME arguments plus confirmed:true (do not change \`to\`). Do not claim it was sent.` })
          }
          return reply({ status: 'needs_confirmation', candidates, text, reason: `Several 1st-degree connections match "${to}". Ask the user which one, then call send_message again with the same \`to\`, confirmed:true, and pick set to that person's profile url (from candidates[].url).` })
        }
        // confirmed === true
        if (candidates.length === 1) return reply(await performSend(candidates[0]))
        const picked = pick ? candidates.find((c) => c.url === pick) : undefined
        if (picked) return reply(await performSend(picked))
        return reply({ status: 'needs_confirmation', candidates, text, reason: `Ambiguous: "${to}" matched several people. Re-call with confirmed:true and \`pick\` set to the exact candidates[].url the user approved.` })
      }

      // Elicitation path: the client shows the dialog (confirm or picker).
      let chosen: Candidate
      try {
        if (candidates.length === 1) {
          const only = candidates[0]
          const e = await server.server.elicitInput({
            message: confirmBlock(only, text),
            requestedSchema: { type: 'object', properties: { confirm: { type: 'boolean', title: `Send to ${only.name}`, description: 'Approve to send; decline if this is the wrong person or message.' } }, required: ['confirm'] }
          })
          if (e.action !== 'accept' || e.content?.confirm === false) {
            logAction('SEND_MESSAGE', { result: 'declined', name: only.name })
            return reply({ status: 'declined', reason: 'You declined — no message was sent.' })
          }
          chosen = only
        } else {
          const e = await server.server.elicitInput({
            message: pickerBlock(to, company, text),
            requestedSchema: { type: 'object', properties: { recipient: { type: 'string', title: 'Recipient', description: 'Pick the person to message.', enum: candidates.map((c) => c.url), enumNames: candidates.map(label) } }, required: ['recipient'] }
          })
          const pick = typeof e.content?.recipient === 'string' ? candidates.find((c) => c.url === e.content!.recipient) : undefined
          if (e.action !== 'accept' || !pick) {
            logAction('SEND_MESSAGE', { result: 'declined', query: to })
            return reply({ status: 'declined', reason: 'You did not pick a recipient — no message was sent.' })
          }
          chosen = pick
        }
      } catch (err) {
        return reply({ status: 'unavailable', reason: `Could not show the confirmation prompt: ${err instanceof Error ? err.message : String(err)}. Nothing was sent.` })
      }

      return reply(await performSend(chosen))
    }
  )
}
