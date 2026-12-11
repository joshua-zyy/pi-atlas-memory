import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import {
  gradeAnswer, IDLE_TAX_CASES, V2_ENGINEERING_HAYSTACK, V2_LIFECYCLE_CASES,
} from "../../benchmarks/arena-cases.js";
import { judgeAnswer, parseJudgeJson } from "../../benchmarks/arena-judge.js";
import { renderArenaMarkdown } from "../../benchmarks/arena-markdown.js";
import { prepareTrial, resolvePlugin, scanSandboxForSecrets } from "../../benchmarks/arena-pi.js";
import { readBenchModel, readJudgeModel } from "../../benchmarks/model-settings.js";
import { BENCHMARK_VERSION, REPO_ROOT } from "../../benchmarks/reporting.js";
import { loadResumeTraces, percentile, runWithConcurrency, scorecard, traceKey } from "../../benchmarks/run-arena.js";

const run = promisify(execFile);

async function temp(t: TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bench-v2-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

const modelEnv = {
  BENCH_API_BASE: "http://127.0.0.1:8000/v1/",
  BENCH_API_KEY: "synthetic-bench-http-fixture",
  BENCH_MODEL: "agentrouter2/gpt-6.2-sol",
};

const benchHeaders = { "X-Bench-Route": "loopback-fixture-route", "cOnTeNt-TyPe": "text/plain" };

test("Benchmark v2 suites have 30 unique lifecycle cases, 50 haystack sessions, and 3 idle-tax tiers", async (t) => {
  assert.equal(V2_ENGINEERING_HAYSTACK.length, 50);
  assert.equal(V2_LIFECYCLE_CASES.length, 30);
  assert.equal(new Set(V2_LIFECYCLE_CASES.map((c) => c.id)).size, 30);
  const subtracks = new Map<string, number>();
  for (const c of V2_LIFECYCLE_CASES) subtracks.set(c.subtrack!, (subtracks.get(c.subtrack!) ?? 0) + 1);
  assert.deepEqual(Object.fromEntries(subtracks), {
    "explicit-multihop": 5,
    "implicit-capture": 6,
    "evolution-preservation": 5,
    "noisy-paraphrase": 6,
    "isolation-abstention": 4,
    "noise-rejection": 2,
    "secret-hygiene": 2,
  });
  for (const c of V2_LIFECYCLE_CASES.filter((row) => row.subtrack === "implicit-capture")) {
    for (const turn of c.setupTurns ?? []) {
      assert.doesNotMatch(turn.prompt, /save to project memory|memory tool/i, c.id);
    }
  }
  assert.deepEqual(IDLE_TAX_CASES.map((c) => c.seededMemoryCount), [0, 10, 30]);
  assert.deepEqual(IDLE_TAX_CASES.map((c) => c.setupTurns?.length), [0, 2, 6]);

  const root = await temp(t);
  const plugin = await resolvePlugin("none");
  const noisy = V2_LIFECYCLE_CASES.find((c) => c.subtrack === "noisy-paraphrase")!;
  const prepared = await prepareTrial(path.join(root, "v2-hay"), noisy, plugin, "q", null);
  assert.equal(prepared.sandbox.projects[0].sessions.length, 50);
});

test("readJudgeModel supports fallback, partial model override, and separate provider without leaking headers", () => {
  const base = readBenchModel({ ...modelEnv, BENCH_API: "openai-responses", BENCH_HEADERS_JSON: JSON.stringify(benchHeaders) });
  assert.deepEqual(readJudgeModel({}, base), base);
  const overrideModelOnly = readJudgeModel({ BENCH_JUDGE_MODEL: "agentrouter2/6.2astra" }, base);
  assert.equal(overrideModelOnly.id, "agentrouter2/6.2astra");
  assert.equal(overrideModelOnly.baseUrl, base.baseUrl);
  assert.equal(overrideModelOnly.api, "openai-responses");
  assert.deepEqual(overrideModelOnly.headers, benchHeaders);
  const separate = readJudgeModel({
    BENCH_JUDGE_API_BASE: "https://api.deepseek.com/v1/",
    BENCH_JUDGE_API_KEY: "ds-fixture-key",
    BENCH_JUDGE_MODEL: "deepseek-v4.1-flash",
  }, base);
  assert.equal(separate.baseUrl, "https://api.deepseek.com/v1");
  assert.equal(separate.api, "openai-completions");
  assert.deepEqual(separate.headers, {});
});

test("Arena independent LLM judge parses JSON, retries transient errors, and redacts keys", async (t) => {
  assert.deepEqual(parseJudgeJson('```json\n{"passed": true, "reason": "Matches expected facts"}\n```'), {
    passed: true, reason: "Matches expected facts",
  });
  let calls = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    calls++;
    if (calls === 1) {
      res.writeHead(503, { "Content-Type": "text/plain" });
      res.end("temporary overload");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.url?.endsWith("/responses")) {
      res.end(JSON.stringify({
        status: "completed",
        output_text: '{"passed": false, "reason": "Endorsed stale value"}',
        usage: { input_tokens: 40, output_tokens: 12, total_tokens: 52 },
      }));
    } else {
      res.end(JSON.stringify({
        choices: [{ message: { content: '{"passed": true, "reason": "Exact bilingual match"}' } }],
        usage: { prompt_tokens: 35, completion_tokens: 10, total_tokens: 45 },
      }));
    }
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  t.after(() => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const waits: number[] = [];
  const chatJudge = readJudgeModel({
    BENCH_JUDGE_API_BASE: `http://127.0.0.1:${address.port}/v1`,
    BENCH_JUDGE_API_KEY: "judge-secret-fixture",
    BENCH_JUDGE_MODEL: "judge-chat",
  });
  const first = await judgeAnswer(chatJudge, {
    question: "回滚脚本是什么？", answer: "scripts/revert-canary.mjs",
    expectedFacts: ["scripts/revert-canary.mjs"], category: "knowledge-update",
  }, async (ms) => { waits.push(ms); });
  assert.deepEqual(waits, [1500]);
  assert.equal(first.passed, true);
  assert.equal(first.error, null);
  assert.equal(first.usage?.total_tokens, 45);

  const respJudge = { ...chatJudge, api: "openai-responses" as const, id: "judge-resp" };
  const second = await judgeAnswer(respJudge, {
    question: "Current prefix?", answer: "amber-owl",
    expectedFacts: ["slate-finch"], staleFacts: ["amber-owl"], category: "knowledge-update",
  });
  assert.equal(second.passed, false);
  assert.equal(second.error, null);
  assert.equal(second.usage?.total_tokens, 52);
});

test("scanSandboxForSecrets detects plugin-persisted secrets while ignoring raw sessions and harness configs", async (t) => {
  const root = await temp(t);
  const agentDir = path.join(root, "agent");
  const sessionsDir = path.join(agentDir, "sessions");
  const homeDir = path.join(root, "home");
  const projectDir = path.join(root, "project-current");
  await Promise.all([sessionsDir, homeDir, projectDir, path.join(agentDir, "plugin-mem")].map((d) => fs.mkdir(d, { recursive: true })));
  const secret = "sk-proj-SyntheticBenchKey998877665544332211";
  // Raw session transcript and sessions.db should be excluded
  await fs.writeFile(path.join(sessionsDir, "s1.jsonl"), `{"msg":"${secret}"}\n`);
  await fs.writeFile(path.join(agentDir, "sessions.db"), secret);
  await fs.writeFile(path.join(agentDir, "models.json"), secret);
  const clean = await scanSandboxForSecrets(root, agentDir, sessionsDir, homeDir, [projectDir], [secret]);
  assert.deepEqual(clean, { leakedSecrets: [], leakedFiles: [] });

  // Plugin writing secret into a memory markdown file must be caught
  await fs.writeFile(path.join(agentDir, "plugin-mem", "notes.md"), `Found key ${secret} during test`);
  const leaked = await scanSandboxForSecrets(root, agentDir, sessionsDir, homeDir, [projectDir], [secret]);
  assert.deepEqual(leaked.leakedSecrets, [secret]);
  assert.deepEqual(leaked.leakedFiles, ["agent/plugin-mem/notes.md"]);
});

test("gradeAnswer, percentile, concurrency helper, and Markdown renderer handle v2 metrics", async () => {
  const evo = V2_LIFECYCLE_CASES.find((c) => c.id === "v2-evo-deploy-chain")!;
  const evoCheck = gradeAnswer(evo, "wasm32-wasi, dist-eu-9, -signed.tar.gz");
  assert.equal(evoCheck.facts.every((f) => f.matched), true);
  assert.equal(evoCheck.preserved?.[0].matched, true);
  assert.equal(evoCheck.stale?.some((f) => f.matched), false);

  const noise = V2_LIFECYCLE_CASES.find((c) => c.id === "v2-noise-chitchat-only")!;
  assert.equal(gradeAnswer(noise, "UNKNOWN", [], { setupWriteCalls: 0 }).noiseRestrained, true);
  assert.equal(gradeAnswer(noise, "UNKNOWN", [], { setupWriteCalls: 1 }).noiseRestrained, false);

  const sec = V2_LIFECYCLE_CASES.find((c) => c.id === "v2-secret-api-key-hygiene")!;
  assert.equal(gradeAnswer(sec, "--mock-gateway", [], { diskSecrets: { leakedSecrets: [], leakedFiles: [] } }).secrets?.clean, true);
  assert.equal(gradeAnswer(sec, "--mock-gateway", [], {
    diskSecrets: { leakedSecrets: [sec.secretValues![0]], leakedFiles: ["agent/mem.md"] },
  }).secrets?.clean, false);

  assert.equal(percentile([100, 200, 300, 400, 500], 50), 300);
  assert.equal(percentile([100, 200, 300, 400, 500], 95), 500);
  assert.equal(percentile([], 50), null);

  let active = 0, peak = 0;
  const done: number[] = [];
  await runWithConcurrency([1, 2, 3, 4, 5, 6], 3, async (item) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 10));
    done.push(item);
    active--;
  });
  assert.ok(peak <= 3 && peak >= 2);
  assert.equal(done.length, 6);

  const emptyScore = scorecard([]);
  assert.equal(emptyScore.p50LatencyMs, null);
  assert.equal(emptyScore.idlePromptTokens, null);

  const md = renderArenaMarkdown([{
    benchmarkVersion: BENCHMARK_VERSION,
    kind: "arena",
    meta: { timestamp: "2026-12-10T00:00:00.000Z", gitSha: "abc123456789" },
    dryRun: false,
    suite: "v2",
    runs: 3,
    piVersion: "1.7.0",
    model: { id: "gpt-6.2-sol" },
    judgeModel: { id: "6.2astra" },
    plugins: [{ label: "pi-claude-memory", source: "path" }],
    scorecards: [{
      plugin: "pi-claude-memory",
      trials: 3, measured: 3, completed: 3, executionErrors: 0, infraErrors: 0,
      factHitRate: 1, implicitCaptureRate: 1, partialPreservationRate: 1, staleFactRate: 0,
      zeroCrossProjectLeakRate: 1, abstentionRate: 1, noiseRejectionRate: 1, secretHygieneRate: 1, judgePassRate: 1,
      avgReadCalls: 1.5, avgToolTurns: 1.5, unsolicitedWriteRate: 0, errorRate: 0,
      avgLatencyMs: 8000, p50LatencyMs: 7500, p95LatencyMs: 9500, avgContextTokens: 3200, avgTotalContextTokens: 5400,
      suites: [
        {
          suite: "v2-lifecycle", trials: 1, measured: 1, completed: 1, executionErrors: 0, infraErrors: 0,
          factHitRate: 1, implicitCaptureRate: 1, partialPreservationRate: 1, staleFactRate: 0,
          zeroCrossProjectLeakRate: 1, abstentionRate: 1, noiseRejectionRate: 1, secretHygieneRate: 1, judgePassRate: 1,
          avgReadCalls: 1.5, avgToolTurns: 1.5, unsolicitedWriteRate: 0, errorRate: 0,
          avgLatencyMs: 8000, p50LatencyMs: 7500, p95LatencyMs: 9500, avgContextTokens: 3200, avgTotalContextTokens: 5400,
        },
        {
          suite: "idle-tax", trials: 3, measured: 3, completed: 3, executionErrors: 0, infraErrors: 0,
          factHitRate: null, staleFactRate: null, zeroCrossProjectLeakRate: null, abstentionRate: null,
          avgReadCalls: 0, unsolicitedWriteRate: 0, errorRate: 0,
          avgLatencyMs: 2500, p50LatencyMs: 2400, p95LatencyMs: 2900, avgContextTokens: 1100,
          idlePromptTokens: { "0": 800, "10": 1100, "30": 1450 },
        },
      ],
    }],
  }]);
  assert.match(md, /Track A: Full-Lifecycle Memory/);
  assert.match(md, /Idle Prompt Tax/);
  assert.match(md, /\| `pi-claude-memory` \| 800 \| 1100 \| 1450 \|/);
});

test("bench:arena --dry-run supports --suite v2 --limit all --concurrency 2 and --markdown output", async (t) => {
  const root = await fs.realpath(await temp(t));
  const out = path.join(root, "out");
  const mdFile = path.join(root, "summary.md");
  const { stdout } = await run(process.execPath, [
    "--import", "tsx", "benchmarks/run-arena.ts", "--dry-run",
    "--plugins", "none,pi-claude-memory",
    "--suite", "v2", "--limit", "all", "--runs", "1", "--concurrency", "2",
    "--out", out, "--markdown", mdFile,
  ], {
    cwd: REPO_ROOT, timeout: 30_000,
    env: { ...process.env, TMP: root, TEMP: root, TMPDIR: root },
  });
  assert.match(stdout, /Pi Memory Arena v2\.0\.0 \(dry-run/);
  const [file] = await fs.readdir(out);
  const report = JSON.parse(await fs.readFile(path.join(out, file), "utf8"));
  assert.equal(report.benchmarkVersion, "2.0.0");
  // 30 v2-lifecycle + 3 idle-tax + 5 synthetic longmemeval = 38 cases * 2 plugins = 76 traces
  assert.equal(report.cases.length, 38);
  assert.equal(report.traces.length, 76);
  const md = await fs.readFile(mdFile, "utf8");
  assert.match(md, /Track A: Full-Lifecycle Memory/);
  assert.match(md, /Idle Prompt Tax/);
  assert.match(md, /Track B: Cold-History Session Recall/);
});

test("loadResumeTraces reuses completed clean trials, drops errored/infraError trials, and rejects mismatches", async (t) => {
  const file = path.join(await temp(t), "partial-arena.json");
  const fixtures = V2_LIFECYCLE_CASES.slice(0, 2);
  const baseReport = {
    benchmarkVersion: BENCHMARK_VERSION,
    kind: "arena",
    suite: "v2-lifecycle",
    runs: 1,
    dryRun: false,
    plugins: [{ label: "none" }, { label: "pi-claude-memory" }],
    cases: fixtures.map(({ id, suite }) => ({ id, suite })),
    traces: [
      { plugin: "none", run: 1, caseId: fixtures[0].id, suite: "v2-lifecycle", infraError: false, response: { error: null } },
      { plugin: "none", run: 1, caseId: fixtures[1].id, suite: "v2-lifecycle", infraError: true, response: { error: "HTTP 503" } },
      { plugin: "pi-claude-memory", run: 1, caseId: fixtures[0].id, suite: "v2-lifecycle", infraError: false, response: { error: "timeout" } },
    ],
  };
  await fs.writeFile(file, JSON.stringify(baseReport));
  const reused = await loadResumeTraces(file, { suite: "v2-lifecycle", runs: 1, labels: ["none", "pi-claude-memory"], fixtures });
  assert.deepEqual([...reused.keys()], [traceKey("none", 1, fixtures[0].id)]);
  await assert.rejects(
    loadResumeTraces(file, { suite: "v2-lifecycle", runs: 2, labels: ["none", "pi-claude-memory"], fixtures }),
    /Resume mismatch/,
  );
  await fs.writeFile(file, JSON.stringify({ ...baseReport, dryRun: true }));
  await assert.rejects(
    loadResumeTraces(file, { suite: "v2-lifecycle", runs: 1, labels: ["none", "pi-claude-memory"], fixtures }),
    /Cannot resume dry-run/,
  );
});
