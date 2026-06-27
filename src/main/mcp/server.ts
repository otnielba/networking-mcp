import { randomUUID } from 'node:crypto'
import express from 'express'
import type { Server as HttpServer } from 'node:http'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js'
import { APP_NAME, APP_VERSION, MCP_HOST, MCP_PORT, MCP_PATH } from '../../shared/config'
import { logAction, logger } from '../logging/logger'
import type { AppDeps } from '../deps'
import { registerPing } from './tools/ping'
import { registerGetProfile } from './tools/get-profile'
import { registerGetCompany } from './tools/get-company'
import { registerSearchPeople } from './tools/search-people'
import { registerSearchCompanies } from './tools/search-companies'
import { registerGetMutualConnections } from './tools/get-mutual-connections'
import { registerGetFeed } from './tools/get-feed'
import { registerListConversations } from './tools/list-conversations'
import { registerReadConversation } from './tools/read-conversation'
import { registerSendMessage } from './tools/send-message'

/**
 * Builds a fresh MCP server instance with all tools registered.
 * One instance is created per client session (the documented Streamable HTTP
 * pattern); all instances share the same AppDeps singletons.
 */
/**
 * Server-level guidance sent to the client on connect (MCP `instructions`). Two
 * behaviours we want across every tool: keep responses results-first (the user
 * reported play-by-play narration of tool calls as noise), and prefer the
 * structured search filters over keyword matching for category queries (keyword
 * search is literal and noisy). Kept short on purpose — long instructions get
 * ignored.
 */
const SERVER_INSTRUCTIONS = `Networking MCP exposes tools over the user's own professional-network session. All are read-only except send_message, which writes. send_message shows the user its OWN confirmation dialog — so do not add your own "shall I send?" question in chat; just call it and let the dialog gate the send.

Style — be concise and results-first:
- Do NOT narrate intermediate steps, name the specific tools you call, or explain filter-resolution mechanics. The user wants the answer, not a play-by-play.
- Present the final result as a clean list and stop. Only surface a tool limitation when it actually blocks the request.

Choosing search filters — prefer STRUCTURED filters over keywords:
- For a category/segment query (e.g. "cyber companies in Israel", "fintech startups in London"), put the segment in the \`industry\` filter and the place in \`location\` (and use \`companySize\` when relevant) — do NOT put the category in \`keywords\`. Keyword search matches the literal string and returns noise (multinationals with a local office, consultancies, job boards).
- Reserve \`keywords\` for a specific company/person name, or a niche with no matching industry.
- For people, prefer \`title\` / \`currentCompany\` / \`location\` / \`network\` over stuffing everything into \`keywords\`.`

function buildMcpServer(deps: AppDeps): McpServer {
  const server = new McpServer(
    { name: APP_NAME, version: APP_VERSION },
    { capabilities: { logging: {} }, instructions: SERVER_INSTRUCTIONS }
  )
  registerPing(server)
  registerGetProfile(server, deps)
  registerGetCompany(server, deps)
  registerSearchPeople(server, deps)
  registerSearchCompanies(server, deps)
  registerGetMutualConnections(server, deps)
  registerGetFeed(server, deps)
  registerListConversations(server, deps)
  registerReadConversation(server, deps)
  registerSendMessage(server, deps)
  return server
}

export interface DaemonServer {
  close: () => Promise<void>
}

/**
 * Browser clients attach an Origin header; Node MCP clients/bridges generally do
 * not. Missing Origin is allowed, but an explicit cross-site Origin is rejected
 * so an arbitrary webpage cannot drive the local MCP endpoint through the
 * user's browser.
 */
export function isAllowedMcpOrigin(origin: string | undefined): boolean {
  if (!origin) return true
  try {
    const host = new URL(origin).hostname.toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
  } catch {
    return false
  }
}

/**
 * Starts the Streamable HTTP MCP endpoint on 127.0.0.1.
 *
 * Session model: the first POST is an `initialize` request (no session id) ->
 * we mint a transport + server and remember it by session id. Subsequent POST/GET/
 * DELETE carry the `mcp-session-id` header and reuse that transport.
 */
export async function startMcpServer(deps: AppDeps): Promise<DaemonServer> {
  const app = express()
  app.use((req, res, next) => {
    const origin = Array.isArray(req.headers.origin) ? req.headers.origin[0] : req.headers.origin
    if (!isAllowedMcpOrigin(origin)) {
      res.status(403).send('Forbidden origin')
      return
    }
    next()
  })
  app.use(express.json({ limit: '1mb' }))

  const transports = new Map<string, StreamableHTTPServerTransport>()

  // Sends a JSON-RPC internal-error response if nothing has been written yet.
  // Without this, an awaited handler rejection under Express 5 leaves the
  // response unsent and the client hangs until socket timeout.
  const failRequest = (res: express.Response, err: unknown): void => {
    logger.error({ err: String(err) }, 'MCP request handler failed')
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal server error' },
        id: null
      })
    }
  }

  app.post(MCP_PATH, async (req, res) => {
    try {
      const sessionId = req.headers['mcp-session-id'] as string | undefined

      let transport = sessionId ? transports.get(sessionId) : undefined

      if (!transport && !sessionId && isInitializeRequest(req.body)) {
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sid) => {
            transports.set(sid, transport!)
            logAction('MCP_SESSION_OPEN', { sessionId: sid })
          }
        })
        transport.onclose = () => {
          if (transport!.sessionId) {
            transports.delete(transport!.sessionId)
            logAction('MCP_SESSION_CLOSE', { sessionId: transport!.sessionId })
          }
        }
        await buildMcpServer(deps).connect(transport)
      } else if (!transport) {
        res.status(400).json({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Bad Request: no valid session ID provided' },
          id: null
        })
        return
      }

      await transport.handleRequest(req, res, req.body)
    } catch (err) {
      failRequest(res, err)
    }
  })

  // GET (server->client SSE stream) and DELETE (end session) reuse the session transport.
  const handleSessionRequest = async (req: express.Request, res: express.Response): Promise<void> => {
    try {
      const sessionId = req.headers['mcp-session-id'] as string | undefined
      const transport = sessionId ? transports.get(sessionId) : undefined
      if (!transport) {
        res.status(400).send('Invalid or missing session ID')
        return
      }
      await transport.handleRequest(req, res)
    } catch (err) {
      failRequest(res, err)
    }
  }
  app.get(MCP_PATH, handleSessionRequest)
  app.delete(MCP_PATH, handleSessionRequest)

  const httpServer: HttpServer = await new Promise((resolve) => {
    const s = app.listen(MCP_PORT, MCP_HOST, () => resolve(s))
  })

  logAction('DAEMON_START', { host: MCP_HOST, port: MCP_PORT, path: MCP_PATH, version: APP_VERSION })

  return {
    close: async () => {
      for (const t of transports.values()) await t.close().catch(() => {})
      transports.clear()
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve())
        // Forcibly drop idle keep-alive / SSE sockets; otherwise close()'s
        // callback waits for clients (e.g. a connected bridge) to disconnect
        // and the app can hang on quit.
        httpServer.closeAllConnections()
      })
      logAction('DAEMON_STOP', {})
      logger.flush?.()
    }
  }
}
