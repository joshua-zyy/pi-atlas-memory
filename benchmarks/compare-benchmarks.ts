import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BENCHMARK_VERSION } from "./reporting.js";

type RecordData = Record<string, unknown>;
type Unit = "rate" | "ms" | "count" | "ratio";
type Metric = readonly [key: string, label: string, unit: Unit];
interface MetricValue { value: number | null; unit: Unit }
interface DeltaRow { metric: string; before: number | null; after: number | null; delta: number | null; unit: Unit }

const RETRIEVAL = [
  ["recallAt1", "Recall@1", "rate"], ["recallAt5", "Recall@5", "rate"], ["mrr", "MRR", "ratio"], ["avgLatencyMs", "latency", "ms"],
] as const;
const LLM = [
  ["passRate", "All checks pass", "rate"], ["governancePassRate", "Governance pass", "rate"], ["downstreamPassRate", "Downstream pass", "rate"],
  ["avgLatencyMs", "Latency", "ms"], ["avgInputTokens", "Input tokens", "count"], ["avgOutputTokens", "Output tokens", "count"],
] as const;
const ARENA = [
  ["factHitRate", "Fact hits", "rate"],
  ["implicitCaptureRate", "Implicit capture", "rate"],
  ["partialPreservationRate", "Partial preservation", "rate"],
  ["staleFactRate", "Stale fact mentions", "rate"],
  ["zeroCrossProjectLeakRate", "Zero cross-project leak", "rate"],
  ["abstentionRate", "Correct abstention", "rate"],
  ["noiseRejectionRate", "Noise rejection", "rate"],
  ["secretHygieneRate", "Secret hygiene", "rate"],
  ["judgePassRate", "Judge pass", "rate"],
  ["avgReadCalls", "Read calls / trial", "ratio"],
  ["avgToolTurns", "Tool turns / trial", "ratio"],
  ["unsolicitedWriteRate", "Unsolicited writes", "rate"],
  ["errorRate", "Execution errors", "rate"],
  ["infraErrors", "Infrastructure errors", "count"],
  ["avgLatencyMs", "Latency", "ms"],
  ["p50LatencyMs", "Latency P50", "ms"],
  ["p95LatencyMs", "Latency P95", "ms"],
  ["avgContextTokens", "Context tokens", "count"],
  ["avgTotalContextTokens", "Total lifecycle tokens", "count"],
  ["avgContextCharsEstimate", "Est. context chars", "count"],
] as const;

function record(value: unknown, label: string): RecordData {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid ${label}: expected a JSON object.`);
  return value as RecordData;
}

function rows(value: unknown, label: string) {
  if (!Array.isArray(value)) throw new Error(`Invalid ${label}: expected a JSON array.`);
  return value.map((item) => record(item, label));
}

function metrics(report: RecordData): Map<string, MetricValue> {
  const result = new Map<string, MetricValue>();
  const add = (prefix: string, section: unknown, definitions: readonly Metric[]) => {
    const data = record(section, prefix);
    for (const [key, label, unit] of definitions) {
      const value = data[key] === undefined ? null : data[key];
      if (value !== null && (typeof value !== "number" || !Number.isFinite(value))) throw new Error(`Invalid metric ${prefix}/${key}.`);
      const name = `${prefix} — ${label}`;
      if (result.has(name)) throw new Error(`Duplicate metric ${name}.`);
      result.set(name, { value, unit });
    }
  };
  if (report.kind === "deterministic") {
    const retrieval = record(report.trackA_retrieval, "Track A1");
    for (const name of ["exact", "paraphrase", "distractor"]) add(`A1/${name}`, retrieval[name], RETRIEVAL);
    add("A2", report.trackA_privacyGate, [["leakRate", "LeakRate", "rate"], ["falsePositiveRate", "False positives", "rate"]]);
    add("A3", report.trackA_throughput, [["indexMs", "Index", "ms"], ["sessionSearchMs", "Session search", "ms"], ["dreamCollectMs", "Dream collect", "ms"]]);
    add("B", report.trackB_verifierSanity, [["oraclePassRate", "OraclePass", "rate"], ["badRejectRate", "BadReject", "rate"]]);
    add("C", report.trackC_downstreamRecall, [["passRate", "Downstream", "rate"]]);
  } else if (report.kind === "llm") {
    add("LLM", report.summary, LLM);
    add("LLM", record(report.summary, "summary").failures,
      ["format", "anchor", "privacy", "assertion", "model-error"].map((key) => [key, `${key} failures`, "count"]));
    for (const row of rows(report.scenarios, "scenarios")) add(`LLM/${row.scenario}`, row, LLM);
  } else {
    for (const row of rows(report.scorecards, "scorecards")) {
      add(`Arena/${row.plugin}`, row, ARENA);
      for (const suite of rows(row.suites, "scorecard suites")) add(`Arena/${row.plugin}/${suite.suite}`, suite, ARENA);
    }
  }
  return result;
}

function sampleCounts(report: RecordData) {
  const groups = new Map<string, {
    attempted: number | undefined; effective: number | undefined; errors: number | undefined; infraErrors: number | undefined;
    denominators: Record<string, number | undefined>;
  }>();
  const arena = report.kind === "arena";
  const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const add = (label: string, row: RecordData) => {
    const attempted = count(arena ? row.measured : row.totalRuns);
    const failures = row.failures as RecordData | undefined;
    let errors = count(arena ? row.executionErrors : failures?.["model-error"]);
    if (arena && errors === undefined && attempted !== undefined && typeof row.errorRate === "number") {
      errors = count(Math.round(attempted * row.errorRate));
    }
    const effective = count(row.completed) ?? (attempted === undefined || errors === undefined ? undefined : attempted - errors);
    const names = arena
      ? ["factChecks", "implicitFactChecks", "preservedFactChecks", "staleProbes", "crossProjectProbes", "abstentionProbes", "noiseRejectionProbes", "secretHygieneProbes", "judgeProbes", "contextSamples"]
      : ["downstreamChecks", "inputTokenSamples", "outputTokenSamples"];
    groups.set(label, { attempted, effective, errors, infraErrors: arena ? count(row.infraErrors) : undefined,
      denominators: Object.fromEntries(names.map((name) => [name, count(row[name])])) });
  };
  if (arena) {
    for (const plugin of rows(report.scorecards, "scorecards")) {
      add(`Arena/${plugin.plugin}`, plugin);
      for (const suite of rows(plugin.suites, "scorecard suites")) add(`Arena/${plugin.plugin}/${suite.suite}`, suite);
    }
  } else {
    add("LLM", record(report.summary, "summary"));
    for (const scenario of rows(report.scenarios, "scenarios")) add(`LLM/${scenario.scenario}`, scenario);
  }
  return groups;
}

function sampleWarnings(before: RecordData, after: RecordData): string[] {
  const left = sampleCounts(before), right = sampleCounts(after);
  const warnings: string[] = [];
  const describe = (sample: NonNullable<ReturnType<typeof left.get>>) =>
    `${sample.effective ?? "?"} valid / ${sample.attempted ?? "?"} attempted, ${sample.errors ?? "?"} errors${sample.infraErrors ? ` (${sample.infraErrors} infrastructure)` : ""}`;
  for (const [label, a] of left) {
    const b = right.get(label);
    if (!b) continue;
    const changed = Object.entries(a.denominators).flatMap(([metric, n]) => n !== b.denominators[metric]
      ? [`${metric} ${n ?? "?"} → ${b.denominators[metric] ?? "?"}`] : []);
    if (a.attempted !== b.attempted || a.effective !== b.effective || a.errors || b.errors || changed.length) {
      const breakdown = changed.length ? ` Changed denominators: ${changed.join(", ")}.` : "";
      warnings.push(`${label}: effective samples Before ${describe(a)}; After ${describe(b)}. Deltas may not be like-for-like.${breakdown}`);
    }
  }
  return warnings;
}

function matchingThroughputCounts(a: RecordData, b: RecordData): boolean {
  const first = record(a.trackA_throughput, "A3"), last = record(b.trackA_throughput, "A3");
  return ["sessionCount", "messageCount", "fullyIndexedSessions"].every((name) => typeof first[name] === "number" && first[name] === last[name]);
}

export function compareReports(before: unknown, after: unknown) {
  const a = record(before, "Before report"), b = record(after, "After report");
  if (a.benchmarkVersion !== b.benchmarkVersion) throw new Error(`Incompatible benchmarkVersion: ${a.benchmarkVersion} vs ${b.benchmarkVersion}.`);
  if (a.kind !== b.kind) throw new Error(`Incompatible kind: ${a.kind} vs ${b.kind}.`);
  if (a.benchmarkVersion !== BENCHMARK_VERSION) throw new Error(`Unsupported benchmarkVersion: ${a.benchmarkVersion} (expected ${BENCHMARK_VERSION}).`);
  const kind = a.kind;
  if (kind !== "deterministic" && kind !== "llm" && kind !== "arena") throw new Error(`Unsupported report kind: ${kind}.`);
  const warnings: string[] = [];
  if (kind === "arena") {
    if (a.dryRun !== b.dryRun) throw new Error("Cannot compare Arena dry-run and measured reports.");
    if (a.dryRun) warnings.push("Dry-run reports contain plans, not measurements.");
    const signature = (r: RecordData) => JSON.stringify([
      r.protocol, r.suite, r.piVersion, (r.dataset as { sha256?: string } | null)?.sha256,
      rows(r.cases, "arena cases").map(({ id, suite }) => [suite, id]),
    ]);
    if (signature(a) !== signature(b)) warnings.push("Arena protocol, Pi version, suite, dataset, or sampled cases differ; aggregate deltas are not like-for-like.");
  }
  if (kind !== "deterministic" && JSON.stringify(a.model) !== JSON.stringify(b.model)) warnings.push("Model settings differ.");
  if (kind !== "deterministic" && a.runs !== b.runs) warnings.push("Repeat counts differ.");
  if (a.error || b.error) warnings.push("One or both runs failed to complete; deltas may be based on partial data.");
  if (kind === "llm" || (kind === "arena" && !a.dryRun)) warnings.push(...sampleWarnings(a, b));
  const sameThroughput = kind !== "deterministic" || matchingThroughputCounts(a, b);
  if (!sameThroughput) warnings.push("A3 indexed session/message counts are missing or differ; throughput deltas are unavailable.");

  const left = metrics(a), right = metrics(b);
  const table: DeltaRow[] = [];
  for (const name of new Set([...left.keys(), ...right.keys()])) {
    const first = left.get(name), last = right.get(name);
    const before = first?.value ?? null, after = last?.value ?? null;
    const comparable = sameThroughput || !name.startsWith("A3 — ");
    table.push({ metric: name, unit: (first ?? last)!.unit, before, after, delta: comparable && before !== null && after !== null ? after - before : null });
  }
  if ([...left.keys()].some((name) => !right.has(name)) || [...right.keys()].some((name) => !left.has(name))) {
    warnings.push("Some metrics have no matching case/plugin in the other report; no delta was computed for those rows.");
  }
  return { kind, benchmarkVersion: BENCHMARK_VERSION, warnings, rows: table };
}

export function renderComparison(comparison: ReturnType<typeof compareReports>): string {
  function format(value: number | null, unit: Unit, delta = false) {
    if (value === null) return "n/a";
    const number = (unit === "rate" ? 100 * value : value).toFixed(unit === "ratio" ? 4 : 2);
    const prefix = delta && Number(number) > 0 ? "+" : "";
    const display = Number(number) === 0 ? number.replace(/^-/, "") : number;
    if (unit === "rate") return prefix + display + (delta ? " pp" : "%");
    return prefix + display + (unit === "ms" ? " ms" : "");
  }
  return [
    `### ${comparison.kind} v${comparison.benchmarkVersion} — Δ = After − Before`, "",
    "| Metric | Before | After | Delta |", "| --- | ---: | ---: | ---: |",
    ...comparison.rows.map(({ metric, unit, before, after, delta }) =>
      `| ${metric.replaceAll("|", "\\|").replace(/[\r\n]/g, " ")} | ${format(before, unit)} | ${format(after, unit)} | ${format(delta, unit, true)} |`),
  ].join("\n");
}

async function main() {
  const [before, after, ...rest] = process.argv.slice(2);
  if (!before || !after || rest.length) throw new Error("Usage: npm run bench:compare -- <before.json> <after.json>");
  const [a, b] = await Promise.all([before, after].map(async (file) => JSON.parse(await fs.readFile(file, "utf8")) as unknown));
  const comparison = compareReports(a, b);
  for (const warning of comparison.warnings) console.error(`Warning: ${warning}`);
  console.log(renderComparison(comparison));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch((err) => {
    console.error(String(err));
    process.exitCode = 1;
  });
}
