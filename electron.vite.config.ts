import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'

// Tray app with a minimal S6 dashboard: a CommonJS `main` bundle, a CJS preload
// that bridges IPC, and a tiny vanilla renderer (the Logs + Status window). The
// renderer is dependency-free (no React) — it's a single polling page, so plain
// HTML/JS keeps the build light.
//
// The main process is CJS (the well-supported Electron default, and the right
// base for the native modules — playwright; SQLite is node:sqlite builtin).
// Vite bundles the ESM-only MCP SDK (and its ESM-only transitive deps) into the
// CJS output, converting as it goes. We externalize only:
//   - electron        runtime-provided builtin (its npm shim must not be bundled)
//   - pino/pino-pretty uses worker threads spawned from file paths — must stay external
//   - express          plain CJS, no reason to bundle
const EXTERNAL = ['electron', 'pino', 'pino-pretty', 'express', 'playwright-core']

export default defineConfig({
  main: {
    resolve: {
      alias: { '@': resolve(import.meta.dirname, 'src') }
    },
    build: {
      rollupOptions: {
        input: { index: resolve(import.meta.dirname, 'src/main/index.ts') },
        external: EXTERNAL,
        // electron-vite v5 defaults the main bundle to ESM; force CJS, which is
        // the most reliable Electron main format and what package.json "main" expects.
        output: { format: 'cjs', entryFileNames: '[name].js' }
      }
    }
  },
  preload: {
    build: {
      rollupOptions: {
        input: { index: resolve(import.meta.dirname, 'src/preload/index.ts') },
        external: ['electron'],
        output: { format: 'cjs', entryFileNames: '[name].js' }
      }
    }
  },
  renderer: {
    root: resolve(import.meta.dirname, 'src/renderer'),
    build: {
      rollupOptions: {
        input: { index: resolve(import.meta.dirname, 'src/renderer/index.html') }
      }
    }
  }
})
