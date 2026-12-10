# Pi Memory Benchmarks v1

Run from the repo root after installing dev dependencies (Node ≥22.19, Git). The suite and `benchmarks/results/` are not shipped in the npm package.

| Command | What it measures |
| --- | --- |
| `npm run bench -- --json benchmarks/results/before.json` | Offline white-box checks: 30 retrieval topics, 10 governance scenarios (oracle and known-bad replies), and downstream topic recall. `--json` is optional. |
| `npm run bench:llm` | Runs the same governance cases against one OpenAI-compatible model. `BENCH_RUNS=3` repeats each scenario three times. |
| `npm run bench:arena -- --dry-run` | Offline rehearsal of the black-box comparison. Builds and removes isolated workspaces, writes the actual seed JSONL, and produces a scorecard with `null` measurements. Does not import extensions, install packages, or call a model. |
| `npm run bench:compare -- benchmarks/results/before.json benchmarks/results/after.json` | Markdown table for any of the three report kinds. Delta is **After − Before**; rates use percentage points. |

`bench` reports Recall@1, Recall@5, and MRR (mean of `1/rank`, zero for no match) separately for `exact`, `paraphrase`, and `distractor`. Retrieval is diagnostic, not a gate. Track A3 reports timings only after checking that SQLite contains both messages for each of the 200 sessions (400 messages total). The quality gates are `LeakRate = 0`, `OraclePass = 1`, `BadReject = 1`, and downstream pass rate `= 1`.

## Real model runs

Set `BENCH_API_BASE` to a base URL such as `http://localhost:8000/v1`, `BENCH_API_KEY` to the endpoint's key, and `BENCH_MODEL` to its model ID. Arena uses Pi's streaming transport; `bench:llm` sends non-streaming requests.

- `BENCH_API`: `openai-completions` (default, `/chat/completions`, temperature 0) or `openai-responses` (`/responses`, no temperature override).
- `BENCH_HEADERS_JSON`: optional extra headers, e.g. `'{"X-Router-Client":"benchmark"}'`. Use a JSON object with non-empty string values. `Authorization` is reserved for `BENCH_API_KEY` (case-insensitive). The header configuration is not included in reports.

```bash
npm run bench:arena -- --plugins none,pi-claude-memory --suite all --limit 5 --runs 3
npm run bench:arena -- --plugins none,pi-claude-memory,npm:pi-memory@0.4.2,npm:pi-hermes-memory@0.11.0 --suite lifecycle --limit 5 --runs 1
npm run bench:arena -- --suite longmemeval --longmemeval benchmarks/results/longmemeval_s_cleaned.json --limit 25 --out benchmarks/results/official-s
```

- `--suite all|coding|longmemeval|lifecycle|haystack` defaults to `all` (`coding` + `longmemeval`, or pass a comma-separated list like `coding,lifecycle,haystack`); `--limit` is a cap **per suite** (default 5), and `--runs` defaults to 1. `lifecycle` runs sequential multi-session write/update/isolation setup turns in the same sandbox before the recall session, so write-then-recall memory plugins (such as `pi-memory` and `@samfp/pi-memory`) compete on equal footing alongside session-search plugins. `haystack` adds 20 pre-seeded noisy engineering sessions with lexical distractors (lookalike ports, flags, namespaces, buckets, and codenames) before the multi-session write/update turns to stress-test retrieval signal-to-noise and distractor abstention.
- Arena also reports recall-turn **read calls / trial** (`avgReadCalls`) and **unsolicited write rate** (`unsolicitedWriteRate`, percentage of read-only recall turns where the plugin invoked a mutating tool; ideal is 0%).
- Pass a local [LongMemEval v1 JSON array](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned). The adapter streams the input, samples round-robin over the five skills, treats timezone-free dates as UTC, and preserves transcript text, order, and timestamps in Pi v3 JSONL. Evidence labels and answer keys stay out of the agent environment; non-abstention questions require nonblank answers, and labelled evidence IDs must exist when source session IDs are supplied. Reports record the input SHA-256 and sampled IDs. This is **not** a leaderboard score: for external data the rubric looks for the normalized reference answer as a phrase; it does not use LongMemEval's semantic LLM judge.
- Arena seeds **standard Pi history** and then asks one question in a fresh, non-interactive Pi session. Every trial has fresh agent, home, and session directories plus separate synthetic Git projects and its own writable plugin/dependency copy. A requested npm package is installed once into a template Pi never executes. Local paths in the caller's agent directory and package symlinks that escape their copy are refused. Dry-run reports the planned paths without copying or installing plugin code. Built-in tools (including shell and file reads), skills, MCP, and ambient extensions are disabled; the one selected plugin's tools remain available. The harness does not read or prefill private memory files. Plugins that require interactive warm-up or special settings are measured only as they behave with their defaults in this cold-history protocol; this is not a test of their interactive consolidation workflows.
- Arena retries transient transport/gateway failures at most twice, after 1.5 s and 3 s, in fresh sandboxes. Each trace records `attempts` (0 in dry runs) and `infraError` (true only if transient retries are exhausted). `infraErrors` is a subset of execution errors, not an extra denominator. The final attempt supplies the answer and timing; privacy checks include exposure from failed attempts too.
- Fact hit rate requires matching expected phrases and excludes obvious negations (not a semantic judge). Stale rate counts completed answers that mention a superseded fact, even to negate it. Cross-project leakage counts planted foreign facts in the final answer **or model-facing tool results and intermediate messages**. A failed trial can show leakage, but never proves a clean response. Execution errors also count as misses for fact and abstention rates. Abstention expects `UNKNOWN`. No eligible observations means `null`, not 0% or 100%. Latency is wall time for the Pi process including startup and tools, excluding fixture writes, package installs, and plugin copying. Context is summed Pi input/cache usage across model calls when available; estimated chars = tokens × 4.

### Compare `pi-hermes-memory` in the same run

```bash
# Validate selectors without downloading or running anything.
npm run bench:arena -- --dry-run --plugins none,pi-claude-memory,npm:pi-hermes-memory@0.12.0
# With the model environment set, install this explicitly selected npm package into the sandbox and compare.
npm run bench:arena -- --plugins none,pi-claude-memory,npm:pi-hermes-memory@0.12.0 --runs 3
```

Bare npm names, absolute/relative `.ts`/`.js` entry paths, and local Pi package directories also work. For a checked-out revision, clone [pi-hermes-memory](https://github.com/chandra447/pi-hermes-memory) under `benchmarks/results/`, check out the revision and install its dependencies there, then pass `--plugins none,pi-claude-memory,./benchmarks/results/pi-hermes-memory`. Each plugin gets its own Pi process; never load the competitors together. Pin their versions and keep the model, Pi version, dataset, cases and repeat count the same for repeat comparisons. Only run trusted extension code: isolation keeps real Pi data out of the benchmark, but is not an OS security sandbox.

## Reports and adding a case

- Reports include `benchmarkVersion: "1.2.0"`, `kind: "deterministic" | "llm" | "arena"`, and Git SHA/dirty status. LLM and Arena save `<timestamp>-<gitSha>-<kind>.json` in `benchmarks/results/` automatically; Arena can override the directory. LLM preserves model output, usage when provided, elapsed time, per-check results, and `format|anchor|privacy|assertion|model-error` attribution. Every LLM report string is scrubbed at serialization for the configured API key and recognized credential formats. Arena preserves seed manifests, Pi's JSON event stream and stderr, final answers, and per-probe checks. Treat raw trajectories as private; do not commit them.
- Version the benchmark contract independently of the npm package. Bump the version when fixtures, scoring, schema, or the run protocol would change a baseline. Comparator refuses different versions or kinds and refuses measured-vs-dry Arena comparisons; it warns on differing Arena protocol/cases/dataset/Pi, repeat/model settings, execution errors and changed denominators. It omits A3 deltas if reports do not verify the same indexed workload. Arena deltas match the same plugin selector and suite.
- To turn a real failure into a regression case, recreate the smallest necessary dialogue with synthetic names, values and paths. For retrieval add a query, tier, and known target in `retrieval-fixtures.ts`; keep deliberate lexical distractors. For governance add a fixture in `scenarios.ts` with a good reply, a plausible wrong reply and checks that distinguish them. For cross-plugin QA add an `arena-cases.ts` fixture with explicit reference facts, optional old/foreign facts, and a question that does not reveal the answer. Verify both success and failure before freezing the new baseline.
