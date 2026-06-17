# Codex local trace picker — design

## Goal

Add a native picker, alongside the existing "Import Claude Projects" picker, that lets
the Tauri desktop build browse local Codex CLI traces under `~/.codex/sessions/` and
import a single session into the viewer.

Parsing and rendering of Codex traces already exist (`lib/jsonl/parseCodex.ts`, wired
through `parseConversationJsonl`). This work is purely the **local picker** plus its UI.

## Background

- **Claude** picker (`lib/tauri/claudeProjects.ts`): lists subfolders under
  `~/.claude/projects/` (one per encoded cwd), each with a `.jsonl` session count;
  selecting a project reads every `.jsonl`/`.json` file in it (including `tool-results/`
  sidecars) and imports them.
- **Codex** stores sessions differently:
  `~/.codex/sessions/YYYY/MM/DD/rollout-<timestamp>-<uuid>.jsonl`. There are **no
  project folders** and **no sidecars**. Project context lives *inside* each file: the
  first line is a `session_meta` record carrying `payload.cwd`, `payload.git.branch`,
  and `payload.git.repository_url`.

## Decisions

- **Grouping:** group sessions by **date** (the `YYYY/MM/DD` folder), mirroring Codex's
  on-disk layout.
- **UI surface:** a **separate** "Import Codex Sessions" button and modal, next to the
  existing Claude button (no unified/toggle picker).
- **Import unit:** import a **single session** (one rollout file) per click.
- **Labels:** show `time · project · branch` per session. Project/branch come from the
  `session_meta` record, so labels require reading each file's first line at list time
  (richer labels chosen over cheaper path-only labels).

## Components

### 1. `lib/tauri/codexSessions.ts` (new)

Mirrors `claudeProjects.ts`; reuses its `ImportedFile` type and `isTauri()`. Dynamic
`@tauri-apps/plugin-fs` imports so the browser bundle never depends on them.

```ts
const SESSIONS_DIR = '.codex/sessions'

export interface CodexSessionSummary {
  path: string          // Home-relative, forward slashes — used to re-read on import
  name: string          // rollout-….jsonl
  date: string          // "2026-06-17", from the YYYY/MM/DD folder segments
  time: string          // "11:16:05", parsed from the filename timestamp
  project?: string      // basename of session_meta.payload.cwd, if present
  branch?: string       // session_meta.payload.git.branch, if present
  lastModified: number
  size: number
}

export interface CodexSessionGroup {
  date: string
  sessions: CodexSessionSummary[]
}

export function listCodexSessions(): Promise<CodexSessionGroup[]>
export function readCodexSession(path: string): Promise<ImportedFile>
```

- **`listCodexSessions`**: recursive `readDir` over `SESSIONS_DIR` (BaseDirectory.Home),
  collecting `rollout-*.jsonl` files. `date` is derived from the folder path segments and
  `time` + short id from the filename — neither needs a content read. To populate
  `project`/`branch`, read each rollout's **first line** and `JSON.parse` the
  `session_meta` record; the rest of the file is discarded (not retained in memory).
  `stat` provides `lastModified`/`size` (best-effort, like the Claude picker). Returns
  groups sorted newest-date-first, sessions within a group newest-first.
- **`readCodexSession`**: reads the one selected file fully and returns a single
  `ImportedFile` (`path`, `name`, `text`, `lastModified`, `size`).

### 2. `components/JsonlConverter.tsx`

- New button **"Import Codex Sessions"** directly below the existing Claude button, with
  the same `isDesktop`-gated styling and a distinct icon (e.g. `History`).
- New state: `codexModalOpen`, `codexGroups`, `codexLoading`, `codexError`. The existing
  `clearOnImport` checkbox state is **shared** between both modals.
- New modal (own render block, structured like the Claude modal): header
  "Import Codex Sessions / From ~/.codex/sessions"; body renders each `CodexSessionGroup`
  as a date heading with a row per session showing `time`, `project`, `branch`, and size.
  Clicking a session → `readCodexSession(path)` → `ingestFiles([file], { replace:
  clearOnImport })` → close modal. Reuses the same loading / error / empty-state patterns.

## Data flow

`listCodexSessions()` → grouped summaries in modal → user clicks one session →
`readCodexSession(path)` → one `ImportedFile` → existing `ingestFiles` →
`parseConversationJsonl` auto-detects Codex via `looksLikeCodexJsonl` → renders. No
changes to parsing or ingest.

## Error handling

- Per-file label reads are best-effort: a missing or unparseable `session_meta` leaves
  `project`/`branch` undefined but the session still lists with date/time.
- Unreadable `~/.codex/sessions` → modal shows "Could not read ~/.codex/sessions."
- No sessions found → "No Codex sessions found at ~/.codex/sessions."

## Testing

New `lib/tauri/__tests__/codexSessions.test.ts` mirroring `claudeProjects.test.ts`,
mocking `@tauri-apps/plugin-fs`:

- date grouping from the `YYYY/MM/DD` folder structure
- newest-first ordering of dates and of sessions within a date
- `time` and short id parsed from the filename
- `project`/`branch` extracted from a `session_meta` first line
- graceful fallback when `session_meta` is missing/unparseable
- `readCodexSession` returns a correctly shaped `ImportedFile`

## Out of scope (YAGNI)

- Custom/configurable sessions path
- Whole-date / bulk import
- Search or filter inside the modal
- Retaining file text in memory between list and import
