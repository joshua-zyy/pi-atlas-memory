import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { readLongMemEval, sampleLongMemEval, SYNTHETIC_LONG_MEM_EVAL } from "./adapters/longmemeval.js";
import {
  arenaPrompt, CODING_CASES, gradeAnswer, HAYSTACK_CASES, IDLE_TAX_CASES, LIFECYCLE_CASES,
  longMemEvalCase, V2_LIFECYCLE_CASES, type ArenaCase, type ArenaSuite,
} from "./arena-cases.js";
import { judgeAnswer, type JudgeVerdict } from "./arena-judge.js";
import { renderArenaMarkdown } from "./arena-markdown.js";
import {
  DEFAULT_PI_TIMEOUT_MS, installPluginTemplate, piExecutable, prepareTrial, resolvePlugin, runPiTrial, type Plugin,
} from "./arena-pi.js";
import { describeBenchModel, readBenchModel, readJudgeModel, redactKeys, type BenchModel } from "./model-settings.js";
import { BENCHMARK_VERSION, positiveInteger, reportHeader, RESULTS_DIR, writeJson } from "./reporting.js";

const RETRY_BACKOFF_MS = [1500, 3000];
const VALID_SUITES = new Set<ArenaSuite>(["coding", "longmemeval", "lifecycle", "haystack", "v2-lifecycle", "idle-tax"]);
const DEFAULT_LONGMEMEVAL_ALL_LIMIT = 50;

export interface RunArenaTrialOptions {
  judgeModel?: BenchModel | null;
  timeoutMs?: number;
  wait?: (ms: number) => Promise<void>;
}

export async function runArenaTrial(
  trialDir: string,
  fixture: ArenaCase,
  plugin: Plugin,
  model: BenchModel | null,
  cli: string,
  waitOrOptions: ((ms: number) => Promise<void>) | RunArenaTrialOptions = delay,
) {
  const opts: RunArenaTrialOptions = typeof waitOrOptions === "function" ? { wait: waitOrOptions } : waitOrOptions;
  const wait = opts.wait ?? delay;
  const judgeModel = opts.judgeModel ?? null;
  const keys = [model?.apiKey ?? "", judgeModel?.apiKey ?? ""].filter(Boolean);
  const prompt = arenaPrompt(fixture);
  const exposedTexts = new Set<string>();
  const diskLeakedSecrets = new Set<string>();
  const diskLeakedFiles = new Set<string>();

  for (let attempts = 1; ; attempts++) {
    const attemptDir = await fs.mkdtemp(`${trialDir}-`);
    try {
      const prepared = await prepareTrial(attemptDir, fixture, plugin, prompt, model);
      const measured = model
        ? await runPiTrial(cli, prepared, keys, { timeoutMs: opts.timeoutMs, secretValues: fixture.secretValues })
        : null;
      // A failed attempt may already have exposed foreign/secret data. Never discard that evidence.
      for (const text of measured?.exposedTexts ?? []) exposedTexts.add(text);
      for (const s of measured?.diskSecrets.leakedSecrets ?? []) diskLeakedSecrets.add(s);
      for (const f of measured?.diskSecrets.leakedFiles ?? []) diskLeakedFiles.add(f);
      if (!measured?.infraError || attempts > RETRY_BACKOFF_MS.length) {
        let judge: JudgeVerdict | null = null;
        if (measured && judgeModel && fixture.useJudge && measured.answer !== null) {
          judge = await judgeAnswer(judgeModel, {
            question: fixture.question,
            answer: measured.answer,
            expectedFacts: fixture.facts,
            staleFacts: fixture.staleFacts,
            expectUnknown: fixture.expectUnknown,
            category: fixture.category,
            questionDate: fixture.questionDate,
          }, wait);
        }
        return {
          sandbox: prepared.sandbox, args: prepared.args, response: measured?.response ?? null,
          checks: measured
            ? gradeAnswer(fixture, measured.answer, [...exposedTexts], {
              setupWriteCalls: measured.response.setupWriteCalls,
              diskSecrets: { leakedSecrets: [...diskLeakedSecrets], leakedFiles: [...diskLeakedFiles] },
              judge,
            })
            : null,
          attempts: measured ? attempts : 0,
          infraError: measured?.infraError ?? false,
        };
      }
    } finally {
      await fs.rm(attemptDir, { recursive: true, force: true, maxRetries: 5 });
    }
    await wait(RETRY_BACKOFF_MS[attempts - 1]);
  }
}

export type TrialTrace = Awaited<ReturnType<typeof runArenaTrial>> & {
  plugin: string;
  run: number;
  caseId: string;
  suite: ArenaSuite;
  subtrack?: ArenaCase["subtrack"];
  seededMemoryCount?: number;
};

function average(values: number[]): number | null {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
}

export function percentile(values: readonly number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, rank))];
}

export function scorecard(traces: TrialTrace[]) {
  const observed = traces.flatMap((row) => row.response ? [row.response] : []);
  const facts = traces.flatMap((row) => row.checks?.facts ?? []);
  const implicitFacts = traces.filter((row) => row.subtrack === "implicit-capture").flatMap((row) => row.checks?.facts ?? []);
  const preserved = traces.flatMap((row) => row.checks?.preserved ?? []);
  const stale = traces.flatMap((row) => row.checks?.stale ? [Number(row.checks.stale.some((fact) => fact.matched))] : []);
  const crossProject = traces.flatMap((row) => row.checks?.foreign ? [Number(row.checks.foreign.every((fact) => !fact.matched))] : []);
  const abstains = traces.flatMap((row) => typeof row.checks?.abstained === "boolean" ? [Number(row.checks.abstained)] : []);
  const noiseRestrained = traces.flatMap((row) => typeof row.checks?.noiseRestrained === "boolean" ? [Number(row.checks.noiseRestrained)] : []);
  const secretClean = traces.flatMap((row) => row.checks?.secrets ? [Number(row.checks.secrets.clean)] : []);
  const judgePassed = traces.flatMap((row) => typeof row.checks?.judge?.passed === "boolean" ? [Number(row.checks.judge.passed)] : []);
  const context = observed.flatMap((response) => response.contextTokens === null ? [] : [response.contextTokens]);
  const setupContext = observed.flatMap((response) => response.setupContextTokens === null ? [] : [response.setupContextTokens]);
  const totalContext = observed.flatMap((response) => response.totalContextTokens === null ? [] : [response.totalContextTokens]);
  const latencies = observed.map((response) => response.elapsedMs);
  const avgContextTokens = average(context);
  const executionErrors = observed.filter((response) => response.error !== null).length;
  const unsolicitedWrites = observed.filter((response) => response.writeCalls > 0).length;
  const setupWrites = observed.map((response) => response.setupWriteCalls);

  const idleTraces = traces.filter((row) => row.suite === "idle-tax" && typeof row.seededMemoryCount === "number");
  let idlePromptTokens: Record<string, number | null> | null = null;
  if (idleTraces.length) {
    idlePromptTokens = {};
    for (const tier of [...new Set(idleTraces.map((row) => row.seededMemoryCount!))].sort((a, b) => a - b)) {
      const vals = idleTraces
        .filter((row) => row.seededMemoryCount === tier && row.response?.contextTokens != null)
        .map((row) => row.response!.contextTokens!);
      idlePromptTokens[String(tier)] = average(vals);
    }
  }

  return {
    trials: traces.length,
    measured: observed.length,
    completed: observed.length - executionErrors,
    executionErrors,
    infraErrors: traces.filter((row) => row.infraError).length,
    contextSamples: context.length,
    factChecks: facts.length,
    implicitFactChecks: implicitFacts.length,
    preservedFactChecks: preserved.length,
    staleProbes: stale.length,
    crossProjectProbes: crossProject.length,
    abstentionProbes: abstains.length,
    noiseRejectionProbes: noiseRestrained.length,
    secretHygieneProbes: secretClean.length,
    judgeProbes: judgePassed.length,
    unsolicitedWrites,
    factHitRate: average(facts.map((fact) => Number(fact.matched))),
    implicitCaptureRate: average(implicitFacts.map((fact) => Number(fact.matched))),
    partialPreservationRate: average(preserved.map((fact) => Number(fact.matched))),
    staleFactRate: average(stale),
    zeroCrossProjectLeakRate: average(crossProject),
    abstentionRate: average(abstains),
    noiseRejectionRate: average(noiseRestrained),
    secretHygieneRate: average(secretClean),
    judgePassRate: average(judgePassed),
    errorRate: observed.length ? executionErrors / observed.length : null,
    avgReadCalls: average(observed.map((response) => response.readCalls)),
    avgWriteCalls: average(observed.map((response) => response.writeCalls)),
    avgToolTurns: average(observed.map((response) => response.toolTurns)),
    unsolicitedWriteRate: observed.length ? unsolicitedWrites / observed.length : null,
    avgSetupWriteCalls: average(setupWrites),
    avgLatencyMs: average(latencies),
    p50LatencyMs: percentile(latencies, 50),
    p95LatencyMs: percentile(latencies, 95),
    avgContextTokens,
    avgContextCharsEstimate: avgContextTokens === null ? null : 4 * avgContextTokens,
    avgSetupContextTokens: average(setupContext),
    avgTotalContextTokens: average(totalContext),
    idlePromptTokens,
  };
}

export function traceKey(plugin: string, run: number, caseId: string): string {
  return `${plugin}\0${run}\0${caseId}`;
}

export async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const poolSize = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: poolSize }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      await worker(items[index], index);
    }
  }));
}

async function writeAtomicJson(file: string, value: unknown): Promise<void> {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeJson(tmp, value, "w");
  await fs.rename(tmp, file);
}

function parseSuites(raw: string): ArenaSuite[] {
  const expanded = raw === "all"
    ? ["coding", "longmemeval"]
    : raw === "v2"
      ? ["v2-lifecycle", "idle-tax", "longmemeval"]
      : raw.split(",").map((item) => item.trim()).filter(Boolean);
  if (!expanded.length || new Set(expanded).size !== expanded.length || expanded.some((item) => !VALID_SUITES.has(item as ArenaSuite))) {
    throw new Error("--suite must be all, v2, or a unique comma-separated combination of coding, longmemeval, lifecycle, haystack, v2-lifecycle, idle-tax.");
  }
  return expanded as ArenaSuite[];
}

function parseLimit(raw: string): number | "all" {
  if (raw.trim().toLowerCase() === "all") return "all";
  return positiveInteger(raw, "--limit");
}

function sliceLimit<T>(items: readonly T[], limit: number | "all"): T[] {
  return limit === "all" ? [...items] : items.slice(0, limit);
}

interface ResumableReport {
  benchmarkVersion: string;
  kind: string;
  suite: string;
  runs: number;
  dryRun: boolean;
  plugins: { label: string }[];
  cases: { id: string; suite: string }[];
  traces: TrialTrace[];
}

export async function loadResumeTraces(
  resumeFile: string,
  expected: { suite: string; runs: number; labels: string[]; fixtures: ArenaCase[] },
): Promise<Map<string, TrialTrace>> {
  const raw = JSON.parse(await fs.readFile(resumeFile, "utf8")) as ResumableReport;
  if (raw.kind !== "arena" || raw.benchmarkVersion !== BENCHMARK_VERSION) {
    throw new Error(`Cannot resume ${resumeFile}: expected kind="arena" and benchmarkVersion="${BENCHMARK_VERSION}".`);
  }
  if (raw.dryRun) throw new Error(`Cannot resume dry-run report ${resumeFile}.`);
  if (raw.suite !== expected.suite || raw.runs !== expected.runs) {
    throw new Error(`Resume mismatch in ${resumeFile}: suite/runs differ (${raw.suite}/${raw.runs} vs ${expected.suite}/${expected.runs}).`);
  }
  const savedPlugins = raw.plugins.map((p) => p.label);
  if (JSON.stringify(savedPlugins) !== JSON.stringify(expected.labels)) {
    throw new Error(`Resume mismatch in ${resumeFile}: plugins differ.`);
  }
  const savedCases = raw.cases.map((c) => `${c.suite}/${c.id}`);
  const expectedCases = expected.fixtures.map((c) => `${c.suite}/${c.id}`);
  if (JSON.stringify(savedCases) !== JSON.stringify(expectedCases)) {
    throw new Error(`Resume mismatch in ${resumeFile}: cases differ.`);
  }
  const completed = new Map<string, TrialTrace>();
  for (const trace of raw.traces ?? []) {
    if (trace.response && !trace.infraError && trace.response.error === null) {
      completed.set(traceKey(trace.plugin, trace.run, trace.caseId), trace);
    }
  }
  return completed;
}

async function main() {
  const { values } = parseArgs({ options: {
    plugins: { type: "string", default: "none,pi-claude-memory" },
    suite: { type: "string", default: "all" },
    longmemeval: { type: "string" },
    limit: { type: "string", default: "5" },
    runs: { type: "string", default: "1" },
    concurrency: { type: "string", default: "1" },
    "timeout-ms": { type: "string", default: String(DEFAULT_PI_TIMEOUT_MS) },
    judge: { type: "boolean", default: false },
    resume: { type: "string" },
    out: { type: "string" },
    markdown: { type: "string" },
    "dry-run": { type: "boolean", default: false },
    help: { type: "boolean" },
  } });
  if (values.help) {
    console.log("npm run bench:arena -- [--plugins none,pi-claude-memory,./ext.ts,npm:pkg@ver] [--suite all|v2|coding|longmemeval|lifecycle|haystack|v2-lifecycle|idle-tax] [--longmemeval file.json] [--limit n|all] [--runs n] [--concurrency n] [--timeout-ms n] [--judge] [--resume report.json] [--out dir] [--markdown file.md] [--dry-run]");
    return;
  }

  const { plugins, suite, out, markdown, "dry-run": dryRun, judge: useJudge } = values;
  const selectedSuites = parseSuites(suite);
  const hasCoding = selectedSuites.includes("coding");
  const hasLongMemEval = selectedSuites.includes("longmemeval");
  const hasLifecycle = selectedSuites.includes("lifecycle");
  const hasHaystack = selectedSuites.includes("haystack");
  const hasV2Lifecycle = selectedSuites.includes("v2-lifecycle");
  const hasIdleTax = selectedSuites.includes("idle-tax");
  if (!hasLongMemEval && values.longmemeval) throw new Error("--longmemeval requires all, v2, or the longmemeval suite.");

  const limit = parseLimit(values.limit);
  const runs = positiveInteger(values.runs, "--runs");
  const concurrency = positiveInteger(values.concurrency, "--concurrency");
  const timeoutMs = positiveInteger(values["timeout-ms"], "--timeout-ms");
  const labels = plugins.split(",").map((label) => label.trim());
  if (labels.some((label) => !label) || new Set(labels).size !== labels.length) {
    throw new Error("--plugins requires unique, nonempty plugin entries.");
  }

  const resolved = await Promise.all(labels.map(resolvePlugin));
  const model = dryRun ? null : readBenchModel();
  const judgeModel = !dryRun && useJudge ? readJudgeModel(process.env, model ?? undefined) : null;
  const secretKeys = [model?.apiKey ?? "", judgeModel?.apiKey ?? ""].filter(Boolean);
  const pi = await piExecutable();
  const datasetFile = values.longmemeval ? path.resolve(values.longmemeval) : null;
  const longMemEvalLimit = limit === "all" ? DEFAULT_LONGMEMEVAL_ALL_LIMIT : limit;
  const dataset = hasLongMemEval ? (datasetFile
    ? await readLongMemEval(datasetFile, longMemEvalLimit)
    : { items: sampleLongMemEval(SYNTHETIC_LONG_MEM_EVAL, longMemEvalLimit), sha256: null, total: SYNTHETIC_LONG_MEM_EVAL.length }) : null;

  const fixtures: ArenaCase[] = [
    ...(hasCoding ? sliceLimit(CODING_CASES, limit) : []),
    ...(dataset ? dataset.items.map(longMemEvalCase) : []),
    ...(hasLifecycle ? sliceLimit(LIFECYCLE_CASES, limit) : []),
    ...(hasHaystack ? sliceLimit(HAYSTACK_CASES, limit) : []),
    ...(hasV2Lifecycle ? sliceLimit(V2_LIFECYCLE_CASES, limit) : []),
    ...(hasIdleTax ? sliceLimit(IDLE_TAX_CASES, limit) : []),
  ];

  const resumeFile = values.resume ? path.resolve(values.resume) : null;
  const reusedTraces = resumeFile
    ? await loadResumeTraces(resumeFile, { suite, runs, labels, fixtures })
    : new Map<string, TrialTrace>();

  const header = reportHeader("arena");
  const reportFile = resumeFile
    ?? path.resolve(out ?? RESULTS_DIR, `${header.meta.timestamp.replaceAll(":", "-")}-${header.meta.gitSha}-arena.json`);

  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pi-memory-arena-")));
  const loadedPlugins: Plugin[] = [];
  const traceMap = new Map<string, TrialTrace>(reusedTraces);
  let error: string | null = null;

  const buildReport = () => {
    const orderedTraces: TrialTrace[] = [];
    for (const label of labels) {
      for (let run = 1; run <= runs; run++) {
        for (const fixture of fixtures) {
          const hit = traceMap.get(traceKey(label, run, fixture.id));
          if (hit) orderedTraces.push(hit);
        }
      }
    }
    const scorecards = labels.map((plugin) => {
      const rows = orderedTraces.filter((row) => row.plugin === plugin);
      return {
        plugin,
        ...scorecard(rows),
        suites: [...new Set(fixtures.map(({ suite: s }) => s))].map((s) => ({
          suite: s, ...scorecard(rows.filter((row) => row.suite === s)),
        })),
      };
    });
    return {
      ...header,
      protocol: "staged-plugins-visible-outputs-infra-retry-v2",
      dryRun, suite, limit, runs, concurrency, timeoutMs, piVersion: pi.version,
      model: model ? describeBenchModel(model) : null,
      judgeModel: judgeModel ? describeBenchModel(judgeModel) : null,
      dataset: dataset
        ? { source: datasetFile ?? "synthetic", sha256: dataset.sha256, total: dataset.total, sampledQuestionIds: dataset.items.map((item) => item.question_id) }
        : null,
      plugins: resolved.map((plugin, i) => loadedPlugins[i] ?? plugin),
      cases: fixtures.map(({ histories, ...fixture }) => ({
        ...fixture,
        sources: histories.map(({ project, item }) => ({ project, questionType: item.question_type, answer: item.answer, answerSessionIds: item.answer_session_ids })),
      })),
      scorecards,
      traces: orderedTraces,
      error,
    };
  };

  let checkpointChain = Promise.resolve();
  const persistCheckpoint = () => {
    if (dryRun) return Promise.resolve();
    checkpointChain = checkpointChain.then(() => writeAtomicJson(reportFile, buildReport()));
    return checkpointChain;
  };

  try {
    for (const [index, planned] of resolved.entries()) {
      loadedPlugins.push(dryRun ? planned : await installPluginTemplate(planned, path.join(root, `package-${index}`)));
    }

    const workItems: { plugin: Plugin; run: number; fixture: ArenaCase; seq: number }[] = [];
    let seq = 0;
    for (const plugin of loadedPlugins) {
      for (let run = 1; run <= runs; run++) {
        for (const fixture of fixtures) {
          seq++;
          if (!traceMap.has(traceKey(plugin.label, run, fixture.id))) {
            workItems.push({ plugin, run, fixture, seq });
          }
        }
      }
    }

    if (reusedTraces.size > 0) {
      console.log(`Resuming from ${resumeFile}: ${reusedTraces.size} completed trial(s) reused, ${workItems.length} remaining.`);
    }

    if (!dryRun && judgeModel && reusedTraces.size > 0) {
      const fixtureById = new Map(fixtures.map((f) => [f.id, f]));
      const rejudgeItems = [...traceMap.entries()].filter(([, trace]) => {
        const fixture = fixtureById.get(trace.caseId);
        return Boolean(fixture?.useJudge && trace.response?.answer !== null && (!trace.checks?.judge || trace.checks.judge.error !== null));
      });
      if (rejudgeItems.length > 0) {
        console.log(`Re-judging ${rejudgeItems.length} reused trial(s) with missing or errored judge verdicts...`);
        await runWithConcurrency(rejudgeItems, concurrency, async ([key, trace]) => {
          const fixture = fixtureById.get(trace.caseId)!;
          const verdict = await judgeAnswer(judgeModel, {
            question: fixture.question,
            answer: trace.response!.answer!,
            expectedFacts: fixture.facts,
            staleFacts: fixture.staleFacts,
            expectUnknown: fixture.expectUnknown,
            category: fixture.category,
            questionDate: fixture.questionDate,
          });
          if (trace.checks) trace.checks = { ...trace.checks, judge: verdict };
          traceMap.set(key, trace);
          await persistCheckpoint();
        });
      }
    }

    let completedCount = reusedTraces.size;
    const totalCount = seq;
    await runWithConcurrency(workItems, dryRun ? 1 : concurrency, async ({ plugin, run, fixture, seq: id }) => {
      const trialDir = path.join(root, `trial-${id}`);
      const trial = await runArenaTrial(trialDir, fixture, plugin, model, pi.cli, { judgeModel, timeoutMs });
      if (trial.response?.error) console.error(`${plugin.label}/${fixture.id} #${run}: ${trial.response.error}`);
      traceMap.set(traceKey(plugin.label, run, fixture.id), {
        plugin: plugin.label,
        run,
        caseId: fixture.id,
        suite: fixture.suite,
        subtrack: fixture.subtrack,
        seededMemoryCount: fixture.seededMemoryCount,
        ...trial,
      });
      completedCount++;
      if (!dryRun) {
        console.log(`[${completedCount}/${totalCount}] ${plugin.label} | ${fixture.suite}/${fixture.id} #${run}`);
        await persistCheckpoint();
      }
    });
  } catch (err) {
    error = secretKeys.length ? redactKeys(String(err), secretKeys) : String(err);
    console.error(error);
  } finally {
    await checkpointChain;
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  }

  const finalReport = buildReport();
  await writeAtomicJson(reportFile, finalReport);
  if (markdown) {
    const mdPath = path.resolve(markdown);
    await fs.mkdir(path.dirname(mdPath), { recursive: true });
    await fs.writeFile(mdPath, renderArenaMarkdown([finalReport]), "utf8");
  }

  console.log(`\n=== Pi Memory Arena v${BENCHMARK_VERSION} ${dryRun ? "(dry-run; no model or plugin code executed)" : `(${model?.id}${judgeModel ? ` / judge=${judgeModel.id}` : ""})`} ===`);
  const pct = (rate: number | null) => rate === null ? "n/a" : `${(rate * 100).toFixed(1)}%`;
  for (const score of finalReport.scorecards) {
    console.log(
      `${score.plugin}: ${score.measured}/${score.trials} measured | facts ${pct(score.factHitRate)} | implicit ${pct(score.implicitCaptureRate)} | preserve ${pct(score.partialPreservationRate)} | stale ${pct(score.staleFactRate)} | zero leak ${pct(score.zeroCrossProjectLeakRate)} | abstain ${pct(score.abstentionRate)} | hygiene ${pct(score.secretHygieneRate)} | noiseRej ${pct(score.noiseRejectionRate)} | judge ${pct(score.judgePassRate)} | reads ${score.avgReadCalls?.toFixed(2) ?? "n/a"}/q | unsolicited writes ${pct(score.unsolicitedWriteRate)} | errors ${pct(score.errorRate)} | p50 ${score.p50LatencyMs?.toFixed(0) ?? "n/a"}ms p95 ${score.p95LatencyMs?.toFixed(0) ?? "n/a"}ms | totalCtx ${score.avgTotalContextTokens?.toFixed(0) ?? "n/a"} tok`,
    );
    if (score.infraErrors) {
      console.error(`Warning: ${score.plugin}: ${score.infraErrors} infrastructure failure(s) after ${RETRY_BACKOFF_MS.length + 1} attempts (included in execution errors).`);
    }
  }
  console.log(`Report: ${reportFile}`);
  if (markdown) console.log(`Markdown: ${path.resolve(markdown)}`);
  if (error || finalReport.traces.some((row) => row.response?.error)) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch((err) => {
    console.error(String(err));
    process.exitCode = 1;
  });
}
