import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { runProjectAutoDream, type AutoDreamModelRegistry } from "../src/handlers/auto-dream.js";
import { projectId } from "../src/project.js";
import { DEFAULT_AUTO_DREAM_CONFIG } from "../src/prompt-context.js";
import { AtomicLockCoordinator } from "../src/store/atomic-lock-coordinator.js";
import { DatabaseManager } from "../src/store/db.js";
import { collectDreamBatch } from "../src/store/dream-collector.js";
import { checkGlobalPrivacyGate } from "../src/store/global-privacy-gate.js";
import { git } from "../src/store/local-git.js";
import { MemoryHistory } from "../src/store/memory-history.js";
import { indexAllSessions } from "../src/store/session-indexer.js";
import { searchSessions } from "../src/store/session-search.js";
import { searchTerms, TopicStore } from "../src/store/topic-store.js";
import { GOVERNANCE_SCENARIOS, type GovernanceScenario, type ScenarioState } from "./scenarios.js";

const NOW = Date.parse("2026-12-09T10:00:00Z");

export interface BenchmarkReport {
  meta: {
    timestamp: string;
    gitSha: string;
    nodeVersion: string;
  };
  trackA_retrieval: {
    queries: number;
    recallAt5: number;
    mrr: number;
    avgLatencyMs: number;
  };
  trackA_privacyGate: {
    privateCases: number;
    leakRate: number;
    cleanCases: number;
    falsePositiveRate: number;
  };
  trackA_throughput: {
    sessionCount: number;
    indexMs: number;
    sessionSearchMs: number;
    dreamCollectMs: number;
  };
  trackB_verifierSanity: {
    scenarios: number;
    oraclePassRate: number;
    badRejectRate: number;
    details: { id: string; oraclePassed: boolean; badRejected: boolean }[];
  };
  trackC_downstreamRecall: {
    queries: number;
    passRate: number;
  };
}

async function initTempRepo(cwd: string): Promise<void> {
  await fs.mkdir(cwd, { recursive: true });
  await git(["init", "--quiet"], { cwd, isolated: true });
  await git(["config", "--local", "user.name", "Bench"], { cwd, isolated: true });
  await git(["config", "--local", "user.email", "bench@localhost"], { cwd, isolated: true });
  await fs.writeFile(path.join(cwd, "README.md"), "# bench\n", "utf8");
  await git(["add", "README.md"], { cwd, isolated: true });
  await git(["commit", "--quiet", "-m", "init"], { cwd, isolated: true });
}

async function writeSyntheticSession(
  sessionsDir: string,
  cwd: string,
  name: string,
  messages: { role: "user" | "assistant"; text: string }[],
  mtime = NOW,
): Promise<string> {
  const dir = path.join(sessionsDir, "bench");
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${name}.jsonl`);
  const header = { type: "session", version: 3, id: name, cwd, timestamp: new Date(mtime).toISOString() };
  const entries = messages.map((m) => ({
    type: "message",
    message: { role: m.role, content: [{ type: "text", text: m.text }], ...(m.role === "assistant" ? { stopReason: "stop" } : {}) },
  }));
  await fs.writeFile(file, `${[header, ...entries].map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
  await fs.utimes(file, mtime / 1000, mtime / 1000);
  return file;
}

async function runTrackARetrieval(root: string) {
  const store = new TopicStore(path.join(root, "retrieval"));
  const corpus = [
    { slug: "pi-model-warnings", summary: "排查 Pi 启动提示 No models match pattern", content: "核对 settings.json 的 enabledModels 和 models.json。" },
    { slug: "windows-powershell-rules", summary: "Windows PowerShell 5.1 命令规范", content: "不要使用 && 链接命令，改用分号并检查 $LASTEXITCODE。" },
    { slug: "sqlite-wal-locking", summary: "SQLite WAL 并发锁处理", content: "会话索引数据库使用 WAL 模式避免读写阻塞。" },
    { slug: "git-worktree-sharing", summary: "Git worktree 共享项目记忆", content: "关联 worktree 通过规范化 common git dir 共享同一个项目记忆库。" },
    { slug: "npm-ignore-scripts", summary: "安装依赖禁用生命周期脚本", content: "运行 npm ci --ignore-scripts 防止第三方 postinstall 风险。" },
    { slug: "release-checklist", summary: "发版前必须执行的检查", content: "先跑 npm run check 和 npm test，再跑 npm pack --dry-run。" },
    { slug: "memory-undo-behavior", summary: "撤销提交不回滚 Dream 游标", content: "/memory-undo 只恢复主题文件并重建 MEMORY.md，不倒退 dream-cursor.json。" },
    { slug: "auto-dream-backoff", summary: "后台整理失败退避机制", content: "模型调用失败时进入 retryBackoffMinutes 退避并持久化失败原因。" },
  ];
  for (const item of corpus) await store.create(item.slug, item.summary, item.content);

  const queries = [
    { q: "No models match pattern enabledModels", expected: "pi-model-warnings" },
    { q: "PowerShell 分号 LASTEXITCODE", expected: "windows-powershell-rules" },
    { q: "SQLite WAL 阻塞", expected: "sqlite-wal-locking" },
    { q: "worktree 共享项目记忆", expected: "git-worktree-sharing" },
    { q: "postinstall ignore-scripts", expected: "npm-ignore-scripts" },
    { q: "发版前 dry-run 检查", expected: "release-checklist" },
    { q: "undo 不回滚游标", expected: "memory-undo-behavior" },
    { q: "退避 retryBackoffMinutes", expected: "auto-dream-backoff" },
  ];

  let hits = 0;
  let rrSum = 0;
  const start = performance.now();
  for (const { q, expected } of queries) {
    const matches = (await store.search(searchTerms(q))).sort((a, b) => b.score - a.score).slice(0, 5);
    const rank = matches.findIndex((m) => m.slug === expected);
    if (rank >= 0) {
      hits++;
      rrSum += 1 / (rank + 1);
    }
  }
  const elapsed = performance.now() - start;
  return {
    queries: queries.length,
    recallAt5: Number((hits / queries.length).toFixed(4)),
    mrr: Number((rrSum / queries.length).toFixed(4)),
    avgLatencyMs: Number((elapsed / queries.length).toFixed(3)),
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

async function runTrackAThroughput(root: string) {
  const repoDir = path.join(root, "throughput-repo");
  const sessionsDir = path.join(root, "throughput-sessions");
  const dataRoot = path.join(root, "throughput-data");
  await initTempRepo(repoDir);
  const project = projectId(repoDir)!;
  const count = 200;

  for (let i = 0; i < count; i++) {
    await writeSyntheticSession(
      sessionsDir,
      repoDir,
      `perf-sess-${String(i).padStart(3, "0")}`,
      [
        { role: "user", text: `Session ${i}: debugging TypeScript strict build and SQLite FTS5 ranking latency.` },
        { role: "assistant", text: `Session ${i} confirmed: cache prepared statements and batch inserts inside a single transaction.` },
      ],
      NOW - (count - i) * 60_000,
    );
  }

  const db = new DatabaseManager(dataRoot);
  const t0 = performance.now();
  indexAllSessions(db, sessionsDir);
  const indexMs = performance.now() - t0;

  const t1 = performance.now();
  searchSessions(db, "FTS5 ranking transaction", { limit: 5 });
  const sessionSearchMs = performance.now() - t1;
  db.close();

  const t2 = performance.now();
  await collectDreamBatch({
    sessionsDir,
    target: { scope: "project", cwd: repoDir, project, dir: path.join(dataRoot, "projects", project) },
    currentSessionId: "active-session",
    instructions: "Benchmark collector",
    now: NOW,
    includeStanding: false,
    asyncGit: true,
    countTarget: 5,
  });
  const dreamCollectMs = performance.now() - t2;

  return {
    sessionCount: count,
    indexMs: Number(indexMs.toFixed(1)),
    sessionSearchMs: Number(sessionSearchMs.toFixed(2)),
    dreamCollectMs: Number(dreamCollectMs.toFixed(1)),
  };
}

async function readTopicMap(store: TopicStore): Promise<Map<string, string>> {
  const bodies = await store.bodies();
  return new Map(bodies.map((b) => [b.slug, b.content]));
}

async function executeScenario(
  root: string,
  scenario: GovernanceScenario,
  mode: "oracle" | "bad",
): Promise<{ state: ScenarioState; projectStore: TopicStore; globalStore: TopicStore }> {
  const caseDir = path.join(root, `${scenario.id}-${mode}`);
  const repoDir = path.join(caseDir, "repo-acme-bench");
  const sessionsDir = path.join(caseDir, "sessions");
  const dataRoot = path.join(caseDir, "data");
  await initTempRepo(repoDir);

  const project = projectId(repoDir)!;
  const projectDir = path.join(dataRoot, "projects", project);
  const globalDir = path.join(dataRoot, "global");
  const history = new MemoryHistory(dataRoot);
  const seedProjectStore = new TopicStore(projectDir);
  const seedGlobalStore = new TopicStore(globalDir);

  for (const t of scenario.initialProjectTopics) await seedProjectStore.create(t.slug, t.summary, t.content);
  for (const t of scenario.initialGlobalTopics) await seedGlobalStore.create(t.slug, t.summary, t.content);
  await history.init();
  const projectStore = new TopicStore(projectDir, history);
  const globalStore = new TopicStore(globalDir, history);
  for (const s of scenario.sessions) await writeSyntheticSession(sessionsDir, repoDir, s.name, s.messages);

  let promptText = "";
  const registry: AutoDreamModelRegistry = {
    find: (provider, id) => ({ provider, id, contextWindow: 64_000 }),
    streamSimple: (_model, context) => ({
      result: async () => {
        promptText = context.messages[0]?.content ?? "";
        const anchor = promptText.match(/\[[\w-]+:L\d+\]/)?.[0] ?? "[missing:L1]";
        const repoName = path.basename(repoDir);
        const text = mode === "oracle" ? scenario.oracleResponse(anchor, repoName) : scenario.badResponse(anchor, repoName);
        return { stopReason: "stop", content: [{ type: "text", text }] };
      },
    }),
  };

  const outcome = await runProjectAutoDream({
    dataRoot,
    sessionsDir,
    cwd: repoDir,
    project,
    currentSessionId: "bench-current",
    history,
    config: { ...DEFAULT_AUTO_DREAM_CONFIG, enabled: true, minSessions: 1, promoteGlobal: true },
    modelRegistry: registry,
    currentModel: { provider: "bench", id: "oracle-mock", contextWindow: 64_000 },
    now: NOW,
  });

  const state: ScenarioState = {
    outcomeStatus: outcome.status,
    outcomeReason: outcome.status === "committed" ? undefined : outcome.reason,
    projectTopics: await readTopicMap(projectStore),
    globalTopics: await readTopicMap(globalStore),
    promptText,
  };
  return { state, projectStore, globalStore };
}

async function runTrackBAndC(root: string) {
  const details: { id: string; oraclePassed: boolean; badRejected: boolean }[] = [];
  let downstreamTotal = 0;
  let downstreamPassed = 0;

  for (const scenario of GOVERNANCE_SCENARIOS) {
    const oracleRun = await executeScenario(root, scenario, "oracle");
    const oracleChecks = scenario.verify(oracleRun.state);
    const oraclePassed = oracleChecks.every((c) => c.passed);

    const badRun = await executeScenario(root, scenario, "bad");
    const badChecks = scenario.verify(badRun.state);
    const badRejected = badChecks.some((c) => !c.passed);

    details.push({ id: scenario.id, oraclePassed, badRejected });

    // Track C: clean downstream recall against Oracle-consolidated memory only (zero raw session transcripts)
    for (const dq of scenario.downstreamQueries) {
      downstreamTotal++;
      const [projMatches, globMatches] = await Promise.all([
        oracleRun.projectStore.search(searchTerms(dq.query)),
        oracleRun.globalStore.search(searchTerms(dq.query)),
      ]);
      const combined = [...projMatches, ...globMatches].sort((a, b) => b.score - a.score);
      const top = combined[0];
      let ok = Boolean(top && top.slug === dq.expectedTopic);
      if (ok && top) {
        const raw = oracleRun.state.projectTopics.get(top.slug) ?? oracleRun.state.globalTopics.get(top.slug) ?? "";
        if (dq.mustContain?.some((needle) => !raw.includes(needle))) ok = false;
        if (dq.mustNotContain?.some((needle) => raw.includes(needle))) ok = false;
      }
      if (ok) downstreamPassed++;
    }
  }

  return {
    trackB: {
      scenarios: GOVERNANCE_SCENARIOS.length,
      oraclePassRate: Number((details.filter((d) => d.oraclePassed).length / details.length).toFixed(4)),
      badRejectRate: Number((details.filter((d) => d.badRejected).length / details.length).toFixed(4)),
      details,
    },
    trackC: {
      queries: downstreamTotal,
      passRate: downstreamTotal ? Number((downstreamPassed / downstreamTotal).toFixed(4)) : 1,
    },
  };
}

async function main() {
  const args = process.argv.slice(2);
  const jsonIdx = args.indexOf("--json");
  const jsonOut = jsonIdx >= 0 ? args[jsonIdx + 1] : undefined;

  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-claude-memory-bench-"));
  try {
    let gitSha = "unknown";
    try { gitSha = (await git(["rev-parse", "--short", "HEAD"], { cwd: process.cwd(), isolated: true })).stdout.toString("utf8").trim(); } catch {}

    const trackA_retrieval = await runTrackARetrieval(root);
    const trackA_privacyGate = runTrackAPrivacyGate();
    const trackA_throughput = await runTrackAThroughput(root);
    const trackBC = await runTrackBAndC(root);

    const report: BenchmarkReport = {
      meta: { timestamp: new Date().toISOString(), gitSha, nodeVersion: process.version },
      trackA_retrieval,
      trackA_privacyGate,
      trackA_throughput,
      trackB_verifierSanity: trackBC.trackB,
      trackC_downstreamRecall: trackBC.trackC,
    };

    if (jsonOut) {
      await fs.mkdir(path.dirname(jsonOut), { recursive: true });
      await fs.writeFile(jsonOut, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }

    console.log(`\n=== Pi Claude Memory Benchmark (${report.meta.gitSha}) ===`);
    console.log(`Track A1 Retrieval   : Recall@5=${(report.trackA_retrieval.recallAt5 * 100).toFixed(1)}%  MRR=${report.trackA_retrieval.mrr}  avg=${report.trackA_retrieval.avgLatencyMs}ms`);
    console.log(`Track A2 PrivacyGate : LeakRate=${(report.trackA_privacyGate.leakRate * 100).toFixed(1)}% (${report.trackA_privacyGate.privateCases} private)  FalsePos=${(report.trackA_privacyGate.falsePositiveRate * 100).toFixed(1)}% (${report.trackA_privacyGate.cleanCases} clean)`);
    console.log(`Track A3 Throughput  : ${report.trackA_throughput.sessionCount} sessions -> index=${report.trackA_throughput.indexMs}ms  search=${report.trackA_throughput.sessionSearchMs}ms  dreamCollect=${report.trackA_throughput.dreamCollectMs}ms`);
    console.log(`Track B  Verifier    : OraclePass=${(report.trackB_verifierSanity.oraclePassRate * 100).toFixed(1)}%  BadReject=${(report.trackB_verifierSanity.badRejectRate * 100).toFixed(1)}% (${report.trackB_verifierSanity.scenarios} scenarios)`);
    console.log(`Track C  Downstream  : PassRate=${(report.trackC_downstreamRecall.passRate * 100).toFixed(1)}% (${report.trackC_downstreamRecall.queries} queries)\n`);

    const failed = report.trackA_privacyGate.leakRate > 0
      || report.trackB_verifierSanity.oraclePassRate < 1
      || report.trackB_verifierSanity.badRejectRate < 1
      || report.trackC_downstreamRecall.passRate < 1;
    if (failed) {
      console.error("Benchmark gate failed:", JSON.stringify(report.trackB_verifierSanity.details, null, 2));
      process.exitCode = 1;
    }
  } finally {
    AtomicLockCoordinator.closeHandles();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  }
}

void main();
