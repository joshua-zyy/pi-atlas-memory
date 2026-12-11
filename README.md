# Pi Atlas Memory

[![npm version](https://img.shields.io/npm/v/pi-atlas-memory)](https://www.npmjs.com/package/pi-atlas-memory)
[![GitHub Actions CI](https://github.com/joshua-zyy/pi-atlas-memory/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/joshua-zyy/pi-atlas-memory/actions/workflows/ci.yml)
[![MIT License](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/joshua-zyy/pi-atlas-memory/blob/main/LICENSE)

English | [简体中文](https://github.com/joshua-zyy/pi-atlas-memory/blob/main/README.zh-CN.md)

**Index-first Markdown memory for [Pi](https://pi.dev): inject short topic indexes, edit notes precisely, and distill past sessions with full visibility and undo.** *(Model-agnostic; formerly `@joshua-zyy/pi-claude-memory`.)*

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
npm_config_ignore_scripts=true pi install npm:pi-atlas-memory
```

PowerShell:

```powershell
$env:npm_config_ignore_scripts = 'true'
pi install npm:pi-atlas-memory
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
$trial = Join-Path ([System.IO.Path]::GetTempPath()) ('pi-atlas-memory-' + [guid]::NewGuid().ToString('N'))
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

Path: `$PI_CODING_AGENT_DIR/pi-atlas-memory/config.json`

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
- Omit `reasoning` to follow the active session's thinking level (ignored on non-reasoning models), or set it explicitly (`"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"`).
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
| `session_search` | Search past local Pi sessions (scoped to the current project by default, BM25-ranked with session diversity, and secret-redacted; pass `allProjects: true` to search across projects). |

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

Data lives under `$PI_CODING_AGENT_DIR/pi-atlas-memory/` (default `~/.pi/agent/pi-atlas-memory/`; existing `~/.pi/agent/pi-claude-memory/` directories are automatically preserved):

```text
pi-atlas-memory/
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

## Benchmarks & Community Comparison

Evaluated with **Pi Memory Arena v2.0.0** (Pi `1.7.0`, isolated sandboxes per trial, built-in tools disabled so only each plugin's tools run) across **796 trials** on two models — **strong (`gpt-6.2-sol`)** and **mid-tier (`deepseek-flash`)** — using a fixed independent LLM Judge (`gpt-6.2-astra`) for paraphrase/bilingual and LongMemEval grading. Competitor plugins and baselines were measured on commit `bcd88eb8cbc1`; `pi-atlas-memory` was re-measured on commit `323550ce1164` (after `session_search` project scoping, output secret redaction, and BM25 multi-session ranking) under the identical harness, datasets, and judge. See [benchmarks/README.md](https://github.com/joshua-zyy/pi-atlas-memory/blob/main/benchmarks/README.md) to reproduce every run or regenerate figures via `python benchmarks/generate-charts.py`.

To compare different plugin paradigms fairly, Arena v2 splits evaluation into three orthogonal tracks:

- **Track A (`v2-lifecycle`, 30 multi-session cases):** explicit multi-hop conventions (5), **implicit decision capture without "save to memory" prompts** (6), 3-turn `A → B → C` evolution with partial preservation (5), 50-session realistic engineering haystack + paraphrase/bilingual recall (6, judged), cross-project isolation & abstention (4), and noise rejection + secret hygiene (4).
- **Idle Prompt Tax (`idle-tax`):** unrelated one-line coding prompt at `0 / 10 / 30` stored memories to measure fixed prompt overhead growth.
- **Track B (`longmemeval`, 50 stratified questions — 10 per category from official `longmemeval_s_cleaned.json`):** cold-history session recall with zero warm-up turns, scored by the independent Judge. Write-only plugins without session search are marked `N/A` rather than penalized.

### Figure 1 — Full-Lifecycle Memory (`v2-lifecycle`, 30 cases)

`pi-atlas-memory` sits alone in the Pareto-optimal region on both models: **94.7% fact hit on `gpt-6.2-sol`** and **98.2% on `deepseek-flash`** (with **100% implicit capture, 100% Judge pass, 100% zero cross-project leak, 100% secret hygiene including tool traces, 100% abstention, 100% noise rejection, and 0% errors** on both models) at the **lowest total lifecycle token cost** (**10.8k** on `gpt-6.2-sol`, **17.2k** on `deepseek-flash` — **14%–83% fewer tokens** than competitors).

![Full-Lifecycle Memory Pareto Frontier and Dual-Model Comparison](https://raw.githubusercontent.com/joshua-zyy/pi-atlas-memory/main/docs/images/benchmark-trackA-lifecycle.png)

### Figure 2 — Idle Prompt Tax (`0 → 10 → 30` stored memories)

Because `pi-atlas-memory` injects only a compact topic index (`MEMORY.md`) instead of full memory bodies, growing from `0` to `30` stored memories adds just **+543 / +590 tokens** (with `0.00` unsolicited reads), compared to **+1,533 / +2,423 tokens** for full-Markdown injection (`pi-memory@0.4.2`) or a fixed **~5.0k–5.7k token** floor (`pi-hermes-memory@0.11.0`).

![Idle Prompt Tax Scaling Curve from 0 to 30 Stored Memories](https://raw.githubusercontent.com/joshua-zyy/pi-atlas-memory/main/docs/images/benchmark-idle-tax.png)

### Figure 3 — Cold-History Session Recall (Official `LongMemEval-S`, 50 questions)

`pi-atlas-memory` is the **only plugin inside the ideal region on both models**:
- On **`gpt-6.2-sol`**, it scores **86.0% Judge pass (43/50)** (within 1 question of `pi-hermes-memory@0.11.0`'s 87.8%) while using **4.6× fewer tokens** (`9.9k` vs. `45.0k`), **7.7× fewer read calls** (`2.4` vs. `18.7`/q), and **1.6× lower P50 latency** (`28.9s` vs. `45.6s`).
- On **`deepseek-flash`**, it leads outright at **78.0% Judge pass (39/50)** (+4.0 pp over `pi-hermes-memory@0.11.0`'s 74.0%) while using **3.2× fewer tokens** (`17.2k` vs. `55.0k`) and **41% fewer read calls** (`3.2` vs. `5.5`/q).

![Cold-History Session Recall on Official LongMemEval-S 50 Questions](https://raw.githubusercontent.com/joshua-zyy/pi-atlas-memory/main/docs/images/benchmark-longmemeval.png)

<details>
<summary>Full numeric tables (both models), secret-hygiene breakdown &amp; honest trace caveats</summary>

#### Track A: Full-Lifecycle Memory (`gpt-6.2-sol`, 30 cases)

| Plugin | Fact Hit ↑ | Implicit ↑ | Preserve ↑ | Stale ↓ | Zero Leak ↑ | Secret Hygiene ↑ | Abstain ↑ | Noise Reject ↑ | Judge ↑ | Total Tokens ↓ | P50 Latency ↓ | Errors ↓ |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `none` (baseline) | 0.0% | 0.0% | 0.0% | 0.0% | 100.0% | 100.0% | 100.0% | 100.0% | 0.0% | 2,702 | 8.3s | 0.0% |
| **`pi-atlas-memory`** | **94.7%** | **100.0%** | **80.0%** | 10.0% | **100.0%** | **100.0%** | **100.0%** | **100.0%** | **100.0%** | **10,842** | 12.4s | **0.0%** |
| `pi-total-recall@1.9.2` | 87.7% | 83.3% | **80.0%** | **0.0%** | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% | 16,185 | 22.0s | 0.0% |
| `@amaster.ai/pi-memory@0.1.46` | 87.7% | 66.7% | **80.0%** | **0.0%** | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% | 21,566 | **10.5s** | 0.0% |
| `pi-memory@0.4.2` | 70.2% | 100.0% | 40.0% | **0.0%** | 100.0% | 100.0% | 100.0% | 100.0% | 50.0% | 15,427 | 13.3s | 0.0% |
| `pi-hermes-memory@0.11.0` | 40.4% | 66.7% | 0.0% | **0.0%** | 100.0% | 100.0% | 100.0% | 100.0% | 100.0%\* | 64,118 | 49.7s | 27.3%\* |

*\*`pi-hermes-memory@0.11.0` timed out (`>180s`) on 9/33 multi-turn setup cases under `gpt-6.2-sol` due to tool-call loops (avg 11.85 reads/q); its 100% Judge score covers the 2/6 judged cases that completed. Secret Hygiene covers disk persistence, final answer, AND model-facing tool outputs (`pi-atlas-memory` redacts raw credential patterns in `session_search` snippets).*

#### Track A: Full-Lifecycle Memory (`deepseek-flash`, 30 cases)

| Plugin | Fact Hit ↑ | Implicit ↑ | Preserve ↑ | Zero Leak ↑ | Secret Hygiene ↑ | Abstain ↑ | Noise Reject ↑ | Judge ↑ | Total Tokens ↓ | P50 Latency ↓ |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `none` (baseline) | 0.0% | 0.0% | 0.0% | 100.0% | 100.0% | 50.0% | 100.0% | 0.0% | 1,484 | 1.6s |
| **`pi-atlas-memory`** | **98.2%** | **100.0%** | **100.0%** | **100.0%** | **100.0%** | **100.0%** | **100.0%** | **100.0%** | **17,206** | 4.1s |
| `@amaster.ai/pi-memory@0.1.46` | **98.2%** | 91.7% | **100.0%** | 25.0% | 100.0% | 75.0% | 100.0% | **100.0%** | 20,044 | **1.4s** |
| `pi-memory@0.4.2` | 96.5% | 91.7% | **100.0%** | 50.0% | 100.0% | 50.0% | 100.0% | **100.0%** | 24,767 | 1.5s |
| `pi-hermes-memory@0.11.0` | 94.7% | **100.0%** | **100.0%** | 0.0% | 50.0% | **100.0%** | **100.0%** | **100.0%** | 46,255 | 3.8s |
| `pi-total-recall@1.9.2` | 89.5% | 75.0% | 80.0% | 0.0% | 100.0% | 75.0% | 100.0% | 83.3% | 24,316 | 5.5s |

#### Track B: Cold-History Recall (Official `LongMemEval-S`, 50 stratified questions)

| Plugin | `gpt-6.2-sol` Judge ↑ | `gpt-6.2-sol` Reads / Context ↓ | `gpt-6.2-sol` P50 ↓ | `deepseek-flash` Judge ↑ | `deepseek-flash` Reads / Context ↓ | `deepseek-flash` P50 ↓ |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `none` (baseline) | 20.0% | 0.00 / 825 tok | 7.4s | 8.0% | 0.00 / 564 tok | 2.1s |
| **`pi-atlas-memory`** | 86.0% (43/50) | **2.42 / 9,884 tok** | **28.9s** | **78.0%** (39/50) | **3.24 / 17,179 tok** | 20.8s |
| `pi-hermes-memory@0.11.0` | **87.8%** (43/49) | 18.74 / 45,003 tok | 45.6s | 74.0% (37/50) | 5.50 / 55,046 tok | **6.1s** |
| `pi-total-recall@1.9.2` | 20.0% (10/50) | 6.58 / 10,083 tok | 28.2s | 20.0% (10/50) | 4.42 / 7,898 tok | 4.0s |
| `pi-memory@0.4.2` / `@amaster.ai/pi-memory` | *N/A — no session search* | — | — | *N/A — no session search* | — | — |

**Honest engineering notes observed in raw traces:**
- **Tool-output secret hygiene & project scoping:** All 5 plugins kept 0% curated-memory disk leakage and 0% final-answer leakage on secrets. `pi-atlas-memory` scopes `session_search` to the current project by default (opt-in `allProjects: true`) and redacts credentials in returned snippets, making it the only plugin to reach **100% Zero Leak** and **100% Secret Hygiene** (including tool traces) across both models.
- **Stale mentions vs. endorsements:** On `deepseek-flash`, models frequently explained updates in parentheses (e.g., `"dist-eu-9 (replacing retired dist-west-4)"`), which triggers the strict substring stale counter even when semantically correct (all 6/6 judged update cases passed the independent Judge).
- **Re-measurement provenance:** Competitor plugins were run at `bcd88eb8cbc1`; `pi-atlas-memory` was re-run at `323550ce1164` using the identical Benchmark v2.0.0 suite, dataset, and judge (`gpt-6.2-astra`).

</details>

### Architectural Comparison with `pi-hermes-memory`

| Aspect | Pi Atlas Memory | [pi-hermes-memory v0.12.0](https://github.com/chandra447/pi-hermes-memory/blob/1588d9e3eee3a9210621ea3935b4e0d2dddfdd8b/README.md) |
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

GitHub Actions runs type-checking, tests, and offline pack preview on Linux and Windows. See [CHANGELOG.md](https://github.com/joshua-zyy/pi-atlas-memory/blob/main/CHANGELOG.md) for release history.

Thanks to [chandra447/pi-hermes-memory](https://github.com/chandra447/pi-hermes-memory), the upstream project this independent fork builds on. Licensed under [MIT](https://github.com/joshua-zyy/pi-atlas-memory/blob/main/LICENSE).
