/**
 * stdio <-> HTTP bridge.
 *
 * This is the tiny process an MCP client (e.g. Claude Desktop) spawns. The client
 * speaks stdio; our always-on daemon speaks Streamable HTTP on localhost. The
 * bridge is a transparent JSON-RPC relay between the two transports — it does not
 * interpret messages, so every current and future tool, notification, and the
 * initialize handshake all pass through untouched.
 *
 * MUST keep stdout pure JSON-RPC: all diagnostics go to stderr.
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import { mcpUrl } from '../shared/config'

const log = (...parts: unknown[]): void => {
    process.stderr.write(`[networking-mcp bridge] ${parts.map(String).join(' ')}\n`)
}

/**
 * Readiness probe. StreamableHTTPClientTransport.start() does not actually
 * contact the daemon, so without this a down daemon would only surface on the
 * first forwarded message — which we'd otherwise swallow, leaving the client
 * hanging on `initialize` forever. Any HTTP response (even 4xx) proves the
 * daemon is listening; a thrown fetch means it isn't.
 */
async function daemonReachable(url: string): Promise<boolean> {
  try {
    await fetch(url, { method: 'GET' })
    return true
  } catch {
    return false
  }
}

async function main(): Promise<void> {
  const url = mcpUrl()

  if (!(await daemonReachable(url))) {
    log('daemon not reachable at', url, '— is the Networking MCP app running?')
    process.exit(1)
  }

  const toDaemon = new StreamableHTTPClientTransport(new URL(url))
  const toClient = new StdioServerTransport()

  let closing = false
  const shutdown = (): void => {
    if (closing) return
    closing = true
    // Closing both transports drops the client's stdio connection, so the MCP
    // client fails fast instead of waiting on a request that can't be answered.
    void Promise.allSettled([toClient.close(), toDaemon.close()]).finally(() => process.exit(0))
  }

  // Relay both directions. A forward failure means the peer is gone, so we tear
  // the bridge down rather than silently dropping the message and hanging.
  toClient.onmessage = (msg: JSONRPCMessage): void => {
    toDaemon.send(msg).catch((err) => {
      log('forward to daemon failed:', err)
      shutdown()
    })
  }
  toDaemon.onmessage = (msg: JSONRPCMessage): void => {
    toClient.send(msg).catch((err) => {
      log('forward to client failed:', err)
      shutdown()
    })
  }

  toClient.onclose = shutdown
  toDaemon.onclose = shutdown
  toClient.onerror = (err): void => log('stdio transport error:', err)
  toDaemon.onerror = (err): void => log('daemon transport error:', err)

  // Start the daemon side first so we're ready before stdin messages arrive.
  await toDaemon.start()
  await toClient.start()
  log('connected to daemon at', url)
}

main().catch((err) => {
  log('fatal:', err)
  process.exit(1)
})
