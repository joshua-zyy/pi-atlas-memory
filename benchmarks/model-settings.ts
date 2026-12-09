export interface BenchModel {
  baseUrl: string;
  apiKey: string;
  id: string;
  api: "openai-completions" | "openai-responses";
  headers: Record<string, string>;
}

function readHeaders(raw: string | undefined): Record<string, string> {
  if (raw === undefined) return {};
  const invalid = "BENCH_HEADERS_JSON must be a JSON object with non-empty string values.";
  let headers: unknown;
  try { headers = JSON.parse(raw); }
  catch { throw new Error(invalid); }
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) throw new Error(invalid);
  for (const [name, value] of Object.entries(headers)) {
    if (name.trim().toLowerCase() === "authorization") throw new Error("BENCH_HEADERS_JSON cannot override Authorization; set BENCH_API_KEY instead.");
    if (typeof value !== "string" || !value.trim()) throw new Error(invalid);
  }
  return headers as Record<string, string>;
}

export function readBenchModel(env = process.env): BenchModel {
  const { BENCH_API_BASE, BENCH_API_KEY, BENCH_MODEL } = env;
  if (!BENCH_API_BASE || !BENCH_API_KEY || !BENCH_MODEL?.trim()) {
    throw new Error("Set BENCH_API_BASE (OpenAI-compatible base URL), BENCH_API_KEY, and BENCH_MODEL.");
  }
  const url = new URL(BENCH_API_BASE);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("BENCH_API_BASE must be an HTTP(S) base URL without credentials, query, or fragment.");
  }
  const api = env.BENCH_API ?? "openai-completions";
  if (api !== "openai-completions" && api !== "openai-responses") {
    throw new Error("BENCH_API must be openai-completions or openai-responses.");
  }
  return { baseUrl: url.href.replace(/\/+$/, ""), apiKey: BENCH_API_KEY, id: BENCH_MODEL.trim(), api, headers: readHeaders(env.BENCH_HEADERS_JSON) };
}

export function describeBenchModel({ id, baseUrl, api }: BenchModel) {
  return { id, baseUrl, api, ...(api === "openai-completions" ? { temperature: 0 } : {}) };
}

export function redactKey(text: string, key: string): string {
  return text.replaceAll(key, "[REDACTED]");
}
