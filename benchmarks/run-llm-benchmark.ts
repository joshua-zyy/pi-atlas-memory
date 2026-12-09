import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import type { AutoDreamModelRegistry, AutoDreamModelResult } from "../src/handlers/auto-dream.js";
import { AtomicLockCoordinator } from "../src/store/atomic-lock-coordinator.js";
import { runGovernanceCase } from "./governance-run.js";
import { llmRedactor, saveLlmReport } from "./llm-report.js";
import { describeBenchModel, readBenchModel, type BenchModel } from "./model-settings.js";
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

export function createModelTrace(): ModelTrace {
  return { request: null, maxTokens: null, httpStatus: null, rawResponse: null, rawOutput: null, finishReason: null, usage: null, latencyMs: null, error: null };
}

interface CompletionsResult {
  choices?: { finish_reason?: string; message?: { content?: string | null; tool_calls?: unknown[] } }[];
  usage?: Usage;
}

function parseCompletionsResult(data: CompletionsResult, trace: ModelTrace): AutoDreamModelResult {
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
}

interface ResponsesResult {
  status?: string;
  output_text?: string | null;
  output?: { type: string; content?: { type: string; text?: string }[] }[];
  usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number };
}

function parseResponsesResult(data: ResponsesResult, trace: ModelTrace): AutoDreamModelResult {
  const { output = [], status, usage } = data;
  trace.finishReason = status ?? null;
  if (status && status !== "completed" && status !== "incomplete") throw new Error(`Endpoint returned Responses status ${status}.`);
  if (data.output_text != null && typeof data.output_text !== "string") throw new Error("Endpoint returned non-text Responses output_text.");
  const text = data.output_text || output.flatMap((item) => item.content ?? [])
    .flatMap((part) => part.type === "output_text" && typeof part.text === "string" ? [part.text] : []).join("");
  trace.rawOutput = text;
  trace.usage = usage ? { prompt_tokens: usage.input_tokens, completion_tokens: usage.output_tokens, total_tokens: usage.total_tokens } : null;
  return {
    stopReason: status === "incomplete" ? "length" : "stop",
    content: [{ type: "text", text }, ...(output.some((item) => item.type === "function_call") ? [{ type: "toolCall" }] : [])],
  };
}

export function createRegistry(model: BenchModel, trace: ModelTrace): AutoDreamModelRegistry {
  return {
    find: () => undefined,
    streamSimple: (_ref, context, options) => ({
      result: async () => {
        const messages = context.messages.map(({ role, content }) => ({ role, content }));
        trace.request = context.systemPrompt ? [{ role: "system", content: context.systemPrompt }, ...messages] : messages;
        trace.maxTokens = options?.maxTokens ?? 4096;
        const responses = model.api === "openai-responses";
        const endpoint = responses ? "responses" : "chat/completions";
        const body = responses
          ? { model: model.id, instructions: context.systemPrompt, input: messages, max_output_tokens: trace.maxTokens }
          : { model: model.id, temperature: 0, max_tokens: trace.maxTokens, messages: trace.request };
        const start = performance.now();
        try {
          const headers = new Headers(model.headers);
          headers.set("Content-Type", "application/json");
          headers.set("Authorization", `Bearer ${model.apiKey}`);
          const res = await fetch(`${model.baseUrl}/${endpoint}`, {
            method: "POST", headers, signal: options?.signal, redirect: "error", body: JSON.stringify(body),
          });
          trace.httpStatus = res.status;
          const payload = await res.text();
          trace.rawResponse = payload;
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data: unknown = JSON.parse(payload);
          return responses ? parseResponsesResult(data as ResponsesResult, trace) : parseCompletionsResult(data as CompletionsResult, trace);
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
        const trace = createModelTrace();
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
    ...header, model: describeBenchModel(model), runs, summary, scenarios, traces, error,
  }, model.apiKey);
  console.log(`\n=== LLM Governance Benchmark (${redact(model.id)}, runs=${runs}) ===`);
  for (const row of scenarios) {
    const downstream = row.downstreamPassRate === null ? "n/a" : `${(row.downstreamPassRate * 100).toFixed(0)}%`;
    console.log(`${row.scenario.padEnd(26)} pass=${row.passedRuns}/${row.totalRuns}  downstream=${downstream}  avg=${row.avgLatencyMs?.toFixed(0) ?? "n/a"}ms`);
  }
  console.log(`Failures: ${JSON.stringify(summary.failures)}\nReport: ${file}`);
  if (error || summary.failures["model-error"] > 0) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch((err) => {
    console.error(llmRedactor(process.env.BENCH_API_KEY ?? "")(String(err)));
    process.exitCode = 1;
  });
}
