# Pi Claude Memory Plan

Pi Claude Memory is an independent product fork of pi-hermes-memory. This is the plan for this fork. The original Hermes plan and release notes are in [`docs/upstream/`](docs/upstream/).

## v1 scope

- Keep long-term knowledge in Markdown topic files, with separate global and project indexes and explicit user-authored pins.
- Resolve project scope from the Pi session's working directory. Linked worktrees share one scope; unrelated repositories with the same name do not.
- Keep session history search separate from topic memory. Use it for handoffs and past conversations without turning task progress into long-term notes.
- Keep out background learning, automatic consolidation, implicit migration, and changes to Pi compaction.

## Beta release checks

- Keep the [English](README.md) and [Chinese](README.zh-CN.md) instructions in sync. Record changes to this fork in [CHANGELOG.md](./CHANGELOG.md).
- Run the [CI workflow](.github/workflows/ci.yml) on Linux and Windows: install locked dependencies, type-check, run the tests, and preview the npm package contents.
- Before publishing, install the actual tarball in a separate Pi profile and check startup without a model request. Publish only an explicitly approved artifact under the `beta` tag, then verify installation from npm before switching a daily profile.
- Keep behavior evaluation separate from automated tests; see [v1 validation](docs/v1-validation.md).

## After Beta

Prioritize verified retrieval, scope, or update problems from real use. Revisit a manual Dreaming preview only when there are concrete examples of useful rules being missed. Revisit migration separately if users need it; do not import Hermes data by default.

## Upstream maintenance

Review upstream fixes for the code we still share, particularly session parsing, search, and storage. Bring over applicable fixes with their tests rather than merging the whole upstream branch into this fork.
