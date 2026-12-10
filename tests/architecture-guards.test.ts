import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { projectId, repositoryRoot } from "../src/project.js";
import { MemoryHistory } from "../src/store/memory-history.js";
import { SCHEMA_SQL } from "../src/store/schema.js";
import { TopicStore } from "../src/store/topic-store.js";
import { registerMemoryTools } from "../src/tools/topic-tools.js";
import { rmTestDir } from "./helpers/cleanup.js";
import { dreamFixture } from "./helpers/dream-fixtures.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

async function walkFiles(dir: string, ext: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await walkFiles(full, ext));
    else if (entry.isFile() && entry.name.endsWith(ext)) files.push(full);
  }
  return files;
}

test("architecture guard: SQLite schema indexes sessions only and never stores topic or standing tables", () => {
  const tables = [...SCHEMA_SQL.matchAll(/CREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z0-9_]+)/gi)]
    .map(match => match[1].toLowerCase())
    .sort();
  assert.deepEqual(tables, [
    "extension_metadata",
    "message_fts",
    "messages",
    "session_files",
    "sessions",
  ]);
});

test("architecture guard: STANDING.md is read-only to model tools and excluded from background Auto-Dream", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-arch-guard-"));
  t.after(() => rmTestDir(root));
  const globalDir = path.join(root, "global");
  await fs.mkdir(globalDir, { recursive: true });
  const standingFile = path.join(globalDir, "STANDING.md");
  const original = "- Keep this standing rule untouched.\n";
  await fs.writeFile(standingFile, original, "utf8");

  const tools = new Map<string, { execute: (id: string, args: unknown, signal: AbortSignal | undefined, update: unknown, ctx: ExtensionContext) => Promise<unknown> }>();
  const pi = {
    registerTool(tool: { name: string; execute: (id: string, args: unknown, signal: AbortSignal | undefined, update: unknown, ctx: ExtensionContext) => Promise<unknown> }) {
      tools.set(tool.name, tool);
    },
  } as unknown as ExtensionAPI;

  registerMemoryTools(pi, new TopicStore(globalDir), () => undefined);
  const ctx = { cwd: root } as ExtensionContext;

  for (const traversal of ["../STANDING", "../STANDING.md", "..\\STANDING.md"]) {
    await assert.rejects(
      () => tools.get("memory_write")!.execute("1", { scope: "global", topic: traversal, summary: "Try", content: "Overwrite" }, undefined, undefined, ctx),
      /ASCII kebab-case/,
    );
    await assert.rejects(
      () => tools.get("memory_patch")!.execute("2", { scope: "global", topic: traversal, old_text: "Keep", new_text: "Hack" }, undefined, undefined, ctx),
      /ASCII kebab-case/,
    );
    await assert.rejects(
      () => tools.get("memory_delete")!.execute("3", { scope: "global", topic: traversal }, undefined, undefined, ctx),
      /ASCII kebab-case/,
    );
  }
  await tools.get("memory_write")!.execute("4", { scope: "global", topic: "STANDING", summary: "Topic named standing", content: "Stored under topics/ only." }, undefined, undefined, ctx);
  assert.equal(await fs.readFile(standingFile, "utf8"), original);

  // Static guard: tools never import StandingInstructions; Auto-Dream explicitly omits STANDING.md.
  for (const file of await walkFiles(path.join(REPO_ROOT, "src", "tools"), ".ts")) {
    const source = await fs.readFile(file, "utf8");
    assert.doesNotMatch(source, /StandingInstructions|standing-instructions/, `${path.relative(REPO_ROOT, file)} must not mutate STANDING.md`);
  }
  const autoDreamSource = await fs.readFile(path.join(REPO_ROOT, "src", "handlers", "auto-dream.ts"), "utf8");
  assert.doesNotMatch(autoDreamSource, /StandingInstructions|standing-instructions/);
  assert.doesNotMatch(autoDreamSource, /SkillStore|skill-store|checkSkillRefs/);
  assert.match(autoDreamSource, /includeStanding:\s*false/);

  const skillLearnSource = await fs.readFile(path.join(REPO_ROOT, "src", "handlers", "skill-learn.ts"), "utf8");
  assert.doesNotMatch(skillLearnSource, /StandingInstructions|standing-instructions/);
});

test("architecture guard: non-Git directories still support ordinary project Markdown memory", async t => {
  const { cwd, dataRoot } = await dreamFixture(t);
  assert.equal(repositoryRoot(cwd), undefined);
  const project = projectId(cwd);
  assert.ok(project);
  const store = new TopicStore(path.join(dataRoot, "projects", project), new MemoryHistory(dataRoot));
  await store.create("build", "Local build guide", "Run npm run build.");
  assert.match(await store.read("build"), /Run npm run build\./);
  await assert.rejects(fs.access(path.join(dataRoot, ".git")), { code: "ENOENT" });
});

test("architecture guard: automated tests never reference real ~/.pi/agent user data", async () => {
  const testFiles = await walkFiles(path.join(REPO_ROOT, "tests"), ".ts");
  const selfFile = path.resolve(import.meta.filename);
  const forbidden = /homedir\(\)[^\n]*(?:["']\.pi["']|["']\.pi[/\\]agent["'])|["']~[/\\]\.pi[/\\]agent["']/;
  for (const file of testFiles) {
    if (path.resolve(file) === selfFile) continue;
    const source = await fs.readFile(file, "utf8");
    assert.doesNotMatch(source, forbidden, `${path.relative(REPO_ROOT, file)} must use isolated temp dirs, never real ~/.pi/agent`);
  }
});

test("architecture guard: handlers and tools delegate memory-repo HEAD checks to MemoryHistory", async () => {
  for (const dir of ["handlers", "tools"]) {
    for (const file of await walkFiles(path.join(REPO_ROOT, "src", dir), ".ts")) {
      const source = await fs.readFile(file, "utf8");
      assert.doesNotMatch(source, /rev-parse/, `${path.relative(REPO_ROOT, file)} must use MemoryHistory instead of ad-hoc git rev-parse`);
    }
  }
});

test("architecture guard: AGENTS.md stays concise and pruned stale agent docs do not return", async () => {
  const agents = await fs.readFile(path.join(REPO_ROOT, "AGENTS.md"), "utf8");
  assert.ok(Buffer.byteLength(agents, "utf8") <= 1000, "AGENTS.md exceeded 1000-byte context budget; encode new rules as tests/lints instead");
  for (const stale of [".claude/agents/semble-search.md", ".ralph", "docs/ROADMAP.md"]) {
    await assert.rejects(() => fs.access(path.join(REPO_ROOT, stale)), `Stale agent doc returned: ${stale}`);
  }
});
