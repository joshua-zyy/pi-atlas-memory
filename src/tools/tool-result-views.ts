import { normalizeSharedOutputView, type SharedOutputView } from "./shared-output-view.js";

const rec = (v: unknown): Record<string, any> | null => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : null);
const firstText = (...vals: unknown[]): string | null => (vals.find((v) => typeof v === "string" && v.trim()) as string | undefined)?.trim() ?? null;

function resultData(result: unknown): Record<string, any> | null {
  const r = rec(result), details = rec(r?.details);
  if (details && Object.keys(details).length) return details;
  const text = Array.isArray(r?.content) && r.content.length === 1 ? rec(r.content[0])?.text : null;
  if (typeof text !== "string" || !text.trimStart().startsWith("{")) return null;
  try { return rec(JSON.parse(text)); } catch { return null; }
}

export function memoryResultView(result: unknown): SharedOutputView {
  const base = normalizeSharedOutputView(result), data = resultData(result);
  if (!data) return base;
  if (data.success === false || (data.success !== true && firstText(data.error))) {
    const reason = firstText(data.error, data.message);
    return { ...base, status: "failure", summary: reason ? `Error · ${reason}` : "Error" };
  }
  if (data.success !== true) return base;

  const primary = (firstText(data.message) ?? "").split(/\s*\bWarning:/)[0].trim();
  const evicted = typeof data.evicted_count === "number" ? data.evicted_count : Array.isArray(data.evicted_entries) ? data.evicted_entries.length : 0;
  const outcome = /^Entry added\.$|^Failure memory saved:/.test(primary) || evicted > 0 ? "Saved"
    : /^Entry replaced\.$/.test(primary) ? "Replaced"
    : /^Entry removed\.$/.test(primary) ? "Removed"
    : /^Entry already exists/.test(primary) ? "Unchanged" : "Updated";
  const category = firstText(data.category) ?? (data.target === "failure" ? primary.match(/^Failure memory saved:\s*(\S+)/i)?.[1] ?? null : null);
  const warnings = Array.isArray(data.warnings) ? data.warnings.filter((v: unknown) => typeof v === "string" && v.trim()) : [];
  const warning = firstText(data.warning, ...warnings);
  const parts = [
    outcome,
    firstText(data.target) && `target: ${firstText(data.target)}`,
    category && `category: ${category}`,
    evicted > 0 && `evicted: ${evicted}`,
    typeof data.entry_count === "number" && `${data.entry_count} ${data.entry_count === 1 ? "entry" : "entries"}`,
    firstText(data.usage),
    warning && `Warning: ${warning}`,
  ].filter(Boolean);
  return { ...base, status: "success", summary: parts.join(" · ") };
}

export function searchResultView(result: unknown): SharedOutputView {
  const base = normalizeSharedOutputView(result), data = resultData(result);
  return data && data.success !== false && typeof data.count === "number"
    ? { ...base, summary: data.count === 1 ? "Found 1 result" : `Found ${data.count} results` }
    : base;
}

export function skillResultView(result: unknown): SharedOutputView {
  const base = normalizeSharedOutputView(result), data = resultData(result);
  if (!data) return base;
  if (data.success === false) {
    const reason = firstText(data.error, data.message);
    return { ...base, status: "failure", summary: reason ? `Error · ${reason}` : "Error" };
  }
  if (Array.isArray(data.skills)) return { ...base, summary: `Skills: ${data.skills.length} available` };
  const name = firstText(data.displayName, data.name, data.skillId, data.skill_id);
  return { ...base, summary: name ? `Skill: ${name}` : (firstText(data.message) ?? "Skill updated") };
}
