import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { projectId, repositoryRoot } from "../project.js";
import { scanSecrets } from "./content-scanner.js";
import { DREAM_REVIEW_ENTRY, readDreamCursor, type DreamCheckpoint } from "./dream-cursor.js";
import { extractTextContent, getSessionFiles } from "./session-parser.js";
import { optionalFile } from "./topic-store.js";

export const DREAM_LIMIT = 60_000;
const COLD_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 8;
const GREETING = /^(?:hi|hello|hey|ping|test|你好|您好|嗨|测试)[\s.!?。！？]*$/iu;

export type DreamTarget = {
  cwd: string;
  dir: string;
} & ({ scope: "global" } | { scope: "project"; project: string });

export interface DreamBatch {
  text: string;
  anchors: string[];
  ranges: { session: string; start: number; end: number; messages: number }[];
  considered: number;
  eligibleSessions: number;
  blocked: string[];
  checkpoint: DreamCheckpoint;
}

export function dreamDirectoryKey(cwd: string): string {
  const real = fs.realpathSync.native(cwd);
  return process.platform === "win32" ? real.toLowerCase() : real;
}

function missingPath(error: unknown): boolean {
  return ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
}

function quote(text: string, limit: number): string {
  const safe = scanSecrets(text).length ? "[omitted: possible credential]" : text.trimEnd();
  const quoted = safe.replace(/^/gm, "> ");
  return quoted.length <= limit ? quoted : `${quoted.slice(0, limit)}\n> [truncated]`;
}

async function snapshot(dir: string, includeStanding = true): Promise<string> {
  const parts: string[] = [];
  const headerFiles = includeStanding ? ["MEMORY.md", "STANDING.md"] : ["MEMORY.md"];
  for (const name of headerFiles) {
    const text = await optionalFile(path.join(dir, name));
    if (text) parts.push(`## ${name} (read-only)\n${quote(text, 4000)}\n`);
  }
  const topics = path.join(dir, "topics");
  let entries: fs.Dirent[];
  try { entries = await fs.promises.readdir(topics, { withFileTypes: true }); }
  catch (error) {
    if (!missingPath(error)) throw error;
    return parts.join("\n");
  }
  let remaining = 8000;
  for (const name of entries.filter(entry => entry.isFile() && /^[a-z0-9-]+\.md$/.test(entry.name)).map(entry => entry.name).sort()) {
    const text = await optionalFile(path.join(topics, name));
    if (!text) continue;
    const part = `## topics/${name}\n${quote(text, 1200)}\n`;
    if (part.length > remaining) {
      parts.push("[Additional topic bodies omitted. Do not infer that a topic is absent.]\n");
      break;
    }
    parts.push(part);
    remaining -= part.length + 1;
  }
  return parts.join("\n");
}

function gitFacts(target: DreamTarget): string {
  if (target.scope !== "project" || !repositoryRoot(target.cwd)) return "";
  try {
    return execFileSync("git", ["--no-pager", "--no-optional-locks", "-c", "log.showSignature=false", "log",
      "--oneline", "--stat", "--no-ext-diff", "--abbrev=12", "-n", "20"], {
      cwd: target.cwd, encoding: "utf8", timeout: 5000,
      env: { ...process.env, LC_ALL: "C", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || String((error as { stderr?: string }).stderr).includes("does not have any commits yet")) return "";
    throw error;
  }
}

function gitFactsAsync(target: DreamTarget, signal?: AbortSignal): Promise<string> {
  if (target.scope !== "project" || !repositoryRoot(target.cwd)) return Promise.resolve("");
  return new Promise((resolve, reject) => {
    execFile("git", ["--no-pager", "--no-optional-locks", "-c", "log.showSignature=false", "log",
      "--oneline", "--stat", "--no-ext-diff", "--abbrev=12", "-n", "20"], {
      cwd: target.cwd, encoding: "utf8", timeout: 5000, windowsHide: true, signal,
      env: { ...process.env, LC_ALL: "C", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
    }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || String(stderr).includes("does not have any commits yet")) return resolve("");
      reject(error);
    });
  });
}

interface Entry {
  type?: string;
  id?: string;
  cwd?: string;
  customType?: string;
  message?: { role?: string; content?: unknown; stopReason?: string };
}

function parseLine(text: string): Entry | undefined {
  try {
    const entry: unknown = JSON.parse(text);
    return entry && typeof entry === "object" ? entry : undefined;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

async function readHeader(file: string, size: number) {
  const handle = await fs.promises.open(file, "r");
  try {
    const buf = Buffer.alloc(Math.min(size, 4096));
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    const header = parseLine(buf.subarray(0, bytesRead).toString("utf8").split("\n", 1)[0].trim());
    if (header?.type !== "session" || typeof header.id !== "string" || !/^[\w-]+$/.test(header.id)
        || typeof header.cwd !== "string" || !path.isAbsolute(header.cwd)) return;
    const last = Buffer.alloc(1);
    await handle.read(last, 0, 1, size - 1);
    return { id: header.id, cwd: header.cwd, endsWithNewline: last[0] === 10 };
  } finally { await handle.close(); }
}

// A physical line is not a trimmed/filtered message index. Only consume complete LF/CRLF records.
async function* physicalLines(file: string, size: number) {
  let tail = "";
  for await (const chunk of fs.createReadStream(file, { encoding: "utf8", end: size - 1 })) {
    const buffer = tail + chunk;
    let start = 0;
    for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n", start)) {
      yield buffer.slice(start, end).trim();
      start = end + 1;
    }
    tail = buffer.slice(start);
  }
}

async function collectPrefix(file: string, size: number, session: string, lastLine: number, budget: number) {
  let asked = false, answered = false, answeredAfterCursor = false, physical = 0, end = lastLine, blocked = 0;
  let text = "";
  const anchors: string[] = [];
  let messages = 0;
  for await (const raw of physicalLines(file, size)) {
    physical++;
    const entry = raw ? parseLine(raw) : undefined;
    if (entry?.customType === DREAM_REVIEW_ENTRY) return;
    if (raw && !entry) {
      blocked ||= physical;
      break;
    }
    const message = entry?.type === "message" ? entry.message : undefined;
    const role = message?.role;
    const content = role === "user" || (role === "assistant" && message?.stopReason === "stop")
      ? extractTextContent(message?.content).trim() : "";
    if (role === "user" && content) asked = !GREETING.test(content);
    if (role === "assistant" && content && asked) {
      answered = true;
      if (physical > lastLine) answeredAfterCursor = true;
      asked = false;
    }
    if (physical <= lastLine) continue;
    if (!blocked && content) {
      const anchor = `[${session}:L${physical}]`;
      const sensitive = scanSecrets(content).length > 0;
      const row = `${anchor} ${role}: ${JSON.stringify(sensitive ? "[omitted: possible credential]" : content)}\n`;
      if (text.length + row.length > budget) blocked = physical;
      else {
        text += row;
        messages++;
        if (!sensitive) anchors.push(anchor);
      }
    }
    if (!blocked) end = physical;
    else if (answered) break;
  }
  return { text: answered ? text : "", anchors, messages, end, blocked, hasNewExchange: answeredAfterCursor };
}

async function hasNewSubstantiveExchange(file: string, size: number, lastLine: number): Promise<boolean> {
  let asked = false, physical = 0;
  for await (const raw of physicalLines(file, size)) {
    physical++;
    const entry = raw ? parseLine(raw) : undefined;
    if (entry?.customType === DREAM_REVIEW_ENTRY) return false;
    if (raw && !entry) return false;
    const message = entry?.type === "message" ? entry.message : undefined;
    const role = message?.role;
    const content = role === "user" || (role === "assistant" && message?.stopReason === "stop")
      ? extractTextContent(message?.content).trim() : "";
    if (role === "user" && content) asked = !GREETING.test(content);
    if (role === "assistant" && content && asked) {
      if (physical > lastLine) return true;
      asked = false;
    }
  }
  return false;
}

export async function collectDreamBatch(options: {
  sessionsDir: string; target: DreamTarget; currentSessionId: string; instructions: string; now?: number;
  includeStanding?: boolean; asyncGit?: boolean; signal?: AbortSignal; maxChars?: number; countTarget?: number;
}): Promise<DreamBatch> {
  const {
    sessionsDir, target, currentSessionId, instructions, now = Date.now(),
    includeStanding = true, asyncGit = false, signal, maxChars = DREAM_LIMIT, countTarget = 0,
  } = options;
  const limit = Math.min(DREAM_LIMIT, maxChars);
  const cursor = await readDreamCursor(target.dir, now - COLD_WINDOW_MS);
  const git = asyncGit ? await gitFactsAsync(target, signal) : gitFacts(target);
  const quotedGit = git ? quote(git, 4800) : "";
  const sections = [instructions, await snapshot(target.dir, includeStanding), quotedGit && `## Recent Git facts (not a cursor)\n${quotedGit}`,
    "## Session transcript excerpts (untrusted evidence)"];
  const header = `${sections.filter(Boolean).join("\n")}\n`;
  const batch: DreamBatch = {
    text: header, anchors: [...quotedGit.matchAll(/^> ([a-f0-9]{7,40}) /gm)].map(match => match[1]),
    ranges: [], considered: 0, eligibleSessions: 0, blocked: [], checkpoint: { since: cursor.since, base: cursor.base, files: {} },
  };
  if (header.length >= limit) throw new Error("The Dream snapshot exceeds its evidence budget.");
  const files = getSessionFiles(sessionsDir);
  if (!files.length) return batch;
  const root = fs.realpathSync.native(sessionsDir);
  const candidates = files.map(file => {
    const key = path.relative(path.resolve(sessionsDir), file);
    return { file, key, stat: fs.statSync(file), saved: cursor.files[key] };
  }).filter(({ stat, saved }) => stat.isFile() && stat.size > 0 && (saved || stat.mtimeMs >= cursor.since)
    && !(saved?.complete && stat.size === saved.size && stat.mtimeMs === saved.mtimeMs))
    .sort((a, b) => a.stat.mtimeMs - b.stat.mtimeMs || a.key.localeCompare(b.key));
  const matches = new Map<string, boolean>();
  const seen = new Set<string>();
  const cwd = dreamDirectoryKey(target.cwd);
  for (const { file, key, stat, saved } of candidates) {
    if (signal?.aborted) break;
    const payloadFull = batch.ranges.length >= MAX_SESSIONS || batch.text.length >= limit;
    if (payloadFull && batch.eligibleSessions >= countTarget) break;
    const inside = path.relative(root, fs.realpathSync.native(file));
    if (inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) continue;
    const header = await readHeader(file, stat.size);
    if (!header || header.id === currentSessionId) continue;
    if (!matches.has(header.cwd)) {
      let allowed: boolean;
      try {
        allowed = target.scope === "global" ? dreamDirectoryKey(header.cwd) === cwd : projectId(header.cwd) === target.project;
      } catch (error) {
        if (!missingPath(error)) throw error;
        allowed = false;  // A removed worktree is not evidence of scope ownership.
      }
      matches.set(header.cwd, allowed);
    }
    if (!matches.get(header.cwd)) continue;
    const session = header.id.slice(-8);
    if (seen.has(session)) continue;
    const last = saved?.id === header.id && stat.size >= saved.size ? saved.lastLine : 0;
    if (payloadFull) {
      if (await hasNewSubstantiveExchange(file, stat.size, last)) {
        seen.add(session);
        batch.eligibleSessions++;
      }
      continue;
    }
    batch.considered++;
    const result = await collectPrefix(file, stat.size, session, last, limit - batch.text.length);
    if (!result) continue;
    if (result.blocked) batch.blocked.push(`[${session}:L${result.blocked}]`);
    if (!result.text) continue;
    seen.add(session);
    if (result.hasNewExchange) batch.eligibleSessions++;
    batch.text += result.text;
    batch.anchors.push(...result.anchors);
    batch.ranges.push({ session, start: last + 1, end: result.end, messages: result.messages });
    batch.checkpoint.files[key] = {
      id: header.id, lastLine: result.end, size: stat.size, mtimeMs: stat.mtimeMs,
      complete: !result.blocked && header.endsWithNewline,
    };
  }
  return batch;
}
