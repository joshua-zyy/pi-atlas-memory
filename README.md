# Pi Claude Memory

[![npm version](https://img.shields.io/npm/v/@joshua-zyy/pi-claude-memory)](https://www.npmjs.com/package/@joshua-zyy/pi-claude-memory)
[![GitHub Actions CI](https://github.com/joshua-zyy/pi-claude-memory/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/joshua-zyy/pi-claude-memory/actions/workflows/ci.yml)
[![MIT License](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

English | [简体中文](README.zh-CN.md)

**Claude Code–style memory for [Pi](https://pi.dev): short Markdown indexes, precise topic edits, and source-cited proposals you review before saving.**

## Why Pi Claude Memory

- **Load the index, not the whole notebook.** Pi sees short topic summaries and reads full notes only when needed.
- **Keep memory in Markdown.** Each topic is a file; an exact-fragment patch leaves unrelated text alone.
- **Keep projects separate.** Global preferences are shared; unrelated repositories never share project memory, even with the same name.
- **Review first, or opt in to reversible project Auto-Dream.** `/memory-dream` proposes source-cited changes you approve manually; optional project-level Auto-Dream runs in the background only after opt-in, backed by single-commit local Git history and `/memory-undo`.

| Aspect | Pi Claude Memory | [pi-hermes-memory v0.12.0](https://github.com/chandra447/pi-hermes-memory/blob/1588d9e3eee3a9210621ea3935b4e0d2dddfdd8b/README.md) |
| --- | --- | --- |
| Source of truth | Markdown topic files; SQLite indexes sessions only. | Markdown memory with a SQLite search mirror and an extended SQLite store in policy-only mode. |
| Prompt injection | Short global and project indexes plus user-authored pins. | Policy-only by default; optional full memory injection; pins in both modes. |
| Updates | Explicit topic operations, with patches that match one exact fragment. | Add, replace, or remove entries; replace and remove match a substring. |
| Offline preparation | Model-free `--dry-run`; the proposal itself uses Pi's selected model. | Manual Markdown sync is local; `/memory-consolidate` uses a model. |
| Background writes | Off by default. Optional project-level Auto-Dream (`write`/`patch` only, never `STANDING.md` or global) commits atomically to local Git history for `/memory-undo`. | Background review, correction saves, and session flushes can write memory. |

## Quick Start

Requires Pi 1.7+ and Node.js 22.19+.

Bash:

```bash
npm_config_ignore_scripts=true pi install npm:@joshua-zyy/pi-claude-memory@1.3.0
```

PowerShell:

```powershell
$env:npm_config_ignore_scripts = 'true'
pi install npm:@joshua-zyy/pi-claude-memory@1.3.0
Remove-Item Env:npm_config_ignore_scripts
```

> **Note:** Do not load this extension and `pi-hermes-memory` together; they register some of the same tools and commands.

<details>
<summary>Try it in an isolated Pi profile</summary>

In a separate terminal, set both directories before running the matching install block above. Then start `pi` in that terminal.

Bash:

```bash
trial="$(mktemp -d)"
if command -v cygpath >/dev/null 2>&1; then trial="$(cygpath -am "$trial")"; fi
export PI_CODING_AGENT_DIR="$trial/agent"
export PI_CODING_AGENT_SESSION_DIR="$trial/sessions"
```

PowerShell:

```powershell
$trial = Join-Path ([System.IO.Path]::GetTempPath()) ('pi-claude-memory-' + [guid]::NewGuid().ToString('N'))
$env:PI_CODING_AGENT_DIR = Join-Path $trial 'agent'
$env:PI_CODING_AGENT_SESSION_DIR = Join-Path $trial 'sessions'
```

</details>

## How It Works

### A short index and one topic file

`MEMORY.md` is generated from the topics. At session start, Pi takes a snapshot of the indexes and user-authored `STANDING.md` pins; the topic tools read the files live. Here are the files after approving the example below.

**`MEMORY.md`**

```markdown
# Memory Index

- `pi-model-match-warnings.md`: Pi startup 'No models match pattern': check settings.json enabledModels separately from models.json.
```

**`topics/pi-model-match-warnings.md`**

```markdown
---
summary: "Pi startup 'No models match pattern': check settings.json enabledModels separately from models.json."
updated: 2026-12-06
---
At startup, Pi matches the `enabledModels` switch list in `settings.json` against currently available models. Removing a model definition from `models.json` does not clear its `enabledModels` entry. For `Warning: No models match pattern`, remove entries for retired models; for models you still want, verify the current model ID and provider availability. If the saved default was retired too, select and save an available replacement.
```

### Review past sessions with `/memory-dream`

A verified global review, with session IDs anonymized:

1. **Preview, then open a fresh session.** In the directory that produced the sessions, run these in Pi. The dry run reported 4 selected sessions, 15 text lines, and 4,124 characters; it did not call the model or advance a cursor.

   ```text
   /memory-dream --global --dry-run
   /new
   /memory-dream --global
   ```

   With `--global`, inspect the local preview. Edit or delete whole evidence lines before saving to send to Pi's selected model; cancel to send nothing. Without `--global`, the command reviews the current project.

2. **Check the proposal and its sources.** The proposal turn blocks every model tool. Evidence labels use the last eight characters of a session ID and the physical JSONL line number.

   | No. | Action | Topic | Summary and change | Evidence |
   | --- | --- | --- | --- | --- |
   | 1 | write | pi-model-match-warnings | Check `enabledModels` against available models; deleting a definition in `models.json` does not remove its entry from the switch list. Check the saved default separately. | [7ab31c92:L51] [e4c682b1:L62] [e4c682b1:L94] |

3. **Apply only what you approve.** Reply `apply 1` (or `执行 1`). This permits the selected topic action in the original scope. Wait for `Saved global/pi-model-match-warnings.` The topic file and index above are then on disk. A `pin-candidate` is only a suggestion; use `/memory-pin` yourself to pin it.

4. **Mark the batch as reviewed.** In the same review session, mark the frozen line ranges and run the dry run again. You can also mark a reviewed batch after skipping all its proposals. In this example, the second scan selected 0 sessions and 0 text lines.

   ```text
   /memory-dream --global --mark
   /memory-dream --global --dry-run
   ```

### Local history and reference checks (v1.2)

- Run `/memory-history init` and approve the prompt to record the existing global and project topics, `STANDING.md`, and Dream cursors in a local Git baseline. For a non-interactive client, use `init --confirm` to approve explicitly. History is off by default. There is no remote and no new service to run. Deleted text can remain in local history; this is not an off-device backup. The generated `MEMORY.md`, configuration, databases, and lock files are not tracked.
- Run `/memory-undo --list` for the last 10 entries and `/memory-undo <sha>` to reverse a specific change. It rebuilds the affected indexes and never rewinds Dream cursors. The baseline, earlier undo commits, and already undone commits cannot be undone. A dirty memory repository or conflicting change blocks undo; a dirty repository also blocks new history-enabled writes. If a write is saved but not recorded, review `git status` and the diff in the memory directory, then resolve those changes explicitly before retrying.
- Run `/memory-check` for a local, read-only check of backticked project references in the **current worktree**, not in another checkout that shares its memory. Use `./path` for repository-root-relative files. It checks plain `npm run <name>` against the root `package.json` in non-workspace repositories; ambiguous workspace paths and scripts, ignored or generated files, sparse paths, and submodules are skipped. The report only says what is not found in this checkout. It does not change notes or the prompt, and does not call a model.
- Git must be on `PATH` to use history or to verify ignored paths in `/memory-check`. Without Git, normal Markdown memory works when history is off, and manual Dream still works without its Git evidence. If history is already enabled, restore Git before making more writes.

### Project-level Auto-Dream (v1.3)

- **Opt-in with zero-config onboarding:** Background Dream is off by default. When `autoDream` is absent from `config.json` and you start Pi interactively in a Git project with at least `5` eligible sessions, Pi offers `Enable for this project only`, `Enable for all Git projects`, and `Keep disabled (don't ask again)`, in that order. Your choice is saved and the prompt is not shown again. Non-Git directories are never prompted or processed in the background.
- **When enabled:** Auto-Dream uses the current session model unless you configure another. It initializes local Git history only when the model is available and a batch meets `minSessions` (default `5`). This history covers the entire memory directory, including global and other projects' tracked memory files, not just the selected project. Uncommitted memory changes block the run before it calls the model.
- **Strict scope and safety boundaries:**
  - Project scope only, `write` and `patch` only (no automatic `delete`). Global memory remains manual via `/memory-dream --global`.
  - The model receives selected project session excerpts, the project's `MEMORY.md` index and excerpts from some topic bodies, and recent Git commit summaries. Auto-Dream never sends or modifies `STANDING.md`.
  - All-or-nothing single-commit batch: every operation must pass JSON parsing, verbatim evidence anchor checks, content scanning, limits, and exact `patch` matching before touching disk. Any failure discards the whole batch and enters retry backoff without advancing `dream-cursor.json`.
  - Runs only on interactive startup when idle, with a 60-second hard timeout, project run lease, crash-recovery journal, and `/memory-undo <sha>` support.
  - Models that rely on foreground `before_provider_headers` / `before_provider_request` hooks may fail in background `streamSimple()` calls; Auto-Dream backs off safely and logs a hint to lock a direct model via `provider` + `modelId`.
- **Advanced configuration (`$PI_CODING_AGENT_DIR/pi-claude-memory/config.json`):**

```json
{
  "autoDream": {
    "enabled": true,
    "projects": ["D:/work/my-repo"],
    "excludeProjects": ["D:/work/private-repo"],
    "provider": "anthropic",
    "modelId": "claude-haiku-4-5",
    "reasoning": "off",
    "minSessions": 5,
    "cooldownHours": 12,
    "retryBackoffMinutes": 60,
    "startupDelayMs": 3000
  }
}
```

Set `projects` to project paths or IDs to limit the scope, or omit it to cover all Git projects (`"*"` is rejected). Omit both `provider` and `modelId` to follow the active session model, or set both together to lock a specific model without fallback.

## Tools & Commands Reference

### Model tools

| Tool | What it does |
| --- | --- |
| `memory_read` | Read one complete topic in the global or current project store. |
| `memory_write` | Create a topic; it never overwrites an existing one. |
| `memory_patch` | Replace a unique exact `old_text` fragment, optionally updating the summary. |
| `memory_delete` | Delete a topic when the user has authorized removal. |
| `memory_search` | Search global and current project topics by keyword, including short Chinese terms. Shows the searched scope when no matches are found. |
| `session_search` | Search past local Pi sessions for snippets or JSONL line ranges, depending on search mode. |

### Slash commands

| Command | What it does |
| --- | --- |
| `/memory-pin` | Manage user-authored pins in `STANDING.md`; `--project` selects the current project. Supports `list`, `remove <n>`, and `clear`. |
| `/memory-dream` | Review a project, or use `--global` for sessions from this launch directory. `--dry-run` previews locally; `--mark` records a completed review. |
| `/memory-index-sessions` | Import existing Pi sessions into the local SQLite index in the default search mode. |
| `/memory-history init` | Opt in to local Git history and confirm the baseline. |
| `/memory-undo --list` · `/memory-undo <sha>` | Show the last 10 commits or reverse a specific memory change without rewinding cursors. |
| `/memory-check` | Report explicit project references not found in the current checkout. |

## Storage Layout & Boundaries

The store is `$PI_CODING_AGENT_DIR/pi-claude-memory/` (default: `~/.pi/agent/pi-claude-memory/`):

```text
pi-claude-memory/
├── config.json               # optional settings
├── global/
│   ├── MEMORY.md             # generated topic index
│   ├── STANDING.md           # user-authored pins
│   ├── topics/<slug>.md      # source of truth
│   └── dream-cursor.json     # written by --mark
├── projects/<project-id>/    # same files, scoped to one project
├── runtime/auto-dream/       # leases, cooldown/backoff state, recovery journals (Git-ignored)
└── sessions.db               # rebuildable SQLite session index (default mode)
```

- **Budgets:** 30 topics per scope, 4,000 characters per new topic body, and 100 lines / 3,000 characters per index. Topics omitted from an index are still searchable.
- **Project scope:** The canonical Git root of the launch directory is the key. Linked worktrees share memory; same-name repositories at different roots do not. Outside Git, the real working directory is the key; home and filesystem roots have no project scope. A shared coordination directory does not follow you into another repo when a tool runs `cd`. Start Pi in that repo to use its project memory.
- **Review scope:** Global review still selects only the exact launch directory. Start Pi in a non-repository directory when reviewing general preferences. A batch includes up to 8 sessions and 60,000 characters including the memory snapshot. The first scan considers files modified in the last 14 days; unfinished ranges are not aged out. `--mark` advances only the frozen physical lines; Dream review sessions are excluded from later scans.
- **Session search:** To get JSONL line-range anchors instead of SQLite snippets, set `{"sessionSearch":{"variant":"anchors"}}` in `config.json`. This mode does not build a session index or register `/memory-index-sessions`. Both modes honor `PI_CODING_AGENT_SESSION_DIR`. Hermes data is not imported automatically.

## Development & Credits

Git is required for tests. Run from this checkout and use an isolated Pi profile without either memory extension installed for the source run:

```bash
npm ci --ignore-scripts
npm run check
npm test
npm pack --dry-run --ignore-scripts --offline
pi -e ./src/index.ts
```

GitHub Actions runs the type check, tests, and pack preview on Linux and Windows. It does not publish. See the [changelog](./CHANGELOG.md) for release history.

Thanks to [chandra447/pi-hermes-memory](https://github.com/chandra447/pi-hermes-memory), the upstream project this independent fork builds on. Licensed under [MIT](./LICENSE).
