import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { APP_NAME, APP_VERSION } from '../../../shared/config'
import { logAction } from '../../logging/logger'

/**
 * Trivial health-check tool. Proves the full round-trip:
 * client -> stdio bridge -> daemon HTTP -> tool handler -> structured result.
 * Every real tool follows this same shape (input schema, output schema, annotations).
 */
export function registerPing(server: McpServer): void {
  server.registerTool(
    'ping',
    {
      title: 'Ping',
      description: 'Health check. Returns the Networking MCP daemon status and version.',
      inputSchema: {},
      outputSchema: {
        ok: z.boolean(),
        service: z.string(),
        version: z.string(),
        time: z.string()
      },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async () => {
      const out = {
        ok: true,
        service: APP_NAME,
        version: APP_VERSION,
        time: new Date().toISOString()
      }
      logAction('TOOL_CALL', { tool: 'ping' })
      return {
        content: [{ type: 'text', text: JSON.stringify(out) }],
        structuredContent: out
      }
    }
  )
}
