// Bundles the stdio<->HTTP bridge into a single self-contained CJS file that an
// MCP client spawns via `node out/bridge/index.cjs`. The ESM-only MCP SDK is
// bundled and converted to CJS by esbuild.
import { build } from 'esbuild'

await build({
  entryPoints: ['src/bridge/index.ts'],
  outfile: 'out/bridge/index.cjs',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  banner: { js: '#!/usr/bin/env node' },
  logLevel: 'info'
})
