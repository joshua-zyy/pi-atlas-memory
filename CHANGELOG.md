# Changelog

This file records changes to the Pi Claude Memory fork. For previous Hermes releases, see the [upstream changelog](docs/upstream/CHANGELOG.md) in the repository.

## [Unreleased]

### Added

- Manual `/memory-dream` for bounded, source-cited memory proposals in an empty review session, with tools blocked until explicit approval, a local dry run, a global send preview, and explicit marking of frozen JSONL line ranges.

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
