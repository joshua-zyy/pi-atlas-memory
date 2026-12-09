export interface BenchModel {
  baseUrl: string;
  apiKey: string;
  id: string;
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
  return { baseUrl: url.href.replace(/\/+$/, ""), apiKey: BENCH_API_KEY, id: BENCH_MODEL.trim() };
}

export function redactKey(text: string, key: string): string {
  return text.replaceAll(key, "[REDACTED]");
}
