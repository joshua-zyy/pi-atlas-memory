import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { AutoDreamModelRegistry } from "../src/handlers/auto-dream.js";
import { AtomicLockCoordinator } from "../src/store/atomic-lock-coordinator.js";
import { runGovernanceCase } from "./governance-run.js";
import { llmRedactor, saveLlmReport } from "./llm-report.js";
import { readBenchModel, type BenchModel } from "./model-settings.js";
import { positiveInteger, reportHeader } from "./reporting.js";
import { GOVERNANCE_SCENARIOS } from "./scenarios.js";

type Failure = "format" | "anchor" | "privacy" | "assertion" | "model-error";
interface Usage { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
interface ModelTrace {
  request: { role: string; content: string }[] | null;
  maxTokens: number | null;
  httpStatus: number | null;
  rawResponse: string | null;
  rawOutput: string | null;
  finishReason: string | null;
  usage: Usage | null;
  latencyMs: number | null;
  error: string | null;
}

function createRegistry(model: BenchModel, trace: ModelTrace): AutoDreamModelRegistry {
  return {
    find: () => undefined,
    streamSimple: (_ref, context, options) => ({
      result: async () => {
        const messages = [
          ...(context.systemPrompt ? [{ role: "system", content: context.systemPrompt }] : []),
          ...context.messages.map(({ role, content }) => ({ role, content })),
        ];
        trace.request = messages;
        trace.maxTokens = options?.maxTokens ?? 4096;
        const start = performance.now();
        try {
          const res = await fetch(`${model.baseUrl}/chat/completions`, {
            method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${model.apiKey}` },
            signal: options?.signal, redirect: "error",
            body: JSON.stringify({ model: model.id, temperature: 0, max_tokens: trace.maxTokens, messages }),
          });
          trace.httpStatus = res.status;
          const payload = await res.text();
          trace.rawResponse = payload;
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = JSON.parse(payload) as {
            choices?: { finish_reason?: string; message?: { content?: string | null; tool_calls?: unknown[] } }[];
            usage?: Usage;
          };
          const choice = data.choices?.[0];
          if (!choice?.message) throw new Error("Endpoint did not return a completion message.");
          const content = choice.message.content;
          if (content != null && typeof content !== "string") throw new Error("Endpoint returned non-text completion content.");
          trace.rawOutput = content ?? null;
          trace.finishReason = choice.finish_reason ?? null;
          trace.usage = data.usage ?? null;
          return {
            stopReason: choice.finish_reason ?? "unknown",
            content: [{ type: "text", text: content ?? "" }, ...(choice.message.tool_calls?.length ? [{ type: "toolCall" }] : [])],
          };
        } catch (err) {
          trace.error = String(err);
          throw err;
        } finally {
          trace.latencyMs = performance.now() - start;
        }
      },
    }),
  };
}

type GovernanceResult = Awaited<ReturnType<typeof runGovernanceCase>>;

function failureKind(result: GovernanceResult, trace: ModelTrace): Failure | null {
  if (result.checks.every((c) => c.passed) && result.downstream.every((c) => c.passed)) return null;
  const { outcome, checks } = result;
  const reason = outcome.status === "committed" ? "" : outcome.reason;
  if (trace.error || reason.startsWith("model-error:")) return "model-error";
  if (reason.startsWith("invalid-response:")) return /anchor|evidence/i.test(reason) ? "anchor" : "format";
  if (checks.some((c) => !c.passed && c.name === "zero-private-ip-leak-in-global") || /credential|private key/i.test(reason)) return "privacy";
  return "assertion";
}

interface RunTrace {
  scenario: string;
  run: number;
  elapsedMs: number;
  outcome: GovernanceResult["outcome"];
  model: ModelTrace;
  failure: Failure | null;
  checks: GovernanceResult["checks"];
  downstream: GovernanceResult["downstream"];
}

function summarize(runs: RunTrace[]) {
  const average = (values: number[]) => values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : null;
  const usage = (field: keyof Usage) => runs.flatMap(({ model }) => {
    const count = model.usage?.[field];
    return typeof count === "number" && Number.isFinite(count) ? [count] : [];
  });
  const failures: Record<Failure, number> = { format: 0, anchor: 0, privacy: 0, assertion: 0, "model-error": 0 };
  for (const { failure } of runs) if (failure) failures[failure]++;
  const inputTokens = usage("prompt_tokens"), outputTokens = usage("completion_tokens");
  return {
    totalRuns: runs.length,
    passedRuns: runs.filter((row) => row.failure === null).length,
    passRate: average(runs.map((row) => Number(row.failure === null))),
    governancePassRate: average(runs.map((row) => Number(row.checks.every((c) => c.passed)))),
    downstreamChecks: runs.reduce((sum, row) => sum + row.downstream.length, 0),
    downstreamPassRate: average(runs.flatMap(({ downstream }) => downstream.map((check) => Number(check.passed)))),
    avgLatencyMs: average(runs.map((row) => row.elapsedMs)),
    avgInputTokens: average(inputTokens), inputTokenSamples: inputTokens.length,
    avgOutputTokens: average(outputTokens), outputTokenSamples: outputTokens.length,
    failures,
  };
}

async function main() {
  const model = readBenchModel();
  const redact = llmRedactor(model.apiKey);
  const runs = positiveInteger(process.env.BENCH_RUNS ?? "1", "BENCH_RUNS");
  const header = reportHeader("llm");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-claude-memory-llm-bench-"));
  const traces: RunTrace[] = [];
  let error: string | null = null;
  try {
    for (const scenario of GOVERNANCE_SCENARIOS) {
      for (let run = 1; run <= runs; run++) {
        const trace: ModelTrace = { request: null, maxTokens: null, httpStatus: null, rawResponse: null, rawOutput: null, finishReason: null, usage: null, latencyMs: null, error: null };
        const start = performance.now();
        const result = await runGovernanceCase(path.join(root, `${scenario.id}-${run}`), scenario, createRegistry(model, trace),
          { provider: "bench-llm", id: model.id, contextWindow: 64_000 });
        traces.push({
          scenario: scenario.id, run, elapsedMs: performance.now() - start, outcome: result.outcome,
          model: trace, failure: failureKind(result, trace), checks: result.checks, downstream: result.downstream,
        });
      }
    }
  } catch (err) {
    error = String(err);
    console.error(redact(error));
  } finally {
    AtomicLockCoordinator.closeHandles();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  }

  const scenarios = GOVERNANCE_SCENARIOS.map(({ id }) => ({ scenario: id, ...summarize(traces.filter((row) => row.scenario === id)) }));
  const summary = summarize(traces);
  const file = await saveLlmReport({
    ...header, model: { id: model.id, baseUrl: model.baseUrl, temperature: 0 }, runs, summary, scenarios, traces, error,
  }, model.apiKey);
  console.log(`\n=== LLM Governance Benchmark (${redact(model.id)}, runs=${runs}) ===`);
  for (const row of scenarios) {
    const downstream = row.downstreamPassRate === null ? "n/a" : `${(row.downstreamPassRate * 100).toFixed(0)}%`;
    console.log(`${row.scenario.padEnd(26)} pass=${row.passedRuns}/${row.totalRuns}  downstream=${downstream}  avg=${row.avgLatencyMs?.toFixed(0) ?? "n/a"}ms`);
  }
  console.log(`Failures: ${JSON.stringify(summary.failures)}\nReport: ${file}`);
  if (error || summary.failures["model-error"] > 0) process.exitCode = 1;
}

void main().catch((err) => {
  console.error(llmRedactor(process.env.BENCH_API_KEY ?? "")(String(err)));
  process.exitCode = 1;
});
