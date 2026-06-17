import { beforeEach, describe, expect, it, vi } from 'vitest'

// In-memory fake of the Tauri fs plugin, keyed by Home-relative path.
type Entry = { name: string; isDirectory: boolean; isFile: boolean; isSymlink: boolean }
const dir = (name: string): Entry => ({ name, isDirectory: true, isFile: false, isSymlink: false })
const file = (name: string): Entry => ({ name, isDirectory: false, isFile: true, isSymlink: false })

const dirs: Record<string, Entry[]> = {}
const texts: Record<string, string> = {}
const stats: Record<string, { mtime: Date | null; size: number }> = {}
const unreadableDirs = new Set<string>()
const unreadableStats = new Set<string>()

vi.mock('@tauri-apps/plugin-fs', () => ({
  BaseDirectory: { Home: 'Home' },
  readDir: vi.fn(async (path: string) => {
    if (unreadableDirs.has(path)) throw new Error(`cannot read ${path}`)
    if (!(path in dirs)) throw new Error(`no such dir ${path}`)
    return dirs[path]
  }),
  readTextFile: vi.fn(async (path: string) => {
    if (!(path in texts)) throw new Error(`no such file ${path}`)
    return texts[path]
  }),
  stat: vi.fn(async (path: string) => {
    if (unreadableStats.has(path)) throw new Error(`cannot stat ${path}`)
    return stats[path] ?? { mtime: null, size: 0 }
  }),
}))

import { listCodexSessions, readCodexSession } from '../codexSessions'

const META = (cwd: string, branch?: string) =>
  JSON.stringify({
    type: 'session_meta',
    payload: { cwd, ...(branch ? { git: { branch } } : {}) },
  })

beforeEach(() => {
  for (const key of Object.keys(dirs)) delete dirs[key]
  for (const key of Object.keys(texts)) delete texts[key]
  for (const key of Object.keys(stats)) delete stats[key]
  unreadableDirs.clear()
  unreadableStats.clear()
})

describe('listCodexSessions', () => {
  it('groups rollout files by date (newest first) with sessions newest-first, deriving date/time/id from the filename and project/branch from session_meta', async () => {
    dirs['.codex/sessions'] = [dir('2026')]
    dirs['.codex/sessions/2026'] = [dir('06')]
    dirs['.codex/sessions/2026/06'] = [dir('16'), dir('17')]
    dirs['.codex/sessions/2026/06/17'] = [
      file('rollout-2026-06-17T11-16-05-019ed4a6-db1e-7370-885a-14946183f348.jsonl'),
      file('rollout-2026-06-17T12-35-59-019ed4f0-033e-7933-adb7-8ed93cd84404.jsonl'),
      file('notes.md'),
    ]
    dirs['.codex/sessions/2026/06/16'] = [
      file('rollout-2026-06-16T09-00-00-aaaaaaaa-0000-0000-0000-000000000000.jsonl'),
    ]

    const early = '.codex/sessions/2026/06/17/rollout-2026-06-17T11-16-05-019ed4a6-db1e-7370-885a-14946183f348.jsonl'
    const late = '.codex/sessions/2026/06/17/rollout-2026-06-17T12-35-59-019ed4f0-033e-7933-adb7-8ed93cd84404.jsonl'
    const prev = '.codex/sessions/2026/06/16/rollout-2026-06-16T09-00-00-aaaaaaaa-0000-0000-0000-000000000000.jsonl'

    texts[early] = `${META('C:\\repos\\claude-JSONL-browser', 'main')}\n{"type":"event_msg"}`
    texts[late] = `${META('/home/me/other-project', 'feature/x')}\n{"type":"event_msg"}`
    texts[prev] = `${META('C:\\repos\\claude-JSONL-browser', 'main')}`
    stats[early] = { mtime: new Date('2026-06-17T11:16:05Z'), size: 100 }
    stats[late] = { mtime: new Date('2026-06-17T12:35:59Z'), size: 200 }
    stats[prev] = { mtime: new Date('2026-06-16T09:00:00Z'), size: 50 }

    const groups = await listCodexSessions()

    // Newest date first.
    expect(groups.map((g) => g.date)).toEqual(['2026-06-17', '2026-06-16'])

    // Within 2026-06-17, the 12:35 session comes before the 11:16 session.
    const today = groups[0].sessions
    expect(today.map((s) => s.time)).toEqual(['12:35:59', '11:16:05'])
    expect(today.map((s) => s.id)).toEqual(['019ed4f0', '019ed4a6'])

    expect(today[0]).toMatchObject({
      path: late,
      name: 'rollout-2026-06-17T12-35-59-019ed4f0-033e-7933-adb7-8ed93cd84404.jsonl',
      date: '2026-06-17',
      time: '12:35:59',
      project: 'other-project',
      branch: 'feature/x',
      size: 200,
      lastModified: new Date('2026-06-17T12:35:59Z').getTime(),
    })

    expect(today[1]).toMatchObject({
      path: early,
      project: 'claude-JSONL-browser',
      branch: 'main',
    })

    // .md is ignored; only the single rollout shows on 2026-06-16.
    expect(groups[1].sessions.map((s) => s.name)).toEqual([
      'rollout-2026-06-16T09-00-00-aaaaaaaa-0000-0000-0000-000000000000.jsonl',
    ])
  })

  it('lists a session even when its session_meta is missing or unparseable, leaving project/branch undefined', async () => {
    dirs['.codex/sessions'] = [dir('2026')]
    dirs['.codex/sessions/2026'] = [dir('06')]
    dirs['.codex/sessions/2026/06'] = [dir('17')]
    dirs['.codex/sessions/2026/06/17'] = [
      file('rollout-2026-06-17T11-16-05-019ed4a6-db1e-7370-885a-14946183f348.jsonl'),
    ]
    const p = '.codex/sessions/2026/06/17/rollout-2026-06-17T11-16-05-019ed4a6-db1e-7370-885a-14946183f348.jsonl'
    texts[p] = 'not valid json\n{"type":"event_msg"}'

    const groups = await listCodexSessions()

    expect(groups).toHaveLength(1)
    expect(groups[0].sessions[0]).toMatchObject({ time: '11:16:05', id: '019ed4a6' })
    expect(groups[0].sessions[0].project).toBeUndefined()
    expect(groups[0].sessions[0].branch).toBeUndefined()
  })

  it('returns an empty array when there are no sessions', async () => {
    dirs['.codex/sessions'] = []
    expect(await listCodexSessions()).toEqual([])
  })
})

describe('readCodexSession', () => {
  it('reads the single rollout file into an ImportedFile with stat metadata', async () => {
    const p = '.codex/sessions/2026/06/17/rollout-2026-06-17T11-16-05-019ed4a6-db1e-7370-885a-14946183f348.jsonl'
    texts[p] = `${META('C:\\repos\\demo', 'main')}\n{"type":"event_msg"}`
    stats[p] = { mtime: new Date('2026-06-17T11:16:05Z'), size: 321 }

    const imported = await readCodexSession(p)

    expect(imported).toMatchObject({
      path: p,
      name: 'rollout-2026-06-17T11-16-05-019ed4a6-db1e-7370-885a-14946183f348.jsonl',
      text: `${META('C:\\repos\\demo', 'main')}\n{"type":"event_msg"}`,
      size: 321,
      lastModified: new Date('2026-06-17T11:16:05Z').getTime(),
    })
  })

  it('falls back to text length and epoch 0 when stat fails', async () => {
    const p = '.codex/sessions/2026/06/17/rollout-2026-06-17T11-16-05-019ed4a6-db1e-7370-885a-14946183f348.jsonl'
    texts[p] = '{"type":"session_meta"}'
    unreadableStats.add(p)

    const imported = await readCodexSession(p)

    expect(imported).toMatchObject({
      path: p,
      size: '{"type":"session_meta"}'.length,
      lastModified: 0,
    })
  })
})
