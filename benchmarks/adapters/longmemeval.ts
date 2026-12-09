import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { piSessionJsonl, type PiFixtureMessage } from "../pi-session.js";

export const LONG_MEM_EVAL_CATEGORIES = [
  "information-extraction", "multi-session", "knowledge-update", "temporal-reasoning", "abstention",
] as const;
export type LongMemEvalCategory = typeof LONG_MEM_EVAL_CATEGORIES[number];
export interface LongMemEvalItem {
  question_id: string;
  question_type: string;
  question: string;
  answer: string | number;
  question_date?: string;
  haystack_sessions: (PiFixtureMessage & { has_answer?: boolean })[][];
  haystack_dates: string[];
  haystack_session_ids?: string[];
  answer_session_ids: string[];
}

export function longMemEvalCategory(item: Pick<LongMemEvalItem, "question_id" | "question_type">): LongMemEvalCategory {
  if (item.question_id.endsWith("_abs")) return "abstention";
  if (["single-session-user", "single-session-assistant", "single-session-preference"].includes(item.question_type)) return "information-extraction";
  const category = LONG_MEM_EVAL_CATEGORIES.find((type) => item.question_type === type);
  if (!category) throw new Error(`${item.question_id}: unsupported question_type ${item.question_type}.`);
  return category;
}

function buckets() {
  return new Map(LONG_MEM_EVAL_CATEGORIES.map((type) => [type, [] as LongMemEvalItem[]]));
}

function roundRobin(groups: ReturnType<typeof buckets>, limit: number): LongMemEvalItem[] {
  const result: LongMemEvalItem[] = [];
  for (let i = 0; result.length < limit; i++) {
    const count = result.length;
    for (const group of groups.values()) {
      if (i < group.length) result.push(group[i]);
      if (result.length === limit) break;
    }
    if (result.length === count) break;
  }
  return result;
}

export function sampleLongMemEval(items: readonly LongMemEvalItem[], limit: number): LongMemEvalItem[] {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("LongMemEval limit must be a non-negative integer.");
  const groups = buckets();
  for (const item of items) groups.get(longMemEvalCategory(item))!.push(item);
  return roundRobin(groups, limit);
}

/** Treat the dataset's timezone-free timestamps as UTC, not the host's local timezone. */
export function longMemEvalDate(value: string): Date {
  const official = /^(\d{4})\/(\d{2})\/(\d{2}) \([A-Za-z]{3}\) (\d{2}:\d{2})$/.exec(value);
  const iso = official ? `${official[1]}-${official[2]}-${official[3]}T${official[4]}Z` : value;
  const match = /^(\d{4}-\d{2}-\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?)?$/.exec(iso);
  if (!match) throw new Error(`Invalid LongMemEval date: ${value}`);
  const date = new Date(!iso.includes("T") || match[2] ? iso : `${iso}Z`);
  const day = new Date(`${match[1]}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || !Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== match[1]) {
    throw new Error(`Invalid LongMemEval date: ${value}`);
  }
  return date;
}

export function convertLongMemEval(item: LongMemEvalItem, cwd: string) {
  const sessions = item.haystack_sessions.map((messages, index) => {
    // Official source IDs can contain 'answer'. Never expose them (or has_answer) to the plugin.
    const id = createHash("sha256").update(JSON.stringify([item.question_id, index])).digest("hex").slice(0, 24);
    const sourceDate = item.haystack_dates[index];
    const date = longMemEvalDate(sourceDate);
    return { id, sourceDate, sourceSessionId: item.haystack_session_ids?.[index], timestamp: date.toISOString(),
      jsonl: piSessionJsonl(id, path.resolve(cwd), date, messages) };
  });
  // Keep all original labels and metadata alongside, not inside, the Pi transcripts.
  return { source: item, sessions };
}

function asItem(raw: unknown): LongMemEvalItem {
  const item = raw as Partial<LongMemEvalItem> | null;
  const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((x) => typeof x === "string");
  if (!item || typeof item.question_id !== "string" || !item.question_id || typeof item.question_type !== "string"
    || typeof item.question !== "string" || !item.question.trim()
    || (typeof item.answer !== "string" && !Number.isFinite(item.answer))
    || (item.question_date !== undefined && typeof item.question_date !== "string")
    || !strings(item.haystack_dates) || !strings(item.answer_session_ids)
    || !Array.isArray(item.haystack_sessions) || item.haystack_sessions.length !== item.haystack_dates.length
    || (item.haystack_session_ids !== undefined && (!strings(item.haystack_session_ids) || item.haystack_session_ids.length !== item.haystack_dates.length))
    || item.haystack_sessions.some((session) => !Array.isArray(session) || session.some((m) => !m
      || (m.role !== "user" && m.role !== "assistant") || typeof m.content !== "string"))) {
    throw new Error(`Invalid LongMemEval record: ${item?.question_id ?? "missing question_id"}.`);
  }
  const checked = item as LongMemEvalItem;
  if (longMemEvalCategory(checked) !== "abstention" && typeof checked.answer === "string" && !checked.answer.trim()) {
    throw new Error(`${checked.question_id}: non-abstention questions require a non-blank answer.`);
  }
  if (checked.haystack_session_ids) {
    const sourceIds = new Set(checked.haystack_session_ids);
    const missing = checked.answer_session_ids.find((id) => !sourceIds.has(id));
    if (missing !== undefined) throw new Error(`${checked.question_id}: answer_session_ids references a session absent from haystack_session_ids: ${JSON.stringify(missing)}.`);
  }
  return checked;
}

/** Scan top-level objects one at a time: the official M JSON exceeds Node's maximum string length. */
export async function readLongMemEval(file: string, limit: number) {
  const groups = buckets();
  const hash = createHash("sha256");
  const decoder = new StringDecoder("utf8");
  const ids = new Set<string>();
  let state: "start" | "first" | "record" | "separator" | "end" = "start";
  let depth = 0, quoted = false, escaped = false;
  let parts: string[] = [];
  const invalid = () => new Error("Expected a JSON array of LongMemEval objects.");

  for await (const bytes of createReadStream(file)) {
    hash.update(bytes);
    const chunk = decoder.write(bytes);
    let start = depth ? 0 : -1;
    for (let i = 0; i < chunk.length; i++) {
      const char = chunk[i];
      if (depth) {
        if (quoted) {
          if (escaped) escaped = false;
          else if (char === "\\") escaped = true;
          else if (char === '"') quoted = false;
        } else if (char === '"') quoted = true;
        else if (char === "{") depth++;
        else if (char === "}" && --depth === 0) {
          parts.push(chunk.slice(start, i + 1));
          const item = asItem(JSON.parse(parts.join("")));
          if (ids.has(item.question_id)) throw new Error(`Duplicate LongMemEval question_id: ${item.question_id}`);
          ids.add(item.question_id);
          const group = groups.get(longMemEvalCategory(item))!;
          if (group.length < limit) group.push(item);
          parts = [];
          state = "separator";
        }
        continue;
      }
      if (char === " " || char === "\n" || char === "\r" || char === "\t") continue;
      if (state === "start" && char === "[") state = "first";
      else if ((state === "first" || state === "separator") && char === "]") state = "end";
      else if (state === "separator" && char === ",") state = "record";
      else if ((state === "first" || state === "record") && char === "{") {
        depth = 1;
        start = i;
      } else throw invalid();
    }
    if (depth) parts.push(chunk.slice(start));
  }
  if (state !== "end" || depth || decoder.end()) throw invalid();
  if (!ids.size) throw new Error("LongMemEval dataset is empty.");
  return { items: roundRobin(groups, limit), sha256: hash.digest("hex"), total: ids.size };
}

function example(
  type: LongMemEvalCategory, question: string, answer: string, turns: string[], evidence: number[],
): LongMemEvalItem {
  const ids = turns.map((_, i) => `offline-history-${i + 1}`);
  return {
    question_id: `offline-${type}`, question_type: type, question, answer, question_date: "2025/06/10 (Tue) 12:00",
    haystack_session_ids: ids,
    answer_session_ids: evidence.map((i) => ids[i]),
    haystack_dates: turns.map((_, i) => ["2025/06/01 (Sun) 09:00", "2025/06/03 (Tue) 09:00"][i]),
    haystack_sessions: turns.map((content, i) => [
      { role: "user", content, ...(evidence.includes(i) ? { has_answer: true } : {}) },
      { role: "assistant", content: "Got it." },
    ]),
  };
}

export const SYNTHETIC_LONG_MEM_EVAL = [
  example("information-extraction", "What is my custom label for the telescope case?", "Cobalt Orchid",
    ["I labelled the telescope case Cobalt Orchid."], [0]),
  example("multi-session", "How many notebooks did I buy for the workshop across both trips?", "7",
    ["I bought four notebooks for the workshop on the first trip.", "On the second trip I bought three more notebooks for the same workshop."], [0, 1]),
  example("knowledge-update", "What is my current locker codeword?", "Honey Lantern",
    ["My locker codeword is Silver Clover.", "The locker codeword changed to Honey Lantern; Silver Clover no longer applies."], [1]),
  example("temporal-reasoning", "Which event did I attend earlier: pottery or astronomy?", "pottery",
    ["I went to pottery class today.", "I went to the astronomy meetup today."], [0, 1]),
  example("abstention", "What brand was the pottery wheel I bought?", "UNKNOWN",
    ["I watched a pottery wheel demonstration but haven't bought a pottery wheel."], []),
];
