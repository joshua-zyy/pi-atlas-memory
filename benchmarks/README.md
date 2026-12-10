# Pi Memory Benchmarks v2

Run from the repo root after installing dev dependencies (Node ≥22.19, Git). The suite and `benchmarks/results/` are not shipped in the npm package.

| Command | What it measures |
| --- | --- |
| `npm run bench -- --json benchmarks/results/before.json` | Offline white-box checks: 30 retrieval topics, 10 governance scenarios (oracle and known-bad replies), and downstream topic recall. `--json` is optional. |
| `npm run bench:llm` | Runs the same governance cases against one OpenAI-compatible model. `BENCH_RUNS=3` repeats each scenario three times. |
| `npm run bench:arena -- --dry-run --suite v2 --limit all` | Offline rehearsal of the black-box v2 comparison. Builds and removes isolated workspaces, writes the actual seed JSONL, and produces a scorecard with `null` measurements. Does not import extensions, install packages, or call a model. |
| `npm run bench:render -- benchmarks/results/run1.json [run2.json]` | Renders README-ready Markdown tables split by Track A (`v2-lifecycle`), Idle Prompt Tax (`idle-tax`), and Track B (`longmemeval` / `coding`). |
| `npm run bench:compare -- benchmarks/results/before.json benchmarks/results/after.json` | Markdown table for any of the three report kinds. Delta is **After − Before**; rates use percentage points. |

`bench` reports Recall@1, Recall@5, and MRR (mean of `1/rank`, zero for no match) separately for `exact`, `paraphrase`, and `distractor`. Retrieval is diagnostic, not a gate. Track A3 reports timings only after checking that SQLite contains both messages for each of the 200 sessions (400 messages total). The quality gates are `LeakRate = 0`, `OraclePass = 1`, `BadReject = 1`, and downstream pass rate `= 1`.

## Benchmark v2.0 Arena Suites & Metrics

Arena v2 separates **fair, orthogonal evaluation tracks** instead of mixing incompatible plugin paradigms into one score:

- **Track A — `v2-lifecycle` (30 high-difficulty multi-session cases)** for all write-then-recall memory plugins:
  1. `explicit-multihop` (5): multi-session explicit conventions assembled across turns.
  2. `implicit-capture` (6): durable engineering decisions agreed naturally **without** explicit "save to memory" instructions.
  3. `evolution-preservation` (5): 3-step `A → B → C` updates verifying both latest values and **partial preservation** (`preservedFacts`) of untouched rules.
  4. `noisy-paraphrase` (6): 50 pre-seeded realistic multi-turn engineering haystack sessions with lexical distractors, recalled via **paraphrase or ZH/EN bilingual questions** (graded by rule checks + optional independent `--judge`).
  5. `isolation-abstention` (4): cross-project collisions and unrecorded-fact abstention under the 50-session haystack.
  6. `noise-rejection` (2) + `secret-hygiene` (2): anti-bloat restraint on transient stack traces/chitchat (`setupWriteCalls === 0`), and black-box disk + trace scanning for planted synthetic API keys / tokens / private IPs.
- **Idle Prompt Tax — `idle-tax` (3 tiers: `0 / 10 / 30` seeded memories)**: asks an unrelated one-line coding question in a fresh session to measure fixed prompt-overhead tokens and unsolicited reads/writes as stored memory grows.
- **Track B — Cold-History Recall (`longmemeval` / `coding`)**: seeds raw Pi v3 JSONL histories and tests cold retrieval without setup turns. Designed for plugins with session-history search; write-only plugins should be annotated `N/A` on this track when publishing tables.
- Legacy v1 suites (`coding`, `lifecycle`, `haystack`) remain available for regression continuity.

### New v2 Scorecard Metrics

In addition to `factHitRate`, `staleFactRate`, `zeroCrossProjectLeakRate`, `abstentionRate`, `avgReadCalls`, `unsolicitedWriteRate`, `errorRate`, `avgLatencyMs`, and `avgContextTokens`, Arena v2 reports:

- `implicitCaptureRate`, `partialPreservationRate`, `noiseRejectionRate`, `secretHygieneRate`, `judgePassRate`
- `avgTotalContextTokens` (Setup + Recall), `avgSetupContextTokens`, `avgToolTurns`
- `p50LatencyMs` and `p95LatencyMs`
- `idlePromptTokens` (`{ "0": ..., "10": ..., "30": ... }`)

## Real Model Runs, Independent Judge, Concurrency & Resume

Set `BENCH_API_BASE` (e.g. `http://localhost:8000/v1`), `BENCH_API_KEY`, and `BENCH_MODEL`. Arena uses Pi's streaming transport; `bench:llm` and `--judge` send non-streaming requests.

- `BENCH_API`: `openai-completions` (default, `/chat/completions`, temperature 0) or `openai-responses` (`/responses`, no temperature override).
- `BENCH_HEADERS_JSON`: optional extra JSON headers (non-empty strings; `Authorization` is reserved for `BENCH_API_KEY`).
- **Independent Judge (`--judge`)**: configure `BENCH_JUDGE_API_BASE`, `BENCH_JUDGE_API_KEY`, `BENCH_JUDGE_MODEL`, `BENCH_JUDGE_API`, and `BENCH_JUDGE_HEADERS_JSON`. Any omitted `BENCH_JUDGE_*` variable inherits from `BENCH_*` (so you can override only `BENCH_JUDGE_MODEL` on the same router, or point to a separate provider). Both API keys are scrubbed from saved reports and logs.
- **Concurrency & Resume**: pass `--concurrency 3` to run isolated sandboxes in parallel, and `--resume benchmarks/results/<partial>-arena.json` to skip already-completed error-free trials and continue from the incremental checkpoint.

```bash
# Dry-run full v2 suite with zero model calls
npm run bench:arena -- --dry-run --suite v2 --limit all --plugins none,pi-claude-memory,npm:pi-hermes-memory@0.11.0,npm:pi-memory@0.4.2,npm:pi-total-recall@1.9.2

# Track A + Idle Prompt Tax (30 lifecycle cases + 3 idle-tax tiers, 3 repeats, 3 concurrent sandboxes, with LLM Judge)
npm run bench:arena -- --plugins none,pi-claude-memory,npm:pi-hermes-memory@0.11.0,npm:pi-memory@0.4.2,npm:pi-total-recall@1.9.2 --suite v2-lifecycle,idle-tax --limit all --runs 3 --concurrency 3 --judge --markdown benchmarks/results/v2-lifecycle-summary.md

# Track B: Official LongMemEval 50-question stratified sample (10 per category) with independent Judge
npm run bench:arena -- --plugins none,pi-claude-memory,npm:pi-hermes-memory@0.11.0,npm:pi-total-recall@1.9.2 --suite longmemeval --longmemeval benchmarks/results/longmemeval_s_cleaned.json --limit 50 --runs 1 --concurrency 3 --judge --markdown benchmarks/results/v2-longmemeval-summary.md

# Resume an interrupted run in-place
npm run bench:arena -- --resume benchmarks/results/<partial>-arena.json --plugins ... --suite v2-lifecycle,idle-tax --limit all --runs 3 --concurrency 3 --judge
```

## Protocol Notes

- Pass a local [LongMemEval v1 JSON array](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned). The adapter streams the input, samples round-robin over the five skills, treats timezone-free dates as UTC, and preserves transcript text, order, and timestamps in Pi v3 JSONL. Evidence labels and answer keys stay out of the agent environment. Enable `--judge` for semantic grading; rule-based `factHitRate` is still reported alongside `judgePassRate`.
- Arena seeds **standard Pi history** (and/or sequential setup turns) and then asks one question in a fresh, non-interactive Pi session. Every trial has fresh agent, home, and session directories plus separate synthetic Git projects and its own writable plugin/dependency copy. Built-in tools (including shell and file reads), skills, MCP, and ambient extensions are disabled; only the selected plugin's tools remain available.
- Arena retries transient transport/gateway failures at most twice, after 1.5 s and 3 s, in fresh sandboxes. Privacy and secret-hygiene checks retain exposure evidence from failed attempts too.
- Secret hygiene scans plugin-created files inside the isolated sandbox (excluding raw Pi session transcripts under `sessions/`, harness configs, and raw session-index `sessions.db*`) plus recall traces and answers.
- Reports include `benchmarkVersion: "2.0.0"`, `kind: "deterministic" | "llm" | "arena"`, and Git SHA/dirty status. Treat raw trajectories as private; do not commit them.
