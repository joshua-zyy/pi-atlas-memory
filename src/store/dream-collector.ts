import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { projectId, repositoryRoot } from "../project.js";
import { scanSecrets } from "./content-scanner.js";
import { DREAM_REVIEW_ENTRY, readDreamCursor, type DreamCheckpoint } from "./dream-cursor.js";
import { gitEnvironment } from "./local-git.js";
import { extractTextContent, getSessionFiles } from "./session-parser.js";
import { optionalFile } from "./topic-store.js";

export const DREAM_LIMIT = 60_000;
const COLD_WINDOW_MS = 14 * 86_400_000;
const GREETING = /^(?:hi|hello|hey|ping|test|你好|您好|嗨|测试)[\s.!?。！？]*$/iu;
const GIT_LOG_ARGS = ["--no-pager", "-c", "log.showSignature=false", "log", "--oneline", "--stat", "--no-ext-diff", "--abbrev=12", "-n", "20"];

export type DreamTarget = { cwd: string; dir: string } & ({ scope: "global" } | { scope: "project"; project: string });
export interface DreamBatch {
  text: string;
  anchors: string[];
  completeTopics: string[];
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

const missingPath = (err: unknown) => ["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "");

function quote(text: string, limit: number): string {
  const safe = scanSecrets(text).length ? "[omitted: possible credential]" : text.trimEnd();
  const quoted = safe.replace(/^/gm, "> ");
  return quoted.length <= limit ? quoted : `${quoted.slice(0, limit)}\n> [truncated]`;
}

async function snapshot(dir: string, includeStanding = true): Promise<{ text: string; completeTopics: string[] }> {
  const parts: string[] = [];
  const completeTopics: string[] = [];
  for (const name of includeStanding ? ["MEMORY.md", "STANDING.md"] : ["MEMORY.md"]) {
    const text = await optionalFile(path.join(dir, name));
    if (text) parts.push(`## ${name} (read-only)\n${quote(text, 4000)}\n`);
  }
  const topics = path.join(dir, "topics");
  let entries: fs.Dirent[];
  try { entries = await fs.promises.readdir(topics, { withFileTypes: true }); }
  catch (err) { if (!missingPath(err)) throw err; return { text: parts.join("\n"), completeTopics }; }

  let remaining = 8000;
  for (const name of entries.filter((e) => e.isFile() && /^[a-z0-9-]+\.md$/.test(e.name)).map((e) => e.name).sort()) {
    const text = await optionalFile(path.join(topics, name));
    if (!text) continue;
    const quoted = quote(text, 1200);
    const part = `## topics/${name}\n${quoted}\n`;
    if (part.length > remaining) { parts.push("[Additional topic bodies omitted. Do not infer that a topic is absent.]\n"); break; }
    parts.push(part);
    if (!quoted.endsWith("\n> [truncated]") && !quoted.includes("[omitted: possible credential]")) completeTopics.push(name.slice(0, -3));
    remaining -= part.length + 1;
  }
  return { text: parts.join("\n"), completeTopics };
}

function gitFacts(target: DreamTarget, asyncMode: boolean, signal?: AbortSignal): Promise<string> {
  if (target.scope !== "project" || !repositoryRoot(target.cwd)) return Promise.resolve("");
  const ignore = (err: unknown, stderr?: string) => (err as NodeJS.ErrnoException).code === "ENOENT" || String(stderr ?? (err as { stderr?: string }).stderr).includes("does not have any commits yet");
  const env = gitEnvironment();
  if (!asyncMode) {
    try { return Promise.resolve(execFileSync("git", GIT_LOG_ARGS, { cwd: target.cwd, encoding: "utf8", timeout: 5000, windowsHide: true, env, stdio: ["ignore", "pipe", "pipe"] })); }
    catch (err) { if (ignore(err)) return Promise.resolve(""); throw err; }
  }
  return new Promise((resolve, reject) => {
    execFile("git", GIT_LOG_ARGS, { cwd: target.cwd, encoding: "utf8", timeout: 5000, windowsHide: true, signal, env }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      if (ignore(err, stderr)) return resolve("");
      reject(err);
    });
  });
}

interface Entry { type?: string; id?: string; cwd?: string; customType?: string; message?: { role?: string; content?: unknown; stopReason?: string }; }

function parseLine(text: string): Entry | undefined {
  try { const e: unknown = JSON.parse(text); return e && typeof e === "object" ? e : undefined; }
  catch (err) { if (!(err instanceof SyntaxError)) throw err; }
}

async function readHeader(file: string, size: number) {
  const handle = await fs.promises.open(file, "r");
  try {
    const buf = Buffer.alloc(Math.min(size, 4096));
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    const header = parseLine(buf.subarray(0, bytesRead).toString("utf8").split("\n", 1)[0].trim());
    if (header?.type !== "session" || typeof header.id !== "string" || !/^[\w-]+$/.test(header.id) || typeof header.cwd !== "string" || !path.isAbsolute(header.cwd)) return;
    const last = Buffer.alloc(1);
    await handle.read(last, 0, 1, size - 1);
    return { id: header.id, cwd: header.cwd, endsWithNewline: last[0] === 10 };
  } finally { await handle.close(); }
}

async function* physicalLines(file: string, size: number) {
  let tail = "";
  for await (const chunk of fs.createReadStream(file, { encoding: "utf8", end: size - 1 })) {
    const buf = tail + chunk;
    let start = 0;
    for (let end = buf.indexOf("\n"); end >= 0; end = buf.indexOf("\n", start)) { yield buf.slice(start, end).trim(); start = end + 1; }
    tail = buf.slice(start);
  }
}

async function scanPrefix(file: string, size: number, session: string, lastLine: number, budget: number, probeOnly = false) {
  let asked = false, answered = false, answeredAfter = false, physical = 0, end = lastLine, blocked = 0, text = "", messages = 0;
  const anchors: string[] = [];
  for await (const raw of physicalLines(file, size)) {
    physical++;
    const entry = raw ? parseLine(raw) : undefined;
    if (entry?.customType === DREAM_REVIEW_ENTRY) return undefined;
    if (raw && !entry) { if (probeOnly) return undefined; blocked ||= physical; break; }
    const msg = entry?.type === "message" ? entry.message : undefined;
    const role = msg?.role;
    const content = role === "user" || (role === "assistant" && msg?.stopReason === "stop") ? extractTextContent(msg?.content).trim() : "";
    if (role === "user" && content) asked = !GREETING.test(content);
    if (role === "assistant" && content && asked) {
      answered = true;
      if (physical > lastLine) { answeredAfter = true; if (probeOnly) return { text: "", anchors, messages: 0, end, blocked: 0, hasNewExchange: true }; }
      asked = false;
    }
    if (probeOnly || physical <= lastLine) continue;
    if (!blocked && content) {
      const anchor = `[${session}:L${physical}]`;
      const sensitive = scanSecrets(content).length > 0;
      const row = `${anchor} ${role}: ${JSON.stringify(sensitive ? "[omitted: possible credential]" : content)}\n`;
      if (text.length + row.length > budget) blocked = physical;
      else { text += row; messages++; if (!sensitive) anchors.push(anchor); }
    }
    if (!blocked) end = physical;
    else if (answeredAfter) break;
  }
  return { text: answered ? text : "", anchors, messages, end, blocked, hasNewExchange: answeredAfter };
}

export async function collectDreamBatch(options: {
  sessionsDir: string; target: DreamTarget; currentSessionId: string; instructions: string; now?: number;
  includeStanding?: boolean; asyncGit?: boolean; signal?: AbortSignal; maxChars?: number; countTarget?: number;
  extraSections?: string[];
}): Promise<DreamBatch> {
  const { sessionsDir, target, currentSessionId, instructions, now = Date.now(), includeStanding = true, asyncGit = false, signal, maxChars = DREAM_LIMIT, countTarget = 0, extraSections = [] } = options;
  const limit = Math.min(DREAM_LIMIT, maxChars);
  const cursor = await readDreamCursor(target.dir, now - COLD_WINDOW_MS);
  const git = await gitFacts(target, asyncGit, signal);
  const quotedGit = git ? quote(git, 4800) : "";
  const snap = await snapshot(target.dir, includeStanding);
  const header = `${[instructions, snap.text, ...extraSections, quotedGit && `## Recent Git facts (not a cursor)\n${quotedGit}`, "## Session transcript excerpts (untrusted evidence)"].filter(Boolean).join("\n")}\n`;
  const batch: DreamBatch = {
    text: header, anchors: [...quotedGit.matchAll(/^> ([a-f0-9]{7,40}) /gm)].map((m) => m[1]),
    completeTopics: snap.completeTopics,
    ranges: [], considered: 0, eligibleSessions: 0, blocked: [], checkpoint: { since: cursor.since, base: cursor.base, files: {} },
  };
  if (header.length >= limit) throw new Error("The Dream snapshot exceeds its evidence budget.");
  const files = getSessionFiles(sessionsDir);
  if (!files.length) return batch;

  const root = fs.realpathSync.native(sessionsDir);
  const candidates = files.map((file) => {
    const key = path.relative(path.resolve(sessionsDir), file);
    return { file, key, stat: fs.statSync(file), saved: cursor.files[key] };
  }).filter(({ stat, saved }) => stat.isFile() && stat.size > 0 && (saved || stat.mtimeMs >= cursor.since) && !(saved?.complete && stat.size === saved.size && stat.mtimeMs === saved.mtimeMs))
    .sort((a, b) => a.stat.mtimeMs - b.stat.mtimeMs || a.key.localeCompare(b.key));

  const matches = new Map<string, boolean>(), seen = new Set<string>(), cwd = dreamDirectoryKey(target.cwd);
  for (const { file, key, stat, saved } of candidates) {
    if (signal?.aborted) break;
    const payloadFull = batch.ranges.length >= 8 || batch.text.length >= limit;
    if (payloadFull && batch.eligibleSessions >= countTarget) break;
    const inside = path.relative(root, fs.realpathSync.native(file));
    if (inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) continue;
    const h = await readHeader(file, stat.size);
    if (!h || h.id === currentSessionId) continue;
    if (!matches.has(h.cwd)) {
      let allowed = false;
      try { allowed = target.scope === "global" ? dreamDirectoryKey(h.cwd) === cwd : projectId(h.cwd) === target.project; }
      catch (err) { if (!missingPath(err)) throw err; }
      matches.set(h.cwd, allowed);
    }
    if (!matches.get(h.cwd)) continue;
    const session = h.id.slice(-8);
    if (seen.has(session)) continue;
    const last = saved?.id === h.id && stat.size >= saved.size ? saved.lastLine : 0;
    if (!payloadFull) batch.considered++;
    const res = await scanPrefix(file, stat.size, session, last, limit - batch.text.length, payloadFull);
    if (!res) continue;
    if (res.hasNewExchange || res.text) seen.add(session);
    if (res.hasNewExchange) batch.eligibleSessions++;
    if (res.blocked) batch.blocked.push(`[${session}:L${res.blocked}]`);
    if (!res.text) continue;
    batch.text += res.text;
    batch.anchors.push(...res.anchors);
    batch.ranges.push({ session, start: last + 1, end: res.end, messages: res.messages });
    batch.checkpoint.files[key] = { id: h.id, lastLine: res.end, size: stat.size, mtimeMs: stat.mtimeMs, complete: !res.blocked && h.endsWithNewline };
  }
  return batch;
}
