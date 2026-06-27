import { join } from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'
import { app } from 'electron'
import { logAction, logger } from './logging/logger'

/**
 * Profile DOM dataset. Every successful profile fetch persists its rendered HTML
 * (plus the extracted RawProfile JSON) to disk, so we accumulate a local corpus
 * of real profiles to develop and test parsers/selectors against WITHOUT
 * re-hitting the target network (the session cookie is the scarce resource — see the
 * "one profile per browser process" finding in ROADMAP).
 *
 * Default location: `<repo>/fixtures/profiles/` (gitignored — these are other
 * people's personal data). Override with `LMCP_DATASET_DIR`.
 */
function datasetDir(): string {
  return process.env.LMCP_DATASET_DIR ?? join(app.getAppPath(), 'fixtures', 'profiles')
}

/** Filesystem-safe ISO-ish stamp, second resolution: 2026-06-25T18-30-00. */
function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
}

function safeName(slug: string): string {
  return slug.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'profile'
}

/**
 * Write a profile capture to the dataset as `<slug>-<timestamp>.{html,json}`.
 * Best-effort: failures are logged, never thrown (capturing the dataset must
 * never break a tool call).
 */
export async function saveProfileCapture(slug: string, html: string, raw: unknown): Promise<void> {
  try {
    const dir = datasetDir()
    await mkdir(dir, { recursive: true })
    const base = `${safeName(slug)}-${stamp()}`
    await Promise.all([
      writeFile(join(dir, `${base}.html`), html),
      writeFile(join(dir, `${base}.json`), JSON.stringify(raw, null, 2))
    ])
    logAction('PROFILE_CAPTURE_SAVED', { slug, file: `${base}.html`, bytes: html.length })
  } catch (err) {
    logger.error({ err: String(err) }, 'failed to save profile capture')
  }
}
