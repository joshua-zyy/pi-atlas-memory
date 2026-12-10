export interface BenchModel {
  baseUrl: string;
  apiKey: string;
  id: string;
  api: "openai-completions" | "openai-responses";
  headers: Record<string, string>;
}

function readHeaders(raw: string | undefined, envName: string, keyEnvName: string): Record<string, string> {
  if (raw === undefined) return {};
  const invalid = `${envName} must be a JSON object with non-empty string values.`;
  let headers: unknown;
  try { headers = JSON.parse(raw); }
  catch { throw new Error(invalid); }
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) throw new Error(invalid);
  for (const [name, value] of Object.entries(headers)) {
    if (name.trim().toLowerCase() === "authorization") {
      throw new Error(`${envName} cannot override Authorization; set ${keyEnvName} instead.`);
    }
    if (typeof value !== "string" || !value.trim()) throw new Error(invalid);
  }
  return headers as Record<string, string>;
}

function parseBaseUrl(raw: string, envName: string): string {
  const url = new URL(raw);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error(`${envName} must be an HTTP(S) base URL without credentials, query, or fragment.`);
  }
  return url.href.replace(/\/+$/, "");
}

function parseApi(raw: string | undefined, envName: string, fallback: BenchModel["api"] = "openai-completions"): BenchModel["api"] {
  const api = raw === undefined ? fallback : raw;
  if (api !== "openai-completions" && api !== "openai-responses") {
    throw new Error(`${envName} must be openai-completions or openai-responses.`);
  }
  return api;
}

export function readBenchModel(env = process.env): BenchModel {
  const { BENCH_API_BASE, BENCH_API_KEY, BENCH_MODEL } = env;
  if (!BENCH_API_BASE || !BENCH_API_KEY || !BENCH_MODEL?.trim()) {
    throw new Error("Set BENCH_API_BASE (OpenAI-compatible base URL), BENCH_API_KEY, and BENCH_MODEL.");
  }
  return {
    baseUrl: parseBaseUrl(BENCH_API_BASE, "BENCH_API_BASE"),
    apiKey: BENCH_API_KEY,
    id: BENCH_MODEL.trim(),
    api: parseApi(env.BENCH_API, "BENCH_API"),
    headers: readHeaders(env.BENCH_HEADERS_JSON, "BENCH_HEADERS_JSON", "BENCH_API_KEY"),
  };
}

/**
 * Read independent Judge model settings from BENCH_JUDGE_* env vars.
 * Any omitted field falls back to `fallback` (e.g. overriding only BENCH_JUDGE_MODEL
 * on the same router endpoint, or supplying an entirely separate provider).
 */
export function readJudgeModel(env = process.env, fallback?: BenchModel): BenchModel {
  const baseRaw = env.BENCH_JUDGE_API_BASE ?? fallback?.baseUrl;
  const apiKey = env.BENCH_JUDGE_API_KEY ?? fallback?.apiKey;
  const idRaw = env.BENCH_JUDGE_MODEL ?? fallback?.id;
  if (!baseRaw || !apiKey || !idRaw?.trim()) {
    throw new Error("Set BENCH_JUDGE_API_BASE, BENCH_JUDGE_API_KEY, and BENCH_JUDGE_MODEL (or configure BENCH_* defaults).");
  }
  const hasSeparateEndpoint = env.BENCH_JUDGE_API_BASE !== undefined && env.BENCH_JUDGE_API_BASE !== fallback?.baseUrl;
  const headers = env.BENCH_JUDGE_HEADERS_JSON !== undefined
    ? readHeaders(env.BENCH_JUDGE_HEADERS_JSON, "BENCH_JUDGE_HEADERS_JSON", "BENCH_JUDGE_API_KEY")
    : (hasSeparateEndpoint ? {} : { ...(fallback?.headers ?? {}) });
  return {
    baseUrl: parseBaseUrl(baseRaw, "BENCH_JUDGE_API_BASE"),
    apiKey,
    id: idRaw.trim(),
    api: parseApi(env.BENCH_JUDGE_API, "BENCH_JUDGE_API", hasSeparateEndpoint ? "openai-completions" : (fallback?.api ?? "openai-completions")),
    headers,
  };
}

export function describeBenchModel({ id, baseUrl, api }: BenchModel) {
  return { id, baseUrl, api, ...(api === "openai-completions" ? { temperature: 0 } : {}) };
}

export function redactKey(text: string, key: string): string {
  return key ? text.replaceAll(key, "[REDACTED]") : text;
}

export function redactKeys(text: string, keys: readonly string[]): string {
  return [...new Set(keys.filter(Boolean))].sort((a, b) => b.length - a.length)
    .reduce((acc, key) => acc.replaceAll(key, "[REDACTED]"), text);
}
