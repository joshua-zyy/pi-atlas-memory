import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { registerMemoryHistoryCommands } from "../src/handlers/memory-history.js";
import { registerStandingPinCommand } from "../src/handlers/standing-pin.js";
import { projectId } from "../src/project.js";
import { collectDreamBatch } from "../src/store/dream-collector.js";
import { markDreamCheckpoint, readDreamCursor } from "../src/store/dream-cursor.js";
import { git } from "../src/store/local-git.js";
import { MemoryHistory } from "../src/store/memory-history.js";
import { StandingInstructions } from "../src/store/standing-instructions.js";
import { TopicStore } from "../src/store/topic-store.js";
import { assistant, dreamFixture, NOW, session, user } from "./helpers/dream-fixtures.js";

const head = async (history: MemoryHistory) => (await history.list()).split("\t")[0];
const memoryGit = async (cwd: string, ...args: string[]) => (await git(args, { cwd, isolated: true })).stdout.toString();

function barrier() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function commands(history: MemoryHistory, confirm: () => boolean = () => true) {
  const handlers = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>();
  const notes: string[] = [];
  registerMemoryHistoryCommands({ registerCommand: (name, command) => handlers.set(name, command.handler) }, history);
  const ctx = { hasUI: true, ui: { confirm: async () => confirm(), notify: (text: string) => notes.push(text) } };
  return { run: (name: string, args: string) => handlers.get(name)!(args, ctx as unknown as ExtensionCommandContext), notes };
}

test("explicit confirmation records only the pre-existing source files; every writer makes a focused commit", async t => {
  const f = await dreamFixture(t);
  const h = new MemoryHistory(f.dataRoot);
  const global = new TopicStore(path.join(f.dataRoot, "global"), h);
  const projectDir = path.join(f.dataRoot, "projects", "fixture-a");
  const project = new TopicStore(projectDir, h);
  const pins = new StandingInstructions(global.standingFile, undefined, undefined, h);
  await global.create("one", "One", "First");
  await project.create("two", "Two", "Second");
  await fs.writeFile(path.join(f.dataRoot, "sessions.db-wal"), "isolated fixture");
  await fs.writeFile(path.join(f.dataRoot, "config.json"), "{}");
  await fs.writeFile(path.join(projectDir, "topics", "scratch.tmp"), "not a topic");
  const no = commands(h, () => false);
  await no.run("memory-history", "init");
  await assert.rejects(fs.access(path.join(f.dataRoot, ".git")), { code: "ENOENT" });
  const yes = commands(h);
  await yes.run("memory-history", "init");
  assert.match(yes.notes.at(-1)!, /initial baseline is saved/);
  assert.equal(await memoryGit(f.dataRoot, "remote"), "");
  assert.deepEqual((await memoryGit(f.dataRoot, "ls-files")).trim().split("\n"), ["global/topics/one.md", "projects/fixture-a/topics/two.md"]);
  await global.patch("one", "First", "Edited");
  assert.match(await h.list(), /memory: patch global\/topics\/one.md/);
  assert.equal((await pins.add("Use the documented build steps")).success, true);
  assert.match(await h.list(), /memory: pin global\/STANDING.md/);
  await h.undoWithDetails(await head(h));
  let pinCommand!: Parameters<ExtensionAPI["registerCommand"]>[1]["handler"];
  registerStandingPinCommand({ registerCommand: (_name, command) => { pinCommand = command.handler; } }, pins, () => undefined);
  const listed: string[] = [];
  await pinCommand("list", { ui: { notify: (text: string) => listed.push(text) } } as unknown as ExtensionCommandContext);
  assert.match(listed[0], /none pinned/);
  const checkpoint = await readDreamCursor(projectDir, NOW);
  checkpoint.files["one.jsonl"] = { id: "one", lastLine: 3, size: 200, mtimeMs: NOW, complete: true };
  await markDreamCheckpoint(projectDir, checkpoint, h);
  const cursorCommit = await head(h);
  await assert.rejects(h.undoWithDetails(cursorCommit), /not rewound/);
  await project.delete("two");
  const deletion = await head(h);
  await yes.run("memory-undo", "--list");
  assert.match(yes.notes.at(-1)!, new RegExp(`${deletion}\\t\\d{4}-.*memory: delete projects/fixture-a/topics/two.md`));
  await yes.run("memory-undo", deletion.slice(0, 10));
  assert.match(yes.notes.at(-1)!, /Undid memory commit/);
  assert.match(await fs.readFile(path.join(projectDir, "MEMORY.md"), "utf8"), /two\.md/);
  await assert.rejects(h.undoWithDetails(deletion), /already been undone/);
  await assert.rejects(h.undoWithDetails(await head(h)), /previous undo commits/);
  assert.equal((await readDreamCursor(projectDir, NOW)).files["one.jsonl"].lastLine, 3);
  assert.equal(await memoryGit(f.dataRoot, "status", "--porcelain"), "");
});

test("dirty worktrees and conflicting inverse patches do not overwrite memory or stage changes", async t => {
  const f = await dreamFixture(t);
  const h = new MemoryHistory(f.dataRoot);
  const store = new TopicStore(path.join(f.dataRoot, "global"), h);
  const file = path.join(f.dataRoot, "global", "topics", "one.md");
  await h.init();
  await store.create("one", "One", "First");
  await store.patch("one", "First", "Second");
  const older = await head(h);
  await store.patch("one", "Second", "Third");
  const newest = await head(h);
  const saved = await fs.readFile(file, "utf8");
  await fs.writeFile(file, `${saved}\nHand edit`);
  await assert.rejects(h.undoWithDetails(newest), /uncommitted changes/);
  await assert.rejects(store.create("another", "Another", "Not saved"), /uncommitted changes/);
  assert.match(await fs.readFile(file, "utf8"), /Hand edit/);
  await fs.writeFile(file, saved);
  await assert.rejects(h.undoWithDetails(older), /conflicts.*nothing was changed/i);
  assert.equal(await fs.readFile(file, "utf8"), saved);
  assert.equal(await memoryGit(f.dataRoot, "status", "--porcelain"), "");
  assert.equal(await head(h), newest);
  await h.undoWithDetails(newest);
  await h.undoWithDetails(older);
  assert.match(await store.read("one"), /First$/);
});

test("a failed commit reports the written file and does not let the next write absorb it", async t => {
  const f = await dreamFixture(t);
  const h = new MemoryHistory(f.dataRoot);
  const store = new TopicStore(path.join(f.dataRoot, "global"), h);
  await h.init();
  const before = await head(h);
  await memoryGit(f.dataRoot, "config", "--local", "user.name", "");
  await assert.rejects(store.create("one", "One", "Changes survive the failed commit"), /written but not recorded in history/);
  assert.match(await store.read("one"), /Changes survive/);
  assert.equal(await head(h), before);
  await memoryGit(f.dataRoot, "config", "--local", "user.name", "Pi Atlas Memory");
  await assert.rejects(store.create("two", "Two", "Must not absorb staged residue"), /uncommitted changes/);
  await assert.rejects(store.read("two"), /not found/);
  assert.equal(await head(h), before);
});

test("undo of a mixed commit restores its topic and keeps the newer Dream cursor byte-for-byte", async t => {
  const f = await dreamFixture(t);
  const dir = path.join(f.dataRoot, "global");
  const h = new MemoryHistory(f.dataRoot);
  const loose = new TopicStore(dir);
  await loose.create("one", "Original", "First");
  await h.init();
  await loose.patch("one", "First", "Next", "Updated");
  const cursor = path.join(dir, "dream-cursor.json");
  const checkpoint = await readDreamCursor(dir, NOW);
  checkpoint.files["one.jsonl"] = { id: "one", lastLine: 3, size: 200, mtimeMs: NOW, complete: true };
  await markDreamCheckpoint(dir, checkpoint);
  const bytes = await fs.readFile(cursor);
  await memoryGit(f.dataRoot, "add", "--", "global/topics/one.md", "global/dream-cursor.json");
  await memoryGit(f.dataRoot, "commit", "-m", "mixed fixture commit");
  await h.undoWithDetails(await head(h));
  assert.deepEqual(await fs.readFile(cursor), bytes);
  assert.match(await fs.readFile(path.join(dir, "MEMORY.md"), "utf8"), /Original/);
});

test("separate processes writing different scopes serialize their Git changes", async t => {
  const f = await dreamFixture(t);
  const h = new MemoryHistory(f.dataRoot);
  const global = path.join(f.dataRoot, "global");
  const project = path.join(f.dataRoot, "projects", "parallel-test");
  await h.init();
  const entered = barrier();
  const resume = barrier();
  const first = h.mutate(path.join(global, "topics", "first.md"), "write", async () => {
    await new TopicStore(global).create("first", "First", "First process");
    entered.resolve();
    await resume.promise;
  });
  void first.catch(entered.reject);
  await entered.promise;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { MemoryHistory } from './src/store/memory-history.ts';
    import { TopicStore } from './src/store/topic-store.ts';
    console.log('attempting');
    await new TopicStore(process.argv[2], new MemoryHistory(process.argv[1])).create('second','Second','Other process');
  `, f.dataRoot, project], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const done = once(child, "close");
  let stderr = "";
  child.stderr!.on("data", chunk => { stderr += chunk; });
  try {
    const marker = await Promise.race([once(child.stdout!, "data"), done.then(() => { throw new Error(stderr); })]);
    assert.match(String(marker[0]), /attempting/);
    const waiting = await Promise.race([delay(400, true), done.then(() => false)]);
    assert.equal(waiting, true, stderr);
    await assert.rejects(fs.access(path.join(project, "topics", "second.md")), { code: "ENOENT" });
  } finally {
    resume.resolve();
    await first;
    const [code] = await done;
    assert.equal(code, 0, stderr);
  }
  assert.match(await h.list(), /memory: write projects\/parallel-test\/topics\/second.md\n.*memory: write global\/topics\/first.md/);
  assert.equal(await memoryGit(f.dataRoot, "status", "--porcelain"), "");
});

test("missing Git fails history commands clearly and project Dream still collects session evidence", async t => {
  const f = await dreamFixture(t);
  await memoryGit(f.cwd, "init", "--quiet");
  await session({ ...f, name: "test-abcd1234", entries: [user("What is the verified build command?"), assistant("Use the build script.")] });
  const emptyPath = path.join(f.root, "empty-path");
  await fs.mkdir(emptyPath);
  const prior = Object.entries(process.env).filter(([name]) => /^path$/i.test(name));
  for (const [name] of prior) delete process.env[name];
  process.env.PATH = emptyPath;
  try {
    const h = new MemoryHistory(f.dataRoot);
    const ui = commands(h);
    await ui.run("memory-history", "init --confirm");
    await ui.run("memory-undo", "--list");
    assert.equal(ui.notes.length, 2);
    ui.notes.forEach(note => assert.match(note, /Git is not available on PATH/));
    await assert.rejects(fs.access(f.dataRoot), { code: "ENOENT" });
    const project = projectId(f.cwd)!;
    const batch = await collectDreamBatch({ ...f, target: { scope: "project", cwd: f.cwd, project, dir: path.join(f.dataRoot, "projects", project) }, currentSessionId: "review", now: NOW, instructions: "Review." });
    assert.deepEqual(batch.anchors, ["[abcd1234:L2]", "[abcd1234:L3]"]);
    assert.doesNotMatch(batch.text, /Recent Git facts/);
    await new TopicStore(path.join(f.dataRoot, "global"), h).create("local", "Local", "Plain Markdown still works.");
  } finally {
    delete process.env.PATH;
    for (const [name, value] of prior) process.env[name] = value;
  }
});
