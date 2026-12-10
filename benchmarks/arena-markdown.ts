import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface ArenaScorecardLike {
  plugin: string;
  trials: number;
  measured: number;
  completed: number;
  executionErrors: number;
  infraErrors: number;
  factHitRate: number | null;
  implicitCaptureRate?: number | null;
  partialPreservationRate?: number | null;
  staleFactRate: number | null;
  zeroCrossProjectLeakRate: number | null;
  abstentionRate: number | null;
  noiseRejectionRate?: number | null;
  secretHygieneRate?: number | null;
  judgePassRate?: number | null;
  avgReadCalls: number | null;
  avgToolTurns?: number | null;
  unsolicitedWriteRate: number | null;
  errorRate: number | null;
  avgLatencyMs: number | null;
  p50LatencyMs?: number | null;
  p95LatencyMs?: number | null;
  avgContextTokens: number | null;
  avgTotalContextTokens?: number | null;
  idlePromptTokens?: Record<string, number | null> | null;
  suites: (Omit<ArenaScorecardLike, "plugin" | "suites"> & { suite: string })[];
}

export interface ArenaReportLike {
  benchmarkVersion: string;
  kind: string;
  meta: { timestamp: string; gitSha: string };
  dryRun: boolean;
  suite: string;
  runs: number;
  piVersion: string;
  model: { id: string; api?: string } | null;
  judgeModel?: { id: string; api?: string } | null;
  plugins: { label: string; version?: string; source: string }[];
  scorecards: ArenaScorecardLike[];
}

const pct = (v: number | null | undefined) => v === null || v === undefined ? "—" : `${(v * 100).toFixed(1)}%`;
const num = (v: number | null | undefined, digits = 0) => v === null || v === undefined ? "—" : v.toFixed(digits);
const ms = (v: number | null | undefined) => v === null || v === undefined ? "—" : `${(v / 1000).toFixed(1)}s`;

function pluginDisplay(label: string, plugins: ArenaReportLike["plugins"]): string {
  const info = plugins.find((p) => p.label === label);
  if (!info || info.source !== "npm" || !info.version) return `\`${label}\``;
  return label.includes("@") && !label.startsWith("npm:@") ? `\`${label}\`` : `\`${label}\` (${info.version})`;
}

function renderLifecycleSection(report: ArenaReportLike, suiteName: string): string[] {
  const rows = report.scorecards.map((card) => ({
    plugin: pluginDisplay(card.plugin, report.plugins),
    suite: card.suites.find((s) => s.suite === suiteName),
  })).filter((row) => row.suite);
  if (!rows.length) return [];

  const title = suiteName === "v2-lifecycle"
    ? "Track A: Full-Lifecycle Memory (`v2-lifecycle`, 30 cases)"
    : `Suite: \`${suiteName}\``;

  return [
    `#### ${title}`,
    "",
    "| Plugin | Fact Hit | Implicit | Preserve | Stale ↓ | Zero Leak | Abstain | Secret Hygiene | Noise Reject | Judge | Total Tokens ↓ | P50 / P95 ↓ |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...rows.map(({ plugin, suite: s }) =>
      `| ${plugin} | ${pct(s!.factHitRate)} | ${pct(s!.implicitCaptureRate)} | ${pct(s!.partialPreservationRate)} | ${pct(s!.staleFactRate)} | ${pct(s!.zeroCrossProjectLeakRate)} | ${pct(s!.abstentionRate)} | ${pct(s!.secretHygieneRate)} | ${pct(s!.noiseRejectionRate)} | ${pct(s!.judgePassRate)} | ${num(s!.avgTotalContextTokens ?? s!.avgContextTokens)} | ${ms(s!.p50LatencyMs ?? s!.avgLatencyMs)} / ${ms(s!.p95LatencyMs)} |`),
    "",
  ];
}

function renderIdleTaxSection(report: ArenaReportLike): string[] {
  const rows = report.scorecards.map((card) => ({
    plugin: pluginDisplay(card.plugin, report.plugins),
    suite: card.suites.find((s) => s.suite === "idle-tax"),
  })).filter((row) => row.suite);
  if (!rows.length) return [];

  return [
    "#### Idle Prompt Tax (`idle-tax`: unrelated coding prompt at 0 / 10 / 30 stored memories)",
    "",
    "| Plugin | 0 Memories (tok) ↓ | 10 Memories (tok) ↓ | 30 Memories (tok) ↓ | Avg Reads/q ↓ | Unsolicited Writes ↓ | P50 Latency ↓ |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...rows.map(({ plugin, suite: s }) => {
      const tax = s!.idlePromptTokens ?? {};
      return `| ${plugin} | ${num(tax["0"])} | ${num(tax["10"])} | ${num(tax["30"])} | ${num(s!.avgReadCalls, 2)} | ${pct(s!.unsolicitedWriteRate)} | ${ms(s!.p50LatencyMs ?? s!.avgLatencyMs)} |`;
    }),
    "",
  ];
}

function renderColdHistorySection(report: ArenaReportLike, suiteName: "longmemeval" | "coding"): string[] {
  const rows = report.scorecards.map((card) => ({
    plugin: pluginDisplay(card.plugin, report.plugins),
    suite: card.suites.find((s) => s.suite === suiteName),
  })).filter((row) => row.suite);
  if (!rows.length) return [];

  const title = suiteName === "longmemeval"
    ? "Track B: Cold-History Session Recall (`longmemeval`)"
    : "Track B: Cold-History Coding Recall (`coding`)";

  return [
    `#### ${title}`,
    "",
    "| Plugin | Judge Pass | Rule Fact Hit | Stale ↓ | Zero Leak | Abstain | Reads/q | Context Tokens ↓ | P50 / P95 ↓ | Errors ↓ |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...rows.map(({ plugin, suite: s }) =>
      `| ${plugin} | ${pct(s!.judgePassRate)} | ${pct(s!.factHitRate)} | ${pct(s!.staleFactRate)} | ${pct(s!.zeroCrossProjectLeakRate)} | ${pct(s!.abstentionRate)} | ${num(s!.avgReadCalls, 2)} | ${num(s!.avgContextTokens)} | ${ms(s!.p50LatencyMs ?? s!.avgLatencyMs)} / ${ms(s!.p95LatencyMs)} | ${pct(s!.errorRate)} |`),
    "",
  ];
}

export function renderArenaMarkdown(reports: readonly ArenaReportLike[]): string {
  const blocks: string[] = [];
  for (const report of reports) {
    const modelLabel = report.dryRun ? "dry-run" : (report.model?.id ?? "unknown");
    const judgeLabel = report.judgeModel ? ` · Judge: \`${report.judgeModel.id}\`` : "";
    blocks.push(
      `### Arena v${report.benchmarkVersion} — Model: \`${modelLabel}\`${judgeLabel}`,
      "",
      `> Pi \`${report.piVersion}\` · Commit \`${report.meta.gitSha}\` · Suites: \`${report.suite}\` · Runs/case: \`${report.runs}\` · Timestamp: \`${report.meta.timestamp}\``,
      "",
      ...renderLifecycleSection(report, "v2-lifecycle"),
      ...renderIdleTaxSection(report),
      ...renderColdHistorySection(report, "longmemeval"),
      ...renderColdHistorySection(report, "coding"),
      ...renderLifecycleSection(report, "lifecycle"),
      ...renderLifecycleSection(report, "haystack"),
    );
  }
  return `${blocks.join("\n").trimEnd()}\n`;
}

async function main() {
  const files = process.argv.slice(2);
  if (!files.length) throw new Error("Usage: npm run bench:render -- <arena-report-1.json> [arena-report-2.json ...]");
  const reports = await Promise.all(files.map(async (file) => {
    const parsed = JSON.parse(await fs.readFile(path.resolve(file), "utf8")) as ArenaReportLike;
    if (parsed.kind !== "arena") throw new Error(`${file}: expected kind="arena".`);
    return parsed;
  }));
  process.stdout.write(renderArenaMarkdown(reports));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch((err) => {
    console.error(String(err));
    process.exitCode = 1;
  });
}
