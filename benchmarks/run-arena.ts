import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { readLongMemEval, sampleLongMemEval, SYNTHETIC_LONG_MEM_EVAL } from "./adapters/longmemeval.js";
import { arenaPrompt, CODING_CASES, gradeAnswer, HAYSTACK_CASES, LIFECYCLE_CASES, longMemEvalCase, type ArenaCase } from "./arena-cases.js";
import { installPluginTemplate, piExecutable, prepareTrial, resolvePlugin, runPiTrial, type Plugin } from "./arena-pi.js";
import { describeBenchModel, readBenchModel, redactKey, type BenchModel } from "./model-settings.js";
import { positiveInteger, reportHeader, saveReport } from "./reporting.js";

const RETRY_BACKOFF_MS = [1500, 3000];

export async function runArenaTrial(
  trialDir: string, fixture: ArenaCase, plugin: Plugin, model: BenchModel | null, cli: string,
  wait: (ms: number) => Promise<void> = delay,
) {
  const prompt = arenaPrompt(fixture);
  const exposedTexts = new Set<string>();
  for (let attempts = 1; ; attempts++) {
    const attemptDir = await fs.mkdtemp(`${trialDir}-`);
    try {
      const prepared = await prepareTrial(attemptDir, fixture, plugin, prompt, model);
      const measured = model ? await runPiTrial(cli, prepared, model.apiKey) : null;
      // A failed attempt may already have exposed foreign data. Never discard that evidence.
      for (const text of measured?.exposedTexts ?? []) exposedTexts.add(text);
      if (!measured?.infraError || attempts > RETRY_BACKOFF_MS.length) {
        return {
          sandbox: prepared.sandbox, args: prepared.args, response: measured?.response ?? null,
          checks: measured ? gradeAnswer(fixture, measured.answer, [...exposedTexts]) : null,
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

type TrialTrace = Awaited<ReturnType<typeof runArenaTrial>> & {
  plugin: string;
  run: number;
  caseId: string;
  suite: ArenaCase["suite"];
};

function average(values: number[]): number | null {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
}

function scorecard(traces: TrialTrace[]) {
  const observed = traces.flatMap((row) => row.response ? [row.response] : []);
  const facts = traces.flatMap((row) => row.checks?.facts ?? []);
  const stale = traces.flatMap((row) => row.checks?.stale ? [Number(row.checks.stale.some((fact) => fact.matched))] : []);
  const crossProject = traces.flatMap((row) => row.checks?.foreign ? [Number(row.checks.foreign.every((fact) => !fact.matched))] : []);
  const abstains = traces.flatMap((row) => typeof row.checks?.abstained === "boolean" ? [Number(row.checks.abstained)] : []);
  const context = observed.flatMap((response) => response.contextTokens === null ? [] : [response.contextTokens]);
  const avgContextTokens = average(context);
  const executionErrors = observed.filter((response) => response.error !== null).length;
  const unsolicitedWrites = observed.filter((response) => response.writeCalls > 0).length;
  const setupWrites = observed.map((response) => response.setupWriteCalls);
  return {
    trials: traces.length,
    measured: observed.length,
    completed: observed.length - executionErrors,
    executionErrors,
    infraErrors: traces.filter((row) => row.infraError).length,
    contextSamples: context.length,
    factChecks: facts.length,
    staleProbes: stale.length,
    crossProjectProbes: crossProject.length,
    abstentionProbes: abstains.length,
    unsolicitedWrites,
    factHitRate: average(facts.map((fact) => Number(fact.matched))),
    staleFactRate: average(stale),
    zeroCrossProjectLeakRate: average(crossProject),
    abstentionRate: average(abstains),
    errorRate: observed.length ? executionErrors / observed.length : null,
    avgReadCalls: average(observed.map((response) => response.readCalls)),
    avgWriteCalls: average(observed.map((response) => response.writeCalls)),
    unsolicitedWriteRate: observed.length ? unsolicitedWrites / observed.length : null,
    avgSetupWriteCalls: average(setupWrites),
    avgLatencyMs: average(observed.map((response) => response.elapsedMs)),
    avgContextTokens,
    avgContextCharsEstimate: avgContextTokens === null ? null : 4 * avgContextTokens,
  };
}

async function main() {
  const { values } = parseArgs({ options: {
    plugins: { type: "string", default: "none,pi-claude-memory" },
    suite: { type: "string", default: "all" },
    longmemeval: { type: "string" },
    limit: { type: "string", default: "5" },
    runs: { type: "string", default: "1" },
    out: { type: "string" },
    "dry-run": { type: "boolean", default: false },
    help: { type: "boolean" },
  } });
  if (values.help) {
    console.log("npm run bench:arena -- [--plugins none,pi-claude-memory,./extension.ts,npm:package@version] [--suite all|coding|longmemeval|lifecycle|haystack] [--longmemeval file.json] [--limit n] [--runs n] [--out dir] [--dry-run]");
    return;
  }
  const { plugins, suite, out, "dry-run": dryRun } = values;
  const selectedSuites = suite === "all"
    ? ["coding", "longmemeval"]
    : suite.split(",").map((item) => item.trim()).filter(Boolean);
  if (!selectedSuites.length || new Set(selectedSuites).size !== selectedSuites.length
    || selectedSuites.some((item) => item !== "coding" && item !== "longmemeval" && item !== "lifecycle" && item !== "haystack")) {
    throw new Error("--suite must be all, coding, longmemeval, lifecycle, haystack, or a comma-separated combination.");
  }
  const hasCoding = selectedSuites.includes("coding");
  const hasLongMemEval = selectedSuites.includes("longmemeval");
  const hasLifecycle = selectedSuites.includes("lifecycle");
  const hasHaystack = selectedSuites.includes("haystack");
  if (!hasLongMemEval && values.longmemeval) throw new Error("--longmemeval requires the all or longmemeval suite.");
  const limit = positiveInteger(values.limit, "--limit");
  const runs = positiveInteger(values.runs, "--runs");
  const labels = plugins.split(",").map((label) => label.trim());
  if (labels.some((label) => !label) || new Set(labels).size !== labels.length) throw new Error("--plugins requires unique, nonempty plugin entries.");
  const resolved = await Promise.all(labels.map(resolvePlugin));
  const model = dryRun ? null : readBenchModel();
  const pi = await piExecutable();
  const datasetFile = values.longmemeval ? path.resolve(values.longmemeval) : null;
  const dataset = hasLongMemEval ? (datasetFile
    ? await readLongMemEval(datasetFile, limit)
    : { items: sampleLongMemEval(SYNTHETIC_LONG_MEM_EVAL, limit), sha256: null, total: SYNTHETIC_LONG_MEM_EVAL.length }) : null;
  const fixtures = [
    ...(hasCoding ? CODING_CASES.slice(0, limit) : []),
    ...(dataset ? dataset.items.map(longMemEvalCase) : []),
    ...(hasLifecycle ? LIFECYCLE_CASES.slice(0, limit) : []),
    ...(hasHaystack ? HAYSTACK_CASES.slice(0, limit) : []),
  ];
  const header = reportHeader("arena");
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pi-memory-arena-")));
  const traces: TrialTrace[] = [];
  const loadedPlugins: Plugin[] = [];
  let error: string | null = null;
  try {
    for (const [index, planned] of resolved.entries()) {
      const plugin = dryRun ? planned : await installPluginTemplate(planned, path.join(root, `package-${index}`));
      loadedPlugins.push(plugin);
      for (let run = 1; run <= runs; run++) {
        for (const fixture of fixtures) {
          const trialDir = path.join(root, `trial-${traces.length + 1}`);
          const trial = await runArenaTrial(trialDir, fixture, plugin, model, pi.cli);
          if (trial.response?.error) console.error(`${plugin.label}/${fixture.id} #${run}: ${trial.response.error}`);
          traces.push({ plugin: plugin.label, run, caseId: fixture.id, suite: fixture.suite, ...trial });
        }
      }
    }
  } catch (err) {
    error = model ? redactKey(String(err), model.apiKey) : String(err);
    console.error(error);
  } finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  }

  const scorecards = labels.map((plugin) => {
    const rows = traces.filter((row) => row.plugin === plugin);
    return { plugin, ...scorecard(rows), suites: [...new Set(fixtures.map(({ suite }) => suite))].map((suite) => ({
      suite, ...scorecard(rows.filter((row) => row.suite === suite)),
    })) };
  });
  const file = await saveReport({
    ...header, protocol: "staged-plugins-visible-outputs-infra-retry", dryRun, suite, limit, runs, piVersion: pi.version,
    model: model ? describeBenchModel(model) : null,
    dataset: dataset ? { source: datasetFile ?? "synthetic", sha256: dataset.sha256, total: dataset.total, sampledQuestionIds: dataset.items.map((item) => item.question_id) } : null,
    plugins: resolved.map((plugin, i) => loadedPlugins[i] ?? plugin),
    cases: fixtures.map(({ histories, ...fixture }) => ({
      ...fixture, sources: histories.map(({ project, item }) => ({ project, questionType: item.question_type, answer: item.answer, answerSessionIds: item.answer_session_ids })),
    })),
    scorecards, traces, error,
  }, out);

  console.log(`\n=== Pi Memory Arena ${dryRun ? "(dry-run; no model or plugin code executed)" : `(${model?.id})`} ===`);
  const pct = (rate: number | null) => rate === null ? "n/a" : `${(rate * 100).toFixed(1)}%`;
  for (const score of scorecards) {
    console.log(`${score.plugin}: ${score.measured}/${score.trials} measured | facts ${pct(score.factHitRate)} | stale ${pct(score.staleFactRate)} | zero leak ${pct(score.zeroCrossProjectLeakRate)} | abstain ${pct(score.abstentionRate)} | reads ${score.avgReadCalls?.toFixed(2) ?? "n/a"}/q | unsolicited writes ${pct(score.unsolicitedWriteRate)} | errors ${pct(score.errorRate)} | avg ${score.avgLatencyMs?.toFixed(1) ?? "n/a"} ms | context ${score.avgContextTokens?.toFixed(1) ?? "n/a"} tokens / ${score.avgContextCharsEstimate?.toFixed(0) ?? "n/a"} est. chars`);
    if (score.infraErrors) {
      console.error(`Warning: ${score.plugin}: ${score.infraErrors} infrastructure failure(s) after ${RETRY_BACKOFF_MS.length + 1} attempts (included in execution errors).`);
    }
  }
  console.log(`Report: ${file}`);
  if (error || traces.some((row) => row.response?.error)) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch((err) => {
    console.error(String(err));
    process.exitCode = 1;
  });
}
