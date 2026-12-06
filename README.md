# Pi Claude Memory

English | [简体中文](README.zh-CN.md)

Claude Code–style topic memory for [Pi](https://pi.dev), built as an independent fork of [pi-hermes-memory](https://github.com/chandra447/pi-hermes-memory).

- **Two short indexes.** Pi sees separate global and project topic summaries, then reads the matching Markdown file instead of loading every note.
- **Five topic tools.** Search, read, create, patch an exact fragment, or delete a topic explicitly. Creating a topic never overwrites another one.
- **Repository isolation.** Two repositories with the same name do not share memory; linked worktrees of one repository do.
- **No background learning.** `session_search` can find past Pi conversations without turning work updates into permanent notes. There is no automatic memory review or migration, and no change to Pi compaction.

## Install v1.0.0

Requires Pi 1.7+ and Node 22.19+. Use a separate Pi profile by setting `PI_CODING_AGENT_DIR` and `PI_CODING_AGENT_SESSION_DIR` before installing and starting Pi. Do not load this extension and Hermes together: both register some of the same tool names.

Once v1.0.0 is on npm, install this stable release from Bash:

```sh
npm_config_ignore_scripts=true pi install npm:@joshua-zyy/pi-claude-memory@1.0.0
```

On Windows PowerShell, run in a separate terminal:

```powershell
$env:npm_config_ignore_scripts = 'true'
pi install npm:@joshua-zyy/pi-claude-memory@1.0.0
Remove-Item Env:npm_config_ignore_scripts
```

Disabling install scripts lets npm use the SQLite dependency’s bundled binaries on supported platforms instead of triggering a native rebuild. It does not change the profile’s npm configuration.

## Try from source

From a checkout of this repository (Git is also needed by the tests):

```sh
npm ci --ignore-scripts
npm run check
npm test
pi -e ./src/index.ts
```

## Memory layout

The root is `$PI_CODING_AGENT_DIR/pi-claude-memory` (default agent directory: `~/.pi/agent`). This extension neither loads nor migrates Hermes memory.

```text
pi-claude-memory/
  config.json                  # optional
  global/
    STANDING.md
    MEMORY.md
    topics/*.md
  projects/<project-id>/
    STANDING.md
    MEMORY.md
    topics/*.md
  sessions.db                  # rebuildable session search index only
```

Global topics hold preferences and cross-project knowledge. Project topics use the canonical repository root of the Pi session's working directory; linked worktrees share an ID and unrelated repositories with the same name do not. Non-Git projects use their canonical working directory. Running commands in another repository does not switch project memory. If you work from a coordination directory, start Pi inside the target repository when you want that repository's own memory.

Topic files are the source of truth. Each has one summary line (up to 120 characters) followed by its Markdown body. Put important constraints directly in the summary. Tools cap each scope at 30 topics and each new body at 4,000 characters. The generated `MEMORY.md` is bounded to 100 lines and 3,000 characters per scope; omitted topics are still searchable. The index and user-authored standing instructions are snapshotted when the session starts and attached on each run. Changes appear in the prompt in a new session; tools read live data.

Only users should author `STANDING.md`: use `/memory-pin <rule>` for global rules or `/memory-pin --project <rule>` for the current project. Use `list`, `remove <n>`, or `clear` after the same prefix. A topic summary is reference context, not authority to run an action.

| Tool | Purpose |
| --- | --- |
| `memory_read` | Read a topic by `scope` and `topic`. |
| `memory_write` | Create a new topic; never overwrites an existing one. |
| `memory_patch` | Replace a unique exact `old_text` fragment with `new_text`. Optionally update the summary. |
| `memory_delete` | Explicitly remove a topic. |
| `memory_search` | Find topics globally and in the current project, including short Chinese terms. |
| `session_search` | Search past Pi sessions locally. |

The default session search returns SQLite-indexed text snippets. Use `/memory-index-sessions` to import all available sessions. To use raw JSONL line-range anchors instead, set `{"sessionSearch":{"variant":"anchors"}}` in `config.json`. The anchor variant does not build a database. Both modes honor `PI_CODING_AGENT_SESSION_DIR`.

## Manual memory review (v1.5 development)

The published v1.0.0 does not include `/memory-dream`. To try it from this development branch:

1. Run `/memory-dream --dry-run` in any session to see the local candidate counts, physical JSONL line ranges, and evidence size. It sends nothing to the model and saves no cursor.
2. Open an empty session with `/new`, then run `/memory-dream`. It sends a bounded package of the current project's history and memory to Pi's selected model. All model tools are blocked during the proposal. For `--global`, only sessions from the exact launch directory are eligible. Start from a non-repository directory and inspect or redact the local preview before saving it to send. Cancel to keep it local.
3. If you want to apply topic proposals, reply with their numbers, e.g. `apply 1,3`. Only the selected topic actions in the original scope are allowed for that reply. A `pin-candidate` is advisory; use `/memory-pin` yourself if desired.
4. When finished reviewing, run `/memory-dream --mark` (or `/memory-dream --global --mark`) in that review session. It commits only that completed batch's frozen ranges to the scope's `dream-cursor.json`, including when you accept no changes. Dry runs, aborted runs, and invalid proposals cannot be marked.

The first scan considers files modified in the last 14 days, including older sessions resumed during that window. Unreviewed lines remain eligible after that window; the cursor only advances through contiguous physical lines included in a reviewed batch. A batch includes up to eight sessions and 60,000 characters including the memory snapshot. Review sessions are excluded from future Dream scans, and project Git history is reference only.

## Development and project history

GitHub Actions checks types, runs tests, and previews the npm package on Linux and Windows. This workflow does not publish anything.

`PLAN.md` describes this fork’s direction; [CHANGELOG.md](./CHANGELOG.md) records its releases. See [the v1 validation plan](https://github.com/joshua-zyy/pi-claude-memory/blob/main/docs/v1-validation.md) for the test criteria. The original Hermes plan and changelog are preserved under `docs/upstream/`. The older versioned docs describe Hermes, not this fork.
