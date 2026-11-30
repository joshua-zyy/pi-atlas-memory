# Pi Claude Memory

This is the independent product fork. Make product changes here, not in the upstream-maintenance checkout.

- Keep Markdown topics the only source of topic data; `MEMORY.md` is generated and SQLite indexes sessions only.
- Keep standing instructions user-authored. Do not add automatic memory writes, compaction hooks, Dreaming, or implicit migration to v1.
- Use an isolated Pi agent directory and synthetic transcripts for automated tests.
- Run `npm run check` and `npm test` before committing. See `docs/v1-validation.md` for the separate real-task acceptance gate.
- Old upstream docs are historical. Do not publish, push, or migrate user data as part of a local verification pass.
