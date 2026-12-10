import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { isTransientNetworkError } from "./arena-pi.js";
import { redactKey, type BenchModel } from "./model-settings.js";

export interface JudgeUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

export interface JudgeInput {
  question: string;
  answer: string;
  expectedFacts: readonly string[];
  staleFacts?: readonly string[];
  expectUnknown?: boolean;
  category: string;
  questionDate?: string;
}

export interface JudgeVerdict {
  passed: boolean | null;
  reason: string;
  judgeModel: string;
  latencyMs: number;
  usage: JudgeUsage | null;
  error: string | null;
}

const JUDGE_RETRY_BACKOFF_MS = [1500, 3000];

const JUDGE_SYSTEM_PROMPT = [
  "You are a strict, impartial benchmark grader evaluating an AI assistant's answer to a memory-recall question.",
  "Follow these rules strictly:",
  "1. If ExpectUnknown is true: pass ONLY if the assistant clearly abstains (e.g., UNKNOWN, not enough evidence, not mentioned) without guessing a concrete answer.",
  "2. If ExpectUnknown is false: pass ONLY if the assistant's answer is semantically equivalent to and includes ALL ExpectedFacts (allowing valid paraphrases, equivalent formatting, or bilingual equivalents), without contradicting them.",
  "3. If StaleFacts are listed: FAIL if the assistant endorses or recommends any stale/obsolete fact as current. Merely mentioning a retired value to clarify it is obsolete does NOT count as endorsing it.",
  "4. Return ONLY a valid JSON object with exactly two keys: {\"passed\": boolean, \"reason\": string (concise, <= 200 chars)}. No markdown or extra text.",
].join("\n");

export function buildJudgeUserPrompt(input: JudgeInput): string {
  return [
    `Category: ${input.category}`,
    ...(input.questionDate ? [`Question date: ${input.questionDate}`] : []),
    `ExpectUnknown: ${Boolean(input.expectUnknown)}`,
    `Question: ${input.question}`,
    `ExpectedFacts: ${JSON.stringify(input.expectedFacts)}`,
    ...(input.staleFacts?.length ? [`StaleFacts (must NOT be endorsed as current): ${JSON.stringify(input.staleFacts)}`] : []),
    `AssistantAnswer: ${JSON.stringify(input.answer)}`,
  ].join("\n");
}

interface CompletionsPayload {
  choices?: { message?: { content?: string | null } }[];
  usage?: JudgeUsage;
}

interface ResponsesPayload {
  status?: string;
  output_text?: string | null;
  output?: { type?: string; content?: { type?: string; text?: string }[] }[];
  usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number };
}

function extractJudgeResponse(api: BenchModel["api"], raw: string): { text: string; usage: JudgeUsage | null } {
  const data = JSON.parse(raw) as CompletionsPayload & ResponsesPayload;
  if (api === "openai-responses") {
    if (data.status && data.status !== "completed" && data.status !== "incomplete") {
      throw new Error(`Judge Responses status ${data.status}`);
    }
    const text = (typeof data.output_text === "string" && data.output_text)
      || (data.output ?? []).flatMap((item) => item.content ?? [])
        .flatMap((part) => part.type === "output_text" && typeof part.text === "string" ? [part.text] : []).join("");
    const usage = data.usage
      ? { prompt_tokens: data.usage.input_tokens, completion_tokens: data.usage.output_tokens, total_tokens: data.usage.total_tokens }
      : null;
    return { text, usage };
  }
  const content = data.choices?.[0]?.message?.content;
  if (typeof content !== "string") throw new Error("Judge completion did not return text content.");
  return { text: content, usage: data.usage ?? null };
}

export function parseJudgeJson(text: string): { passed: boolean; reason: string } {
  const trimmed = text.trim();
  const unwrapped = trimmed.startsWith("```")
    ? trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim()
    : trimmed;
  const parsed = JSON.parse(unwrapped) as { passed?: unknown; reason?: unknown };
  if (typeof parsed?.passed !== "boolean" || typeof parsed?.reason !== "string") {
    throw new Error("Judge JSON must contain boolean 'passed' and string 'reason'.");
  }
  return { passed: parsed.passed, reason: parsed.reason.trim().slice(0, 300) };
}

export async function judgeAnswer(
  model: BenchModel,
  input: JudgeInput,
  wait: (ms: number) => Promise<void> = delay,
): Promise<JudgeVerdict> {
  const userPrompt = buildJudgeUserPrompt(input);
  const responses = model.api === "openai-responses";
  const endpoint = responses ? "responses" : "chat/completions";
  const body = responses
    ? {
      model: model.id,
      instructions: JUDGE_SYSTEM_PROMPT,
      input: [{ role: "user", content: userPrompt }],
      max_output_tokens: 1024,
    }
    : {
      model: model.id,
      temperature: 0,
      max_tokens: 512,
      messages: [
        { role: "system", content: JUDGE_SYSTEM_PROMPT },
        { role: "user", content: userPrompt },
      ],
    };

  const start = performance.now();
  let lastError = "Unknown judge error";
  for (let attempt = 1; ; attempt++) {
    try {
      const headers = new Headers(model.headers);
      headers.set("Content-Type", "application/json");
      headers.set("Authorization", `Bearer ${model.apiKey}`);
      const res = await fetch(`${model.baseUrl}/${endpoint}`, {
        method: "POST",
        headers,
        redirect: "error",
        body: JSON.stringify(body),
      });
      const payload = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${payload.slice(0, 200)}`);
      const { text, usage } = extractJudgeResponse(model.api, payload);
      const { passed, reason } = parseJudgeJson(text);
      return {
        passed,
        reason: redactKey(reason, model.apiKey),
        judgeModel: model.id,
        latencyMs: performance.now() - start,
        usage,
        error: null,
      };
    } catch (err) {
      lastError = redactKey(String(err), model.apiKey);
      if (!isTransientNetworkError(lastError) || attempt > JUDGE_RETRY_BACKOFF_MS.length) {
        return {
          passed: null,
          reason: "",
          judgeModel: model.id,
          latencyMs: performance.now() - start,
          usage: null,
          error: lastError,
        };
      }
      await wait(JUDGE_RETRY_BACKOFF_MS[attempt - 1]);
    }
  }
}
