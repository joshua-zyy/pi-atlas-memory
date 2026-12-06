import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { rmTestDir } from "./cleanup.js";

export const DAY = 24 * 60 * 60 * 1000;
export const NOW = Date.parse("2026-12-06T10:00:00Z");

export async function dreamFixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-dream-test-"));
  t.after(() => rmTestDir(root));
  const cwd = path.join(root, "work");
  const sessionsDir = path.join(root, "sessions");
  const dataRoot = path.join(root, "memory-data");
  await Promise.all([fs.mkdir(cwd), fs.mkdir(path.join(sessionsDir, "fixture"), { recursive: true })]);
  return { root, cwd, sessionsDir, dataRoot };
}

export function user(text: string) {
  return { type: "message", message: { role: "user", content: [{ type: "text", text }] } };
}

export function assistant(text: string, stopReason = "stop") {
  return { type: "message", message: { role: "assistant", content: [{ type: "text", text }], stopReason } };
}

export async function session(options: {
  sessionsDir: string; cwd: string; name: string; entries: unknown[]; mtime?: number; started?: number;
}): Promise<string> {
  const { sessionsDir, cwd, name, entries, mtime = NOW, started = mtime } = options;
  const file = path.join(sessionsDir, "fixture", `${name}.jsonl`);
  const header = { type: "session", version: 3, id: name, cwd, timestamp: new Date(started).toISOString() };
  const text = [header, ...entries].map(entry => entry === null ? "" : JSON.stringify(entry)).join("\r\n");
  await fs.writeFile(file, `${text}\r\n`);
  await fs.utimes(file, mtime / 1000, mtime / 1000);
  return file;
}
