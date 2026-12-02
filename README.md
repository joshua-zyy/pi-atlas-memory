# Pi Claude Memory

A standalone fork of [pi-hermes-memory](https://github.com/chandra447/pi-hermes-memory) for Pi 1.7+. Keep durable memory as small, editable Markdown topics. There is no background learning, Dreaming, migration, or change to Pi compaction in v1.

## Try it locally

Prerequisites: Pi 1.7+, Node 22.19+ and Git (for development tests).

```sh
npm ci --ignore-scripts
npm run check
npm test
pi -e ./src/index.ts
```

The locked SQLite dependency bundles prebuilt binaries for supported platforms; `--ignore-scripts` skips npm’s implicit native rebuild.

Disable the Hermes extension in the test profile: the two extensions register overlapping tool names. This project uses the npm name `@joshua-zyy/pi-claude-memory` in its metadata; this branch does not publish it.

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

Historical upstream plans and changes are kept for attribution in `docs/`, `PLAN.md`, and `CHANGELOG.md`; they do not describe this fork. See [the v1 validation plan](docs/v1-validation.md) before moving to Dreaming.
