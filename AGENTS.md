# Pi Claude Memory

This is the independent product fork. Make product changes here, not in the upstream-maintenance checkout.

- Markdown topics are the only source of topic data; `MEMORY.md` is a generated index and SQLite indexes sessions only.
- `STANDING.md` is user-authored and read-only to tools and background tasks.
- Automated tests must use an isolated Pi agent directory and synthetic transcripts; never touch real user data, push, or publish during local verification.
- Run `npm run check` and `npm test` before committing (`docs/0.x/` and `docs/upstream/` are historical).
