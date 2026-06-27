import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from 'node:fs'

/** The MCP server key we register under in a client's config. */
export const SERVER_KEY = 'networking'

export interface McpServerEntry {
  command: string
  args: string[]
}

interface ClientConfig {
  mcpServers?: Record<string, McpServerEntry>
  [key: string]: unknown
}

export type MergeAction = 'created' | 'updated' | 'unchanged'

/**
 * Pure merge: inserts/updates our server entry while preserving every other key
 * and every other MCP server already present. Unit-tested without touching disk.
 */
export function mergeMcpServers(
  existing: ClientConfig,
  key: string,
  entry: McpServerEntry
): { config: ClientConfig; action: MergeAction } {
  const servers = existing.mcpServers ?? {}
  const prev = servers[key]
  const action: MergeAction = prev
    ? sameEntry(prev, entry)
      ? 'unchanged'
      : 'updated'
    : 'created'

  return {
    config: { ...existing, mcpServers: { ...servers, [key]: entry } },
    action
  }
}

function sameEntry(a: McpServerEntry, b: McpServerEntry): boolean {
  return a.command === b.command && a.args.length === b.args.length && a.args.every((v, i) => v === b.args[i])
}

/** Platform-specific path to Claude Desktop's config file. */
export function claudeConfigPath(): string {
  switch (process.platform) {
    case 'darwin':
      return join(homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
    case 'win32':
      return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json')
    default:
      return join(homedir(), '.config', 'Claude', 'claude_desktop_config.json')
  }
}

/** The server entry that launches our stdio bridge. */
export function bridgeServerEntry(bridgePath: string): McpServerEntry {
  return { command: 'node', args: [bridgePath] }
}

/**
 * Writes (or updates) the `networking` MCP server entry into a client config file,
 * preserving everything else. Defaults to Claude Desktop's config path.
 */
export function writeClientConfig(opts: {
  bridgePath: string
  configPath?: string
}): { configPath: string; action: MergeAction } {
  const configPath = opts.configPath ?? claudeConfigPath()
  const existing: ClientConfig = existsSync(configPath)
    ? (JSON.parse(readFileSync(configPath, 'utf8')) as ClientConfig)
    : {}

  const { config, action } = mergeMcpServers(existing, SERVER_KEY, bridgeServerEntry(opts.bridgePath))

  if (action !== 'unchanged') {
    const dir = dirname(configPath)
    mkdirSync(dir, { recursive: true })
    // Atomic write: serialize to a temp file in the same directory, then rename
    // over the target. A crash/disk-full mid-write can never leave the user's
    // real config truncated (which would destroy their other MCP servers).
    const tmp = join(dir, `.${SERVER_KEY}-mcp.${process.pid}.tmp`)
    writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', 'utf8')
    renameSync(tmp, configPath)
  }
  return { configPath, action }
}
