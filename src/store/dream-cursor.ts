import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { withMarkdownMutationLock } from "./markdown-mutation-lock.js";
import type { BatchFileWrite, MemoryHistory } from "./memory-history.js";
import { atomicWrite, optionalFile } from "./topic-store.js";

export const DREAM_REVIEW_ENTRY = "pi-claude-memory-dream-review";
export const DREAM_PENDING_ENTRY = "pi-claude-memory-dream-pending";

export interface DreamPosition {
  id: string;
  lastLine: number;
  size: number;
  mtimeMs: number;
  complete: boolean;
}

interface DreamCursor {
  since: number;
  files: Record<string, DreamPosition>;
}

export interface DreamCheckpoint extends DreamCursor {
  base: string;
}

function validCursor(value: unknown): value is DreamCursor {
  if (!value || typeof value !== "object" || !("since" in value) || !Number.isFinite(value.since)
      || !("files" in value) || !value.files || typeof value.files !== "object" || Array.isArray(value.files)) return false;
  return Object.values(value.files).every(pos => pos && typeof pos.id === "string"
    && Number.isSafeInteger(pos.lastLine) && pos.lastLine > 0
    && Number.isSafeInteger(pos.size) && pos.size > 0 && Number.isFinite(pos.mtimeMs)
    && typeof pos.complete === "boolean");
}

function cursorPath(scopeDir: string) { return path.join(scopeDir, "dream-cursor.json"); }

export async function readDreamCursor(scopeDir: string, since: number): Promise<DreamCheckpoint> {
  const raw = await optionalFile(cursorPath(scopeDir));
  const base = createHash("sha256").update(raw ?? "").digest("hex");
  if (raw === undefined) return { base, since, files: {} };
  const cursor: unknown = JSON.parse(raw);
  if (!validCursor(cursor)) throw new Error("Invalid dream-cursor.json. Repair it before running /memory-dream.");
  return { base, since: cursor.since, files: cursor.files };
}

export async function planDreamCursorUpdate(scopeDir: string, checkpoint: DreamCheckpoint): Promise<BatchFileWrite> {
  if (!validCursor(checkpoint) || !Object.keys(checkpoint.files).length) throw new Error("No valid frozen Dream batch to mark.");
  const current = await readDreamCursor(scopeDir, checkpoint.since);
  if (current.base !== checkpoint.base) throw new Error("The Dream cursor changed. Start a new review instead of marking a stale batch.");
  const data = { updatedAt: new Date().toISOString(), since: checkpoint.since, files: { ...current.files, ...checkpoint.files } };
  return { file: cursorPath(scopeDir), content: `${JSON.stringify(data, null, 2)}\n` };
}

export async function markDreamCheckpoint(scopeDir: string, checkpoint: DreamCheckpoint, history?: MemoryHistory): Promise<void> {
  if (!validCursor(checkpoint) || !Object.keys(checkpoint.files).length) throw new Error("No valid frozen Dream batch to mark.");
  const file = cursorPath(scopeDir);
  const write = async () => {
    await fs.mkdir(scopeDir, { recursive: true });
    await withMarkdownMutationLock(file, async () => {
      const planned = await planDreamCursorUpdate(scopeDir, checkpoint);
      await atomicWrite(planned.file, planned.content);
    });
  };
  await (history ? history.mutate(file, "mark", write) : write());
}
