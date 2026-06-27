import { describe, it, expect } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mergeMcpServers, bridgeServerEntry, writeClientConfig } from './claude-config'

const entry = bridgeServerEntry('/abs/out/bridge/index.cjs')

describe('mergeMcpServers', () => {
  it('creates mcpServers when the config is empty', () => {
    const { config, action } = mergeMcpServers({}, 'networking', entry)
    expect(action).toBe('created')
    expect(config.mcpServers?.networking).toEqual(entry)
  })

  it('preserves other servers and unrelated keys', () => {
    const existing = {
      theme: 'dark',
      mcpServers: { other: { command: 'foo', args: ['bar'] } }
    }
    const { config, action } = mergeMcpServers(existing, 'networking', entry)
    expect(action).toBe('created')
    expect(config.theme).toBe('dark')
    expect(config.mcpServers?.other).toEqual({ command: 'foo', args: ['bar'] })
    expect(config.mcpServers?.networking).toEqual(entry)
  })

  it('reports unchanged when the entry already matches', () => {
    const existing = { mcpServers: { networking: entry } }
    const { action } = mergeMcpServers(existing, 'networking', entry)
    expect(action).toBe('unchanged')
  })

  it('reports updated when the bridge path changes', () => {
    const existing = { mcpServers: { networking: bridgeServerEntry('/old/path.cjs') } }
    const { config, action } = mergeMcpServers(existing, 'networking', entry)
    expect(action).toBe('updated')
    expect(config.mcpServers?.networking).toEqual(entry)
  })
})

describe('writeClientConfig', () => {
  it('creates the config file and parent directories when missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'networking-mcp-config-'))
    const configPath = join(dir, 'nested', 'claude_desktop_config.json')

    const result = writeClientConfig({ bridgePath: '/abs/bridge.cjs', configPath })
    const written = JSON.parse(readFileSync(configPath, 'utf8'))

    expect(result).toEqual({ configPath, action: 'created' })
    expect(written).toEqual({
      mcpServers: {
        networking: { command: 'node', args: ['/abs/bridge.cjs'] }
      }
    })
  })

  it('preserves unrelated config and updates only the networking entry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'networking-mcp-config-'))
    const configPath = join(dir, 'claude_desktop_config.json')
    writeFileSync(
      configPath,
      JSON.stringify({
        theme: 'dark',
        mcpServers: {
          other: { command: 'other', args: ['x'] },
          networking: { command: 'node', args: ['/old.cjs'] }
        }
      })
    )

    const result = writeClientConfig({ bridgePath: '/new.cjs', configPath })
    const written = JSON.parse(readFileSync(configPath, 'utf8'))

    expect(result.action).toBe('updated')
    expect(written.theme).toBe('dark')
    expect(written.mcpServers.other).toEqual({ command: 'other', args: ['x'] })
    expect(written.mcpServers.networking).toEqual({ command: 'node', args: ['/new.cjs'] })
  })
})
