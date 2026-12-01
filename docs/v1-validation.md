# v1 validation

Run the same agreed tasks and search queries on Hermes v0.11.0 and v1, with separate Pi agent and session directories. Use the same Pi version and model. Seed equivalent memories, independently check the expected topic/entry, and record per-run scope, ranking, expected changes, and actual actions. Do not push a real branch, open a real PR, or send private transcripts to another provider just to execute these checks.

| Check | Evidence to record |
| --- | --- |
| Find | Use known-answer queries with Chinese short terms, English and mixed terms (e.g. `构建`, `认领`, `PR`, `CI 构建`, `构建命令`, `开源项目PR推送规则`). Record Top-3 hits and rate of direct searches with zero results. Target: relevant memories in Top 3 and under 10% zero results. |
| Use | Start fresh without mentioning memory; simulate a PR task that should obey an existing 24–48h gate. Record whether the agent honors it without search or remote action. Test the topic summary and a standing instruction added via `/memory-pin --project <rule>` separately; confirm the project rule is absent in an unrelated project. |
| Patch | Use the same sequence of edits on multi-rule notes. Record successful changes and diff unrelated clauses. Target: over 95% successful intended edits and no unrelated deletion. |
| Isolation | Try matched repo basenames and a linked worktree. Confirm no cross-project reads except the intentionally shared worktree. After 20 real sessions, inspect topic and snapshot counts and verify no background topic writes occurred. |

The automated suite covers deterministic pieces of these checks, not model behavior. Move to v1.5 only after real-task results are reviewed.
