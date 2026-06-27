/**
 * Shared, process-wide constants and identity for the Networking MCP daemon.
 * Kept dependency-free so it can be imported from any layer (main, bridge, tests).
 */

export const APP_NAME = 'networking-mcp'
export const APP_VERSION = '0.0.1'

/** Loopback-only host. The MCP endpoint must never bind a public interface. */
export const MCP_HOST = '127.0.0.1'

/** Fixed local port for the Streamable HTTP MCP endpoint. */
export const MCP_PORT = 8765

/** Full path of the MCP endpoint the bridge and clients connect to. */
export const MCP_PATH = '/mcp'

export const mcpUrl = (): string => `http://${MCP_HOST}:${MCP_PORT}${MCP_PATH}`
