// Native filesystem access to the default Codex CLI sessions folder
// (`~/.codex/sessions/YYYY/MM/DD/rollout-<timestamp>-<uuid>.jsonl`). Unlike
// Claude's project layout, Codex stores one rollout file per session in a dated
// hierarchy with no sidecars; the project/git context lives inside each file's
// first `session_meta` record. As with `claudeProjects.ts`, the plugin imports
// are dynamic so the plain browser bundle never depends on them.

import type { ImportedFile } from './claudeProjects'

const SESSIONS_DIR = '.codex/sessions'

// rollout-2026-06-17T11-16-05-<uuid>.jsonl
const ROLLOUT_RE = /^rollout-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(.+)\.jsonl$/

export interface CodexSessionSummary {
  path: string // Home-relative, forward slashes — used to re-read on import
  name: string
  date: string // "2026-06-17"
  time: string // "11:16:05"
  id: string // short session id, e.g. "019ed4a6"
  project?: string // basename of session_meta.payload.cwd
  branch?: string // session_meta.payload.git.branch
  lastModified: number
  size: number
}

export interface CodexSessionGroup {
  date: string
  sessions: CodexSessionSummary[]
}

interface ParsedName {
  date: string
  time: string
  id: string
}

function parseRolloutName(name: string): ParsedName | null {
  const match = ROLLOUT_RE.exec(name)
  if (!match) return null
  const [, year, month, day, hour, minute, second, rest] = match
  return {
    date: `${year}-${month}-${day}`,
    time: `${hour}:${minute}:${second}`,
    id: rest.split('-')[0],
  }
}

function basename(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] || path
}

function extractMeta(text: string): { project?: string; branch?: string } {
  const firstLine = text.split(/\r?\n/).find((line) => line.trim().length > 0)
  if (!firstLine) return {}
  try {
    const record = JSON.parse(firstLine)
    if (record?.type !== 'session_meta') return {}
    const cwd = record.payload?.cwd
    const branch = record.payload?.git?.branch
    return {
      project: typeof cwd === 'string' ? basename(cwd) : undefined,
      branch: typeof branch === 'string' ? branch : undefined,
    }
  } catch {
    return {}
  }
}

/**
 * List every Codex rollout session under `~/.codex/sessions`, grouped by date
 * (newest date first; sessions within a date newest first). Date, time, and the
 * short session id come from the filename; project/branch are read from each
 * file's first `session_meta` line (best-effort — left undefined if absent).
 */
export async function listCodexSessions(): Promise<CodexSessionGroup[]> {
  const { readDir, readTextFile, stat, BaseDirectory } = await import('@tauri-apps/plugin-fs')

  const summaries: CodexSessionSummary[] = []

  const walk = async (relativeDir: string): Promise<void> => {
    const entries = await readDir(relativeDir, { baseDir: BaseDirectory.Home })

    await Promise.all(
      entries.map(async (entry) => {
        const childRelative = `${relativeDir}/${entry.name}`

        if (entry.isDirectory) {
          await walk(childRelative)
          return
        }

        if (!entry.isFile) return
        const parsed = parseRolloutName(entry.name)
        if (!parsed) return

        let project: string | undefined
        let branch: string | undefined
        try {
          const text = await readTextFile(childRelative, { baseDir: BaseDirectory.Home })
          ;({ project, branch } = extractMeta(text))
        } catch {
          // Unreadable file — still list it with date/time from the name.
        }

        let lastModified = 0
        let size = 0
        try {
          const info = await stat(childRelative, { baseDir: BaseDirectory.Home })
          lastModified = info.mtime ? info.mtime.getTime() : 0
          size = info.size
        } catch {
          // stat is best-effort; fall back to epoch 0 / zero size for sorting.
        }

        summaries.push({
          path: childRelative,
          name: entry.name,
          date: parsed.date,
          time: parsed.time,
          id: parsed.id,
          project,
          branch,
          lastModified,
          size,
        })
      }),
    )
  }

  try {
    await walk(SESSIONS_DIR)
  } catch (err) {
    // An empty/unreadable top-level sessions dir surfaces as an error to the caller.
    if (summaries.length === 0) throw err
  }

  const byDate = new Map<string, CodexSessionSummary[]>()
  for (const summary of summaries) {
    const bucket = byDate.get(summary.date)
    if (bucket) bucket.push(summary)
    else byDate.set(summary.date, [summary])
  }

  return Array.from(byDate.entries())
    .map(([date, sessions]) => ({
      date,
      sessions: sessions.sort((a, b) => b.time.localeCompare(a.time)),
    }))
    .sort((a, b) => b.date.localeCompare(a.date))
}

/**
 * Read a single rollout file (by its Home-relative path) into the normalized
 * {@link ImportedFile} shape used by the importer.
 */
export async function readCodexSession(path: string): Promise<ImportedFile> {
  const { readTextFile, stat, BaseDirectory } = await import('@tauri-apps/plugin-fs')

  const text = await readTextFile(path, { baseDir: BaseDirectory.Home })
  let lastModified = 0
  let size = text.length
  try {
    const info = await stat(path, { baseDir: BaseDirectory.Home })
    lastModified = info.mtime ? info.mtime.getTime() : 0
    size = info.size
  } catch {
    // stat is best-effort; fall back to text length / epoch 0.
  }

  return { path, name: basename(path), text, lastModified, size }
}
