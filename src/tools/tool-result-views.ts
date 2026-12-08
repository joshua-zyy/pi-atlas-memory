import { normalizeSharedOutputView, type SharedOutputView } from "./shared-output-view.js";

export function searchResultView(result: unknown): SharedOutputView {
  const base = normalizeSharedOutputView(result);
  const details = result && typeof result === "object" ? (result as { details?: Record<string, unknown> }).details : null;
  return details && typeof details === "object" && details.success !== false && typeof details.count === "number"
    ? { ...base, summary: details.count === 1 ? "Found 1 result" : `Found ${details.count} results` }
    : base;
}
