# Changelog

This file records changes to the Pi Claude Memory fork. For previous Hermes releases, see the [upstream changelog](docs/upstream/CHANGELOG.md) in the repository.

## [Unreleased]

### Added

- Opt-in, project-level background Auto-Dream (`write` and `patch` only, never `delete`, global memory, or `STANDING.md`) with a one-time interactive startup onboarding selector when at least 5 eligible sessions accumulate.
- Once enabled, Auto-Dream defaults to covering all Git repositories (with optional `projects` / `excludeProjects` filters), auto-initializes local Git history when absent, and follows the active session model via Pi's `streamSimple()` unless `provider` and `modelId` are both explicitly locked.
- Single-commit batch transactions (`MemoryHistory.commitBatch()`), crash-recovery journals, project run leases, cooldown/backoff state under `runtime/auto-dream/` (Git-ignored), an independent 60-second deadline, and all-or-nothing JSON/anchor/content/patch validation (tolerating a single outer JSON markdown fence).

### Fixed

- Refreshed the Git index stat cache (`git update-index -q --refresh`) before `/memory-undo` applies a reverse patch so restored files with newer mtimes do not falsely fail under `GIT_OPTIONAL_LOCKS=0`.

## [1.2.0]

### Added

- Opt-in local Git history records topic, standing-instruction, and Dream cursor writes. `/memory-undo` lists history or reverses an exact commit without rewinding Dream cursors.
- Read-only `/memory-check` reports literal project references not found in the current worktree. It does not change the memory prompt or call a model.

### Fixed

- Manual Dream omits Git evidence when Git is not installed and still collects eligible sessions.

## [1.1.0]

### Added

- Manual `/memory-dream` produces source-cited proposals in an empty review session. `--dry-run` reports candidate counts, line ranges, and evidence size without calling the model.
- Incremental review uses physical JSONL line numbers. `--mark` commits only the frozen ranges from a completed proposal, leaving unread lines for a later batch.
- Tool guards block every model tool during proposals. Explicit approval allows only the selected topic actions in the original scope; a failed write can be retried without allowing duplicate successful writes.
- Global review uses sessions from the launch directory only. Review, redact, or remove evidence lines in a local preview before sending them to the active model; removed lines can no longer be cited.

## [1.0.0]

First stable release of the independent fork.

### Changed

- When no topics match, `memory_search` reports which scopes it searched. If it searched project memory, it shows the project ID and working directory and explains how to search another repository's memory. Scope selection and ranking are unchanged.

## [1.0.0-beta.1]

First independent Beta candidate.

### Added

- Global and project Markdown topic indexes, with user-authored standing instructions in either scope.
- Topic search (including short Chinese terms), read, explicit create and delete, and exact-fragment patching that preserves unrelated text.
- Stable project scoping for linked worktrees and isolation for unrelated repositories with the same name.
- An explicit empty-index hint at session start. Session history search stays available through SQLite snippets or raw JSONL line anchors.
- English and Simplified Chinese usage guides, with automated checks on Linux and Windows.

### Changed from Hermes

- Durable topics are stored as Markdown, not in SQLite. The fork uses its own data directory and does not import the Hermes store.
- Removed background learning, consolidation, pre-compaction memory flushes, and the Hermes skill manager. Pi's own compaction and skill support are unchanged.
