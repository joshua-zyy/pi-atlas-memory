import fs from "node:fs";
import path from "node:path";

const LIST_FIELDS = new Set(["all", "any", "exclude"]);
const VALUE_FIELDS = new Set(["from", "to", "cwd", "limit"]);
const METADATA_KEYS = new Set(["type", "id", "parentId", "sessionId", "session_id", "timestamp", "cwd", "role", "customType"]);

export interface SessionAnchorRange {
  path: string; startLine: number; endLine: number; sessionId?: string; cwd?: string;
  startTime?: string; endTime?: string; score?: number; reason: string;
}
export interface SessionAnchorSearchResult { success: boolean; ranges: SessionAnchorRange[]; message?: string; }
export interface SessionAnchorSearchOptions { sessionsDir?: string; maxFiles?: number; maxLines?: number; }

interface ParsedRequest { from?: Date; to?: Date; cwd?: string; limit: number; all: string[]; any: string[]; exclude: string[]; hasTime: boolean; hasText: boolean; }
interface PendingRange extends SessionAnchorRange { score: number; text: string; }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

function parseDateTime(value: string, boundary: "from" | "to"): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (m) {
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const dt = boundary === "from" ? new Date(y, mo - 1, d, 0, 0, 0, 0) : new Date(y, mo - 1, d, 23, 59, 59, 999);
    return dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === d ? dt : null;
  }
  const dt = new Date(value);
  return Number.isNaN(dt.getTime()) ? null : dt;
}

function parseMarkdownRequest(markdown: string): { success: true; request: ParsedRequest } | { success: false; message: string } {
  if (!markdown?.trim()) return { success: false, message: "markdown is required" };
  const fields = new Map<string, string>(), seen = new Set<string>();
  const lists: Record<"all" | "any" | "exclude", string[]> = { all: [], any: [], exclude: [] };
  let currentList: "all" | "any" | "exclude" | null = null;

  for (const raw of markdown.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const fm = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
    if (fm) {
      const [, field, value] = fm;
      if (!VALUE_FIELDS.has(field) && !LIST_FIELDS.has(field)) return { success: false, message: `Invalid field '${field}'. Supported fields: from, to, cwd, limit, all, any, exclude.` };
      if (seen.has(field)) return { success: false, message: `Duplicate field '${field}'. Keep one value.` };
      seen.add(field);
      if (LIST_FIELDS.has(field)) {
        if (value.trim()) return { success: false, message: `Invalid list section '${field}'. Use '${field}:' followed by '- item' lines.` };
        currentList = field as "all" | "any" | "exclude";
      } else { fields.set(field, value.trim()); currentList = null; }
      continue;
    }
    const lm = /^-\s+(.*)$/.exec(line);
    if (lm) {
      if (!currentList) return { success: false, message: "List item found outside all, any, or exclude section." };
      const term = lm[1].trim();
      if (!term) return { success: false, message: `Empty term in '${currentList}'. Remove it or provide text.` };
      lists[currentList].push(term);
      continue;
    }
    return { success: false, message: `Invalid markdown line: ${line}` };
  }

  let limit = 50;
  const limitRaw = fields.get("limit");
  if (limitRaw !== undefined) {
    const n = Number(limitRaw);
    if (!/^\d+$/.test(limitRaw) || !Number.isSafeInteger(n) || n <= 0) return { success: false, message: "Invalid limit. Use a positive integer." };
    limit = Math.min(n, 100);
  }
  const from = fields.has("from") ? parseDateTime(fields.get("from")!, "from") : undefined;
  if (from === null) return { success: false, message: "Invalid from. Use YYYY-MM-DD or an ISO timestamp." };
  const to = fields.has("to") ? parseDateTime(fields.get("to")!, "to") : undefined;
  if (to === null) return { success: false, message: "Invalid to. Use YYYY-MM-DD or an ISO timestamp." };
  if (from && to && from.getTime() > to.getTime()) return { success: false, message: "Invalid time window. 'from' must be before or equal to 'to'." };

  const cwd = fields.get("cwd");
  if (fields.has("cwd") && !cwd?.trim()) return { success: false, message: "Invalid cwd. Provide a non-empty path." };
  const { all, any, exclude } = lists, hasTime = Boolean(from || to), hasText = all.length > 0 || any.length > 0;
  if (!hasTime && !cwd && !hasText) return { success: false, message: "Request needs at least one constraint: provide from/to, cwd, all, or any." };
  return { success: true, request: { from, to, cwd, limit, all, any, exclude, hasTime, hasText } };
}

function findJsonlFiles(dir: string): string[] {
  const files: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) files.push(...findJsonlFiles(full));
    else if (e.isFile() && e.name.endsWith(".jsonl")) files.push(full);
  }
  return files;
}

function collectStrings(value: unknown, parts: string[], key?: string): void {
  if (typeof value === "string") { if (!key || !METADATA_KEYS.has(key)) parts.push(value); return; }
  if (Array.isArray(value)) { for (const item of value) collectStrings(item, parts, key); return; }
  if (isRecord(value)) for (const [k, v] of Object.entries(value)) collectStrings(v, parts, k);
}

function searchFile(filePath: string, req: ParsedRequest, maxLines: number, scannedBefore: number, scanCap: number) {
  const lines = fs.readFileSync(filePath, "utf-8").split(/\r?\n/), ranges: PendingRange[] = [];
  let curSession: string | undefined, curCwd: string | undefined, scanned = 0;

  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    if (++scanned > maxLines) return { success: false as const, message: `Request too broad: scanned ${scannedBefore + scanned} session lines, exceeding the configured scan cap of ${scanCap}. Add from/to, cwd, all, or any constraints.` };
    let ev: unknown;
    try { ev = JSON.parse(lines[i]); } catch { return { success: false as const, message: `Invalid JSON in ${filePath}:${i + 1}` }; }

    if (isRecord(ev)) {
      const sid = typeof ev.sessionId === "string" ? ev.sessionId : typeof ev.session_id === "string" ? ev.session_id : ev.type === "session" && typeof ev.id === "string" ? ev.id : isRecord(ev.session) && typeof ev.session.id === "string" ? ev.session.id : undefined;
      if (sid) curSession = sid;
      const cwd = typeof ev.cwd === "string" ? ev.cwd : isRecord(ev.session) && typeof ev.session.cwd === "string" ? ev.session.cwd : undefined;
      if (cwd) curCwd = cwd;
    }
    if (req.cwd && curCwd !== req.cwd) continue;

    const ts = isRecord(ev) ? (typeof ev.timestamp === "string" ? ev.timestamp : isRecord(ev.message) && typeof ev.message.timestamp === "string" ? ev.message.timestamp : undefined) : undefined;
    const tsMs = ts ? Date.parse(ts) : NaN, validTs = !Number.isNaN(tsMs);
    if (req.hasTime && (!validTs || (req.from && tsMs < req.from.getTime()) || (req.to && tsMs > req.to.getTime()))) continue;

    const parts: string[] = [];
    collectStrings(ev, parts);
    const text = parts.join("\n"), lower = text.toLocaleLowerCase();
    const matchedAll = req.all.filter((t) => lower.includes(t.toLocaleLowerCase()));
    const matchedAny = req.any.filter((t) => lower.includes(t.toLocaleLowerCase()));
    if ((req.all.length && matchedAll.length !== req.all.length) || (req.any.length && !matchedAny.length) || (!req.hasText && !validTs)) continue;

    const score = req.hasText ? matchedAll.length * 2 + matchedAny.length : 1;
    const reason = !req.hasText
      ? (req.hasTime && req.cwd ? "cwd+time window" : req.hasTime ? "time window" : "cwd")
      : [req.all.length ? `matched all: ${req.all.join(", ")}` : "", matchedAny.length ? `matched any: ${matchedAny.join(", ")}` : ""].filter(Boolean).join("; ");
    const lineNum = i + 1, validTimestamp = validTs ? ts : undefined, last = ranges.at(-1);
    if (last && last.path === filePath && last.endLine + 1 === lineNum && last.reason === reason) {
      last.endLine = lineNum; last.score += score; last.text += "\n" + text;
      last.sessionId ??= curSession; last.cwd ??= curCwd;
      if (!last.startTime && validTimestamp) last.startTime = validTimestamp;
      if (validTimestamp) last.endTime = validTimestamp;
    } else {
      ranges.push({ path: filePath, startLine: lineNum, endLine: lineNum, sessionId: curSession, cwd: curCwd, startTime: validTimestamp, endTime: validTimestamp, score, reason, text });
    }
  }
  return { success: true as const, ranges, scanned };
}

export function searchSessionAnchors(markdown: string, options: SessionAnchorSearchOptions = {}): SessionAnchorSearchResult {
  const parsed = parseMarkdownRequest(markdown);
  if (!parsed.success) return { success: false, ranges: [], message: parsed.message };
  if (!options.sessionsDir) return { success: false, ranges: [], message: "sessionsDir is required" };
  if (!fs.existsSync(options.sessionsDir)) return { success: false, ranges: [], message: `sessionsDir does not exist: ${options.sessionsDir}` };

  const files = findJsonlFiles(options.sessionsDir).sort(), maxFiles = options.maxFiles ?? 5000, maxLines = options.maxLines ?? 500000;
  if (files.length > maxFiles) return { success: false, ranges: [], message: `Request too broad: ${files.length} session files exceed the configured scan cap of ${maxFiles}. Add from/to, cwd, all, or any constraints.` };

  const req = parsed.request, ranges: PendingRange[] = [];
  let scanned = 0;
  for (const file of files) {
    const res = searchFile(file, req, maxLines - scanned, scanned, maxLines);
    if (!res.success) return { success: false, ranges: [], message: res.message };
    scanned += res.scanned;
    ranges.push(...res.ranges);
  }
  const limited = ranges
    .filter((r) => !req.exclude.some((t) => r.text.toLocaleLowerCase().includes(t.toLocaleLowerCase())))
    .sort((a, b) => (req.hasText && b.score !== a.score ? b.score - a.score : (Date.parse(a.startTime ?? "") - Date.parse(b.startTime ?? "")) || a.path.localeCompare(b.path) || a.startLine - b.startLine))
    .slice(0, req.limit).map(({ text: _, ...range }) => range);
  return { success: true, ranges: limited, message: limited.length === 0 ? "No matching session anchors found." : undefined };
}
