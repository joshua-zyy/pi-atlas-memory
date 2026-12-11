# Changelog

This file records changes to Pi Atlas Memory (formerly `@joshua-zyy/pi-claude-memory`, forked from `pi-hermes-memory`; earlier upstream history is preserved in git history).

## [1.4.3]

### Changed

- Auto-Dream now inherits the active Pi session's thinking level by default when `autoDream.reasoning` is omitted (matching `provider`/`modelId` inheritance, automatically skipped on non-reasoning models), removes the hardcoded `4096` `maxTokens` cap so reasoning models no longer truncate with `stopReason: "length"`, raises the default call timeout to `180s` (with a `240s` lease floor), and displays the active reasoning mode in `/memory-status`.
- Slimmed `sqlite-native` to catch real `better-sqlite3` ABI mismatches inside `new Database(...)` with clear manual rebuild instructions instead of running silent background `npm rebuild` commands.
- Removed unused upstream leftovers (`src/lifecycle-timing.ts`, dead session retention/exclude plumbing, legacy `StandingInstructions` compatibility fields, undocumented `--progressive` alias, stale `docs/PUBLISHING.md`, and unreferenced legacy diagrams).

### Fixed

- Unified GitHub token detection in `content-scanner` (`github_pat_*` and `gho_`/`ghs_`/`ghr_` prefixes) so Auto-Dream sampling, global privacy gating, and `memory_write` match `session_search` redaction.
- Switched SQLite `messages` to a composite primary key `PRIMARY KEY (session_id, id)` with automatic in-place upgrade and `(session_id, id)` search deduplication so Pi `/fork` sessions reusing message IDs are never silently dropped.
- Capped individual Dream transcript lines at 4,000 characters (`[truncated]`) so a single oversized message can never permanently stall a session's Dream cursor.
- Isolated invalid `config.json` errors in extension startup so `/memory-status` and all memory tools still register when Auto-Dream configuration is malformed.
- Made `/memory-status` read existing unopened `sessions.db` files strictly read-only (`getReadOnlyStats`) and count topics via `TopicStore.count()`, fixed the 2,000-character fencepost bug and `#`-prefix round-trip rejection in `StandingInstructions`, restored legacy `pi-claude-memory-dream-review` detection in `/memory-dream`, wired `AbortSignal` directly into `MemoryHistory.commitBatch`, and stopped swallowing corrupt Auto-Dream runtime state or skill directory I/O errors.

## [1.4.2]

### Changed

- Renamed the package and repository from `@joshua-zyy/pi-claude-memory` (`Pi Claude Memory`) to model-agnostic **`pi-atlas-memory`** (`Pi Atlas Memory`).
- New installs store data under `$PI_CODING_AGENT_DIR/pi-atlas-memory/`; existing installations with `$PI_CODING_AGENT_DIR/pi-claude-memory/` are automatically preserved without moving files, and Dream session filtering recognizes both `pi-atlas-memory-dream-review` and legacy `pi-claude-memory-dream-review` entries.

### Added

- `/memory-learn` workflow to distill verified multi-step workflows into native Pi Agent Skills (`SKILL.md` with optional `scripts/`, `references/`, and `assets/`), with interactive Project/Global scope and progressive/manual trigger selection, deterministic global privacy gating, atomic local Git undo history, and instant reload (`skill_save` stays inactive outside `/memory-learn` turns).
- Pi Memory Arena v2.0 benchmark suite (`v2-lifecycle` 30-case suite with 50-session engineering haystack, `idle-tax` scaling probes, independent LLM Judge, concurrency/resume checkpoints, and chart generation in `benchmarks/generate-charts.py`).

### Fixed

- Scoped `session_search` to the current project (or canonical Git repository root for subdirectories) by default with explicit `allProjects: true` opt-in for cross-project lookup, preventing foreign-project session snippets from entering model tool traces on mid-tier models.
- Added output-layer credential redaction (`redactSecrets`) in `session_search` and `credential_uri` detection in `content-scanner`, masking API keys, GitHub PATs, Bearer tokens, PEM private keys, inline password/secret/token assignments, and credentialed database URIs while preserving bare environment variable names and ordinary URLs.
- Switched `session_search` FTS5 ordering from pure recency to BM25 relevance (`bm25(message_fts) ASC, m.timestamp DESC`) with partial-AND top-up and per-session result diversity (two-pass max-2-per-session primary selection), dramatically improving multi-session recall and cutting redundant search calls.
- Batched `indexChangedSessions` inside a single SQLite transaction and raised startup `SESSION_BACKFILL_MAX_FILES` from `50` to `200` so large cold session histories index faster without silently truncating older sessions.
- Switched README benchmark figure and repository links to absolute GitHub URLs so images render reliably on npmjs.com without bloating the published tarball, and split Arena v2 tests into `tests/benchmarks/arena-v2.test.ts` to eliminate Windows CI single-file timeout flakes.

## [1.4.1]

### Fixed

- Excluded the active live session ID from `session_search` so the user's current question is never echoed back as a past conversation hit or allowed to short-circuit relaxed FTS fallback queries.
- Refined `session_search` tool guidelines and empty-result messaging so models omit redundant `role` splits and avoid repeated empty-search loops when no past messages match.

## [1.4.0]

### Added

- Autonomous Auto-Dream topic consolidation with `merge` and `retire` operations (bounded to at most 5 project ops and 2 removals per batch, refusing to remove truncated or credential-redacted topics, and self-healing full 30/30 topic stores inside a single reversible local Git commit).
- Opt-in sanitized global promotion (`autoDream.promoteGlobal`, enabled by the interactive onboarding selector) protected by a deterministic privacy gate that blocks secrets, local/relative paths, repo names, project IDs, SHAs, session anchors, private IPs, and SSH remotes.
- Read-only `/memory-status` command showing project/global topic and pin counts, Auto-Dream configuration and last commit/failure backoff state, local Git history `HEAD`, SQLite session index counts, and current worktree reference health without creating files or calling a model.
- Auto-Dream failure visibility: persists failure reasons and consecutive failure counts, surfaces once-per-backoff startup notices, and feeds read-only `/memory-check` stale-reference signals into background consolidation prompts.
- Local benchmark suite (`npm run bench`, `bench:llm`, `bench:arena`, `bench:compare`) with retrieval, privacy-gate, throughput, governance, LongMemEval, and cross-plugin Arena evaluation (excluded from the published npm tarball).

### Changed

- Removed the experimental `anchors` session-search mode (`sessionSearch.variant`); `session_search` now uses SQLite FTS5 exclusively and `/memory-index-sessions` is always registered.

### Fixed

- Normalized Windows backslash paths (`\` vs `/`) in `session_parser`, `session_indexer`, and `session_search` so project-filtered `session_search` reliably matches Windows sessions (including legacy un-reindexed rows) without colliding same-name repositories.
- Clarified the Auto-Dream `globalOperations` JSON schema so models include verbatim evidence anchors while keeping private details out of topic metadata and bodies.

## [1.3.1]

### Changed

- Simplified the source codebase and test suite by over 50% and removed unwired upstream exports without changing public tools, commands, or storage guarantees.
- Reordered Auto-Dream onboarding choices to put `Enable for this project only` first and clarified what content is sent to the model and that local Git history covers the entire memory directory.
- Restructured the English and Simplified Chinese READMEs around the user workflow with a lifecycle diagram, side-by-side `/memory-dream` vs. `Auto-Dream` comparison, and collapsible advanced sections.

### Fixed

- Enforced Git repository checks for Auto-Dream scheduling and execution so non-Git directories are never prompted or processed in the background, and matched path-based `excludeProjects` via shared Git common directory while safely skipping ambiguous external-git-dir linked worktrees.
- Improved Auto-Dream safety ordering: recover interrupted batch journals even when the model is unavailable, validate a clean memory repo and bind `HEAD` before collecting snapshots, initialize local Git history only when a model is available and the session threshold is met, and re-collect fresh snapshots immediately after first-time baseline creation.
- Decoupled eligible session counting from batch character budgets so a single large session no longer stalls `minSessions` thresholds, and stripped inherited `GIT_*` environment variables in Dream Git collection and test fixtures.
- Moved Windows lock liveness probing out of SQLite `BEGIN IMMEDIATE` write transactions with short PID caching, widened `.history-mutation` wait backoff to prevent Windows CI lock contention timeouts, and ensured lock release errors warn and queue cleanup instead of masking committed writes.
- Restored readable-record salvage and pre-rename lock ownership verification during SQLite corruption recovery, wired session search queries into automatic corruption recovery, and enforced `STANDING.md` read-only guards in batch recovery journals.

## [1.3.0]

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
