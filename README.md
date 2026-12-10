# Pi Claude Memory

[![npm version](https://img.shields.io/npm/v/@joshua-zyy/pi-claude-memory)](https://www.npmjs.com/package/@joshua-zyy/pi-claude-memory)
[![GitHub Actions CI](https://github.com/joshua-zyy/pi-claude-memory/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/joshua-zyy/pi-claude-memory/actions/workflows/ci.yml)
[![MIT License](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

English | [简体中文](README.zh-CN.md)

**Claude Code–style Markdown memory for [Pi](https://pi.dev): inject short indexes, edit topics precisely, and distill past sessions with full visibility and undo.**

- **Index-first prompts.** Pi loads short topic summaries and user pins (`STANDING.md`), reading full notes only when needed.
- **Plain Markdown truth.** One file per topic, exact-fragment `patch` edits, and SQLite used strictly for session search.
- **Strict project isolation.** Repositories are keyed by canonical Git root (shared across linked worktrees); same-name repos never collide.
- **Safe offline consolidation.** Manual `/memory-dream` shows source-cited proposals before writing; optional project-level `Auto-Dream` stays off until opt-in and commits atomically to local Git for `/memory-undo`.

```mermaid
flowchart LR
  A["Session Start: Inject MEMORY.md + STANDING.md"] --> B["Coding Turn: On-demand read / write / patch"]
  B --> C["Offline Consolidation: /memory-dream or opt-in Auto-Dream"]
  C --> D["Local Git History: /memory-undo & /memory-check"]
```

## Quick Start

Requires **Pi 1.7+** and **Node.js 22.19+**. Install with lifecycle scripts disabled (`ignore_scripts` prevents third-party postinstall execution):

Bash:

```bash
npm_config_ignore_scripts=true pi install npm:@joshua-zyy/pi-claude-memory
```

PowerShell:

```powershell
$env:npm_config_ignore_scripts = 'true'
pi install npm:@joshua-zyy/pi-claude-memory
Remove-Item Env:npm_config_ignore_scripts
```

> **Note:** Do not load this extension alongside `pi-hermes-memory`; both register overlapping tools and commands.

<details>
<summary>Try it in an isolated Pi profile (zero impact on your existing setup)</summary>

Set both environment variables in a separate terminal, run the install command above, then start `pi` in that terminal:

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

### 1. Daily Memory: Short Index + Topic Files + Pins

`MEMORY.md` is generated automatically from `topics/*.md`. At session start, Pi snapshots the global and project indexes plus your read-only `STANDING.md` pins; memory tools always read live files.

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

### 2. Offline Consolidation: `/memory-dream` vs. `Auto-Dream`

Offline consolidation reads **finished session transcripts** and recent Git commits outside your active coding turn, distilling recurring lessons into durable Markdown topics without cluttering live prompts.

| | Manual `/memory-dream` | Background `Auto-Dream` |
| --- | --- | --- |
| **Default** | Always available on demand | **Off by default** (one-time opt-in prompt at 5+ Git repo sessions) |
| **Scope** | Current project, or `--global` (with local editor redaction preview) | **Git projects** (plus optional sanitized `global` promotion when `promoteGlobal: true` passes the deterministic privacy gate; **never touches `STANDING.md`**) |
| **Sent to model** | Selected session excerpts + scope memory snapshot + recent Git summaries | Selected project session excerpts + project `MEMORY.md` & topic excerpts + read-only `/memory-check` signals + recent Git summaries |
| **Approval & writes** | Proposal table with `[session:Lline]` citations; writes only items you approve (`apply 1`) | All-or-nothing single-commit batch (`write`/`patch`/`merge`/`retire`, max 5 project ops / 2 removals; never merges/retires truncated topics); skips before model call if memory repo is dirty |
| **Undo** | Local Git `/memory-undo` (when history is enabled) | Automatically initializes local Git history on first eligible run; reversible via `/memory-undo <sha>` |

#### One-time Auto-Dream onboarding

When `autoDream` is not yet in `config.json` and you start Pi interactively in a Git repo with at least `5` eligible sessions, Pi asks once:
1. `Enable for this project only`
2. `Enable for all Git projects`
3. `Keep disabled (don't ask again)`

Non-Git directories are never prompted or processed in the background (ordinary Markdown memory still works normally). Local Git history initializes only once a model is available and a batch meets `minSessions`, and covers all tracked files across the memory directory.

<details>
<summary>Walkthrough: manual global review with <code>/memory-dream --global</code></summary>

1. **Preview locally, then open a fresh session.** `--dry-run` selects batches locally without calling a model or moving cursors:

   ```text
   /memory-dream --global --dry-run
   /new
   /memory-dream --global
   ```

   With `--global`, Pi opens a local preview so you can edit or delete evidence lines before sending anything to the model (cancel to send nothing).

2. **Inspect source-cited proposals.** Tools are blocked during the proposal turn. Citations use the last 8 chars of the session ID and physical JSONL line number:

   | No. | Action | Topic | Summary and change | Evidence |
   | --- | --- | --- | --- | --- |
   | 1 | write | pi-model-match-warnings | Check `enabledModels` against available models; deleting a definition in `models.json` does not remove its entry from the switch list. | [7ab31c92:L51] [e4c682b1:L62] [e4c682b1:L94] |

3. **Apply only approved items.** Reply `apply 1` (or `执行 1`) to write only that item in its original scope. `pin-candidate` suggestions are never auto-pinned—use `/memory-pin` yourself.
4. **Mark the batch as reviewed** (even if you skipped all proposals):

   ```text
   /memory-dream --global --mark
   /memory-dream --global --dry-run
   ```

</details>

<details>
<summary>Advanced <code>config.json</code> options for Auto-Dream</summary>

Path: `$PI_CODING_AGENT_DIR/pi-claude-memory/config.json`

```json
{
  "autoDream": {
    "enabled": true,
    "promoteGlobal": true,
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

- Set `promoteGlobal: true` to allow sanitized, repo-agnostic lessons to be promoted into `global` memory behind the deterministic privacy gate (blocks secrets, local/repo paths, repo names, SHAs, anchors, and private network addresses); omit or set `false` to keep background writes strictly project-only.
- Set `projects` to repo paths or project IDs to restrict scope, or omit it to cover all Git repos (`"*"` is rejected).
- Omit both `provider` and `modelId` to follow the active session model, or set both together to lock a specific model without fallback.
- Models that rely on foreground `before_provider_headers` / `before_provider_request` hooks may fail in background `streamSimple()` calls; Auto-Dream backs off safely and logs a hint to lock a direct `provider` + `modelId`.

</details>

### 3. Learning Reusable Skills (`/memory-learn`)

Turn a verified multi-step workflow from the current session into a native Pi Agent Skill (`SKILL.md`, plus optional `scripts/`, `references/`, or `assets/` when the agent decides bundled files help).

- **Zero everyday context overhead:** `skill_save` is registered with `defaultActive: false` and only activated during a `/memory-learn` turn, then immediately removed.
- **Interactive scope & trigger choice:** Before writing to disk, `/memory-learn` lets you choose **Project vs. Global** and **Progressive disclosure vs. Manual-only (`/skill:<name>`)**, placing the agent's recommendation and rationale first.
- **Native discovery, privacy gate & instant reload:** Skills are stored under `global/skills/` and `projects/<project-id>/skills/` (project overrides same-named global skills within this plugin), exposed via Pi's `resources_discover`, protected by the global privacy gate when saving to `global`, recorded as a single undoable Git commit when local history is enabled, and reloaded immediately.
- **Iterate & maintain:** Run `/memory-learn <skill-name> [changes]` to update an existing skill incrementally (unchanged attachments are preserved), `/memory-learn --list` to inspect saved skills, or `/memory-learn --delete <name>` to remove one.

### 4. Local History, Undo & Reference Checks

- **`/memory-undo --list` & `/memory-undo <sha>`:** View the last 10 memory commits or reverse a specific change. Rebuilds affected `MEMORY.md` indexes without rewinding Dream cursors.
- **`/memory-status`:** Local, read-only summary of project/global topic and pin counts, Auto-Dream config and last commit/failure state, local Git history `HEAD`, SQLite session index counts, and current checkout reference health.
- **`/memory-check`:** Local, read-only scan of backticked file paths (`./path`) and root `npm run <name>` scripts in the **current worktree**. Reports missing references without editing notes or calling a model.
- **`/memory-history init` (optional):** Only needed if you want local Git undo **without** enabling Auto-Dream (or in non-interactive clients via `init --confirm`). No remote is configured; deleted text remains in local `.git` history. Requires `git` on `PATH`.

## Tools & Commands Reference

### Model tools

| Tool | What it does |
| --- | --- |
| `memory_read` | Read one complete topic in the global or current project store. |
| `memory_write` | Create a new topic (never overwrites an existing file). |
| `memory_patch` | Replace a unique exact `old_text` fragment, optionally updating the summary. |
| `memory_delete` | Delete a topic when explicitly authorized by the user. |
| `memory_search` | Search global and current project topics by keyword, including short Chinese terms. |
| `session_search` | Search past local Pi sessions for snippets or JSONL line ranges. |

### Slash commands

| Command | What it does |
| --- | --- |
| `/memory-learn` | Distill or update a reusable Pi skill from the current session (`--project`/`--global`, `--auto`/`--manual`, `--list`, `--delete <name>`). |
| `/memory-pin` | Manage user-authored pins in `STANDING.md` (`--project`, `list`, `remove <n>`, `clear`). |
| `/memory-dream` | Review current project or `--global` sessions (`--dry-run` preview, `--mark` reviewed). |
| `/memory-index-sessions` | Import existing Pi sessions into the local SQLite index (default search mode). |
| `/memory-undo --list` · `/memory-undo <sha>` | List recent memory commits or reverse a specific commit without rewinding cursors. |
| `/memory-check` | Report explicit project file/script references missing from the current checkout. |
| `/memory-status` | Show read-only memory counts, Auto-Dream state, history HEAD, session index, and reference health. |
| `/memory-history init` | Opt in to local Git history manually (`init --confirm` for non-interactive clients). |

## Storage Layout & Guarantees

Data lives under `$PI_CODING_AGENT_DIR/pi-claude-memory/` (default `~/.pi/agent/pi-claude-memory/`):

```text
pi-claude-memory/
├── config.json               # optional settings
├── global/
│   ├── MEMORY.md             # generated topic index (untracked in Git)
│   ├── STANDING.md           # user-authored pins (read-only to tools & Auto-Dream)
│   ├── topics/<slug>.md      # Markdown source of truth
│   ├── skills/<name>/        # learned Pi Agent Skills (SKILL.md + optional scripts/references/assets)
│   └── dream-cursor.json     # reviewed session watermarks
├── projects/<project-id>/    # same layout, isolated per project
├── runtime/auto-dream/       # leases, cooldown/backoff, crash journals (Git-ignored)
└── sessions.db               # rebuildable SQLite session index (default mode)
```

**Core guarantees:**
1. **Markdown is the only topic store** — `MEMORY.md` is generated, and SQLite indexes sessions only.
2. **`STANDING.md` is strictly user-authored** — never modified by model tools, background Auto-Dream, or batch recovery.
3. **Strict global privacy boundary** — background `global` promotion is opt-in (`promoteGlobal: true`) and blocked by a deterministic privacy gate whenever secrets, repo identifiers, local/relative paths, SHAs, or session anchors appear.

<details>
<summary>Budgets and scope rules</summary>

- **Budgets:** Up to 30 topics per scope, 4,000 chars per new topic body, and 100 lines / 3,000 chars per `MEMORY.md` index (topics outside the index remain searchable).
- **Project scope:** Keyed by canonical Git root (shared across linked worktrees; isolated across same-name repos at different roots). Outside Git, keyed by real working directory; home and filesystem roots have no project scope. Start Pi inside the target repo to load its project memory.
- **Review batches:** Up to 8 sessions and 60,000 chars per batch including the memory snapshot. First scan checks files modified in the last 14 days; unfinished ranges do not age out. Dream review sessions are excluded from later scans.

</details>

## Comparison with `pi-hermes-memory`

| Aspect | Pi Claude Memory | [pi-hermes-memory v0.12.0](https://github.com/chandra447/pi-hermes-memory/blob/1588d9e3eee3a9210621ea3935b4e0d2dddfdd8b/README.md) |
| --- | --- | --- |
| Source of truth | Markdown topic files; SQLite indexes sessions only. | Markdown memory + SQLite search mirror (+ extended SQLite store in policy-only mode). |
| Prompt injection | Short global & project indexes plus user-authored pins. | Policy-only by default; optional full memory injection; pins in both modes. |
| Updates | Explicit topic ops with exact unique fragment `patch`. | Add, replace, or remove entries using substring matching. |
| Offline consolidation | Model-free `--dry-run`; proposals use Pi's selected model. | Local Markdown sync; `/memory-consolidate` uses a model. |
| Background writes | Off by default; opt-in Auto-Dream (`write`/`patch`/`merge`/`retire` + privacy-gated `promoteGlobal`) with atomic local Git undo. | Background review, correction saves, and session flushes can write memory. |

## Development & Credits

Requires Git for tests. Use an isolated Pi profile without either memory extension installed when running from source:

```bash
npm ci --ignore-scripts
npm run check
npm test
npm pack --dry-run --ignore-scripts --offline
pi -e ./src/index.ts
```

GitHub Actions runs type-checking, tests, and offline pack preview on Linux and Windows. See [CHANGELOG.md](./CHANGELOG.md) for release history.

Thanks to [chandra447/pi-hermes-memory](https://github.com/chandra447/pi-hermes-memory), the upstream project this independent fork builds on. Licensed under [MIT](./LICENSE).
