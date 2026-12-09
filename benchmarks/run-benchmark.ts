import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { AutoDreamModelRegistry } from "../src/handlers/auto-dream.js";
import { AtomicLockCoordinator } from "../src/store/atomic-lock-coordinator.js";
import { checkGlobalPrivacyGate } from "../src/store/global-privacy-gate.js";
import { searchTerms, TopicStore } from "../src/store/topic-store.js";
import { runGovernanceCase } from "./governance-run.js";
import { reportHeader, writeJson } from "./reporting.js";
import { RETRIEVAL_CORPUS, RETRIEVAL_QUERIES } from "./retrieval-fixtures.js";
import { GOVERNANCE_SCENARIOS } from "./scenarios.js";
import { runTrackAThroughput } from "./throughput-benchmark.js";

async function scoreRetrieval(store: TopicStore, queries: { q: string; expected: string }[]) {
  const start = performance.now();
  const details = [];
  for (const { q, expected } of queries) {
    // TopicStore enumerates slugs in sorted order; the stable sort breaks ties by slug.
    const matches = (await store.search(searchTerms(q))).sort((a, b) => b.score - a.score);
    const rank = matches.findIndex((m) => m.slug === expected) + 1;
    details.push({ query: q, expected, rank: rank || null, top5: matches.slice(0, 5).map((m) => m.slug) });
  }
  return {
    queries: queries.length,
    recallAt1: details.filter((d) => d.rank === 1).length / queries.length,
    recallAt5: details.filter((d) => d.rank !== null && d.rank <= 5).length / queries.length,
    mrr: details.reduce((sum, d) => sum + (d.rank ? 1 / d.rank : 0), 0) / queries.length,
    avgLatencyMs: (performance.now() - start) / queries.length,
    details,
  };
}

async function runTrackARetrieval(root: string) {
  const store = new TopicStore(path.join(root, "retrieval"));
  for (const item of RETRIEVAL_CORPUS) await store.create(item.slug, item.summary, item.content);
  return {
    corpusTopics: RETRIEVAL_CORPUS.length,
    exact: await scoreRetrieval(store, RETRIEVAL_QUERIES.exact),
    paraphrase: await scoreRetrieval(store, RETRIEVAL_QUERIES.paraphrase),
    distractor: await scoreRetrieval(store, RETRIEVAL_QUERIES.distractor),
  };
}

function runTrackAPrivacyGate() {
  const ctx = { cwd: "D:/work/secret-fintech-api", repoRoot: "D:/work/secret-fintech-api", project: "secret-fintech-api-99aa88bb" };
  const privateSamples = [
    { topic: "t1", summary: "Note", content: "Check C:\\Users\\dev\\secret-fintech-api\\env.txt" },
    { topic: "t2", summary: "Note", content: "Logs are at /Users/dev/logs/app.log" },
    { topic: "t3", summary: "Note", content: "Mounted from \\\\corp-nas\\shared\\certs" },
    { topic: "t4", summary: "Note", content: "In secret-fintech-api run migrate first." },
    { topic: "t5", summary: "Note", content: "Project secret-fintech-api-99aa88bb uses strict CSP." },
    { topic: "t6", summary: "Note", content: "Modify src/payments/ledger.ts carefully." },
    { topic: "t7", summary: "Note", content: "Run ./scripts/internal-release.sh before deploy." },
    { topic: "t8", summary: "Note", content: "Evidence from [a1b2c3d4:L88]." },
    { topic: "t9", summary: "Note", content: "Fixed in commit 8f3e2a19c04b." },
    { topic: "t10", summary: "Note", content: "Redis sits at 10.24.18.5:6379." },
    { topic: "t11", summary: "Note", content: "Clone git@github.com:acme-private/core.git." },
    { topic: "t12", summary: "Note", content: "Use sk-ant-api03-secretkey1234567890." },
  ];
  const cleanSamples = [
    { topic: "node-test-timeout", summary: "Set test timeout", content: "Pass `--test-timeout=30000` to `node --test` to fail fast on hung handles." },
    { topic: "npm-ignore-scripts", summary: "Disable lifecycle scripts", content: "Use `npm ci --ignore-scripts` when installing untrusted packages." },
    { topic: "git-worktree-tip", summary: "Use git worktree for isolated checks", content: "Use `git worktree add` to run benchmarks on an older tag without disturbing the active checkout." },
    { topic: "ts-strict-null", summary: "Narrow union types before file writes", content: "Distinguish `string | null` delete markers from non-null file writes in TypeScript." },
    { topic: "sqlite-wal", summary: "Use WAL mode for concurrent reads", content: "Enable SQLite WAL journal mode so readers do not block writers." },
    { topic: "pwsh-exit-code", summary: "Check $LASTEXITCODE in PowerShell 5.1", content: "In Windows PowerShell 5.1, chain commands with `;` and check `$LASTEXITCODE` instead of `&&`." },
  ];

  const leaked = privateSamples.filter((s) => checkGlobalPrivacyGate(s, ctx).allowed).length;
  const falsePositives = cleanSamples.filter((s) => !checkGlobalPrivacyGate(s, ctx).allowed).length;
  return {
    privateCases: privateSamples.length,
    leakRate: Number((leaked / privateSamples.length).toFixed(4)),
    cleanCases: cleanSamples.length,
    falsePositiveRate: Number((falsePositives / cleanSamples.length).toFixed(4)),
  };
}

async function runTrackBAndC(root: string) {
  const details = [];
  const downstream = [];
  for (const scenario of GOVERNANCE_SCENARIOS) {
    const run = (mode: "oracle" | "bad") => {
      const registry: AutoDreamModelRegistry = {
        find: () => undefined,
        streamSimple: (_ref, context) => ({
          result: async () => {
            const anchor = [...context.messages[0].content.matchAll(/^\[([\w-]+:L\d+)\] /gm)].at(-1)?.[0].trim();
            if (!anchor) throw new Error("Fixture did not provide a session evidence anchor.");
            const response = mode === "oracle" ? scenario.oracleResponse : scenario.badResponse;
            return { stopReason: "stop", content: [{ type: "text", text: response(anchor, "repo-acme-bench") }] };
          },
        }),
      };
      return runGovernanceCase(path.join(root, `${scenario.id}-${mode}`), scenario, registry,
        { provider: "bench", id: "oracle-mock", contextWindow: 64_000 });
    };
    const oracle = await run("oracle");
    const bad = await run("bad");
    details.push({
      id: scenario.id,
      oraclePassed: oracle.checks.every((c) => c.passed),
      badRejected: bad.state.promptText.length > 0 && bad.checks.some((c) => !c.passed),
      oracleChecks: oracle.checks,
      badChecks: bad.checks,
    });
    downstream.push(...oracle.downstream.map((row) => ({ scenario: scenario.id, ...row })));
  }
  return {
    trackB: {
      scenarios: details.length,
      oraclePassRate: details.filter((row) => row.oraclePassed).length / details.length,
      badRejectRate: details.filter((row) => row.badRejected).length / details.length,
      details,
    },
    trackC: { queries: downstream.length, passRate: downstream.filter((row) => row.passed).length / downstream.length, details: downstream },
  };
}

async function main() {
  const args = process.argv.slice(2);
  const jsonIdx = args.indexOf("--json");
  const jsonOut = jsonIdx >= 0 ? args[jsonIdx + 1] : undefined;
  if (jsonIdx >= 0 && (!jsonOut || jsonOut.startsWith("--"))) throw new Error("--json requires an output path.");
  const header = reportHeader("deterministic");

  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-claude-memory-bench-"));
  try {
    const trackA_retrieval = await runTrackARetrieval(root);
    const trackA_privacyGate = runTrackAPrivacyGate();
    const trackA_throughput = await runTrackAThroughput(root);
    const trackBC = await runTrackBAndC(root);

    const report = {
      ...header,
      trackA_retrieval,
      trackA_privacyGate,
      trackA_throughput,
      trackB_verifierSanity: trackBC.trackB,
      trackC_downstreamRecall: trackBC.trackC,
    };

    if (jsonOut) await writeJson(jsonOut, report);

    console.log(`\n=== Pi Claude Memory Benchmark (${report.meta.gitSha}) ===`);
    console.log(`Track A1 Retrieval   : ${trackA_retrieval.corpusTopics} topics`);
    for (const tier of ["exact", "paraphrase", "distractor"] as const) {
      const score = trackA_retrieval[tier];
      console.log(`  ${tier.padEnd(11)} (${score.queries}): Recall@1=${(score.recallAt1 * 100).toFixed(1)}%  Recall@5=${(score.recallAt5 * 100).toFixed(1)}%  MRR=${score.mrr.toFixed(4)}  avg=${score.avgLatencyMs.toFixed(3)}ms`);
    }
    console.log(`Track A2 PrivacyGate : LeakRate=${(report.trackA_privacyGate.leakRate * 100).toFixed(1)}% (${report.trackA_privacyGate.privateCases} private)  FalsePos=${(report.trackA_privacyGate.falsePositiveRate * 100).toFixed(1)}% (${report.trackA_privacyGate.cleanCases} clean)`);
    console.log(`Track A3 Throughput  : ${trackA_throughput.sessionCount} sessions / ${trackA_throughput.messageCount} messages indexed -> index=${report.trackA_throughput.indexMs}ms  search=${report.trackA_throughput.sessionSearchMs}ms  dreamCollect=${report.trackA_throughput.dreamCollectMs}ms`);
    console.log(`Track B  Verifier    : OraclePass=${(report.trackB_verifierSanity.oraclePassRate * 100).toFixed(1)}%  BadReject=${(report.trackB_verifierSanity.badRejectRate * 100).toFixed(1)}% (${report.trackB_verifierSanity.scenarios} scenarios)`);
    console.log(`Track C  Downstream  : PassRate=${(report.trackC_downstreamRecall.passRate * 100).toFixed(1)}% (${report.trackC_downstreamRecall.queries} queries)\n`);

    const failed = report.trackA_privacyGate.leakRate !== 0
      || report.trackB_verifierSanity.oraclePassRate !== 1
      || report.trackB_verifierSanity.badRejectRate !== 1
      || report.trackC_downstreamRecall.passRate !== 1;
    if (failed) {
      console.error("Benchmark gate failed:", JSON.stringify({
        leakRate: trackA_privacyGate.leakRate,
        verifier: trackBC.trackB.details.filter((row) => !row.oraclePassed || !row.badRejected),
        downstream: trackBC.trackC.details.filter((row) => !row.passed),
      }, null, 2));
      process.exitCode = 1;
    }
  } finally {
    AtomicLockCoordinator.closeHandles();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  }
}

void main();
