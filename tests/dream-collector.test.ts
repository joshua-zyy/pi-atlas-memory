import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { projectId } from "../src/project.js";
import { collectDreamBatch, DREAM_LIMIT, type DreamTarget } from "../src/store/dream-collector.js";
import { DREAM_REVIEW_ENTRY, markDreamCheckpoint, readDreamCursor } from "../src/store/dream-cursor.js";
import { git, gitEnvironment } from "../src/store/local-git.js";
import { assistant, DAY, dreamFixture, NOW, session, user } from "./helpers/dream-fixtures.js";

const instructions = "Review the supplied evidence.";
const tool = { type: "message", message: { role: "toolResult", content: "TOOL_PAYLOAD_NOT_EVIDENCE" } };

test("physical prefix uses its frozen end, not EOF or later appends", async t => {
  const f = await dreamFixture(t);
  const project = projectId(f.cwd)!;
  const target: DreamTarget = { cwd: f.cwd, project, scope: "project", dir: path.join(f.dataRoot, "projects", project) };
  const file = await session({ ...f, name: "prefix-aaaabbbb", entries: [null, user(`Question: ${"a".repeat(31_000)}`), tool, assistant("b".repeat(31_000))] });
  const options = { ...f, target, currentSessionId: "review", now: NOW, instructions, maxChars: 5_000 };
  const first = await collectDreamBatch(options);
  assert.ok(first.text.length <= DREAM_LIMIT);
  assert.deepEqual(first.ranges, [{ session: "aaaabbbb", start: 1, end: 4, messages: 1 }]);
  assert.deepEqual(first.anchors, ["[aaaabbbb:L3]"]);
  assert.doesNotMatch(first.text, /TOOL_PAYLOAD_NOT_EVIDENCE|\[aaaabbbb:L5\]/);
  assert.deepEqual((await fs.readdir(f.root)).sort(), ["sessions", "work"]);
  const saved = Object.values(first.checkpoint.files)[0];
  assert.equal(saved.lastLine, 4);
  assert.equal(saved.complete, false);
  await markDreamCheckpoint(target.dir, first.checkpoint);
  const state = await readDreamCursor(target.dir, NOW);
  assert.equal(state.since, NOW - 14 * DAY);
  assert.equal(Object.values(state.files)[0].lastLine, 4);
  const second = await collectDreamBatch({ ...options, now: NOW + 50 * DAY });
  assert.deepEqual(second.ranges.map(range => [range.start, range.end]), [[5, 5]]);
  assert.deepEqual(second.anchors, ["[aaaabbbb:L5]"]);
  await fs.appendFile(file, `${JSON.stringify(user("A later question still needs review."))}\n`);
  await markDreamCheckpoint(target.dir, second.checkpoint);
  await assert.rejects(markDreamCheckpoint(target.dir, second.checkpoint), /cursor changed/);
  const third = await collectDreamBatch({ ...options, now: NOW + 50 * DAY });
  assert.deepEqual(third.anchors, ["[aaaabbbb:L6]"]);
});

test("the cold window uses file activity, and one completed exchange can carry reusable troubleshooting evidence", async t => {
  const f = await dreamFixture(t);
  const target: DreamTarget = { cwd: f.cwd, scope: "global", dir: path.join(f.dataRoot, "global") };
  await session({ ...f, name: "warning-s28aaaaa", started: NOW - 60 * DAY, mtime: NOW - DAY,
    entries: [user("Pi warns about five models at startup. How can I check without calling a model?"), tool,
      assistant("Compare enabledModels and the default model with the available-model catalog. Reproduce with temporary settings.")] });
  await session({ ...f, name: "warning-s35bbbbb", entries: [user("Removing entries from models.json did not clear the warning."),
    assistant("Check the startup selection list and default model separately. Do not start by deleting models.json.")] });
  await session({ ...f, name: "too-old-xxxxxxxx", mtime: NOW - 15 * DAY, entries: [user("Old unrelated question"), assistant("COLD_OUTSIDE")] });
  await session({ ...f, name: "otherdir-yyyyyyyy", cwd: f.root, entries: [user("A different directory"), assistant("PRIVATE_OTHER_SCOPE")] });
  await session({ ...f, name: "dream-zzzzzzzz", entries: [{ type: "custom", customType: DREAM_REVIEW_ENTRY }, user("Propose a rule"), assistant("DREAM_RECURSION")] });
  await session({ ...f, name: "active-tttttttt", entries: [user("Current request"), assistant("CURRENT_NOT_HISTORY")] });
  await session({ ...f, name: "noise-nnnnnnnn", entries: [user("hi!"), assistant("GREETING_ONLY")] });
  await session({ ...f, name: "failed-nnnnffff", entries: [user("An uncompleted request"), assistant("FAILED_NOT_ANSWER", "error")] });
  const options = { ...f, target, currentSessionId: "active-tttttttt", now: NOW, instructions };
  const batch = await collectDreamBatch(options);
  assert.deepEqual(batch.ranges.map(range => range.session), ["s28aaaaa", "s35bbbbb"]);
  assert.deepEqual(batch.anchors, ["[s28aaaaa:L2]", "[s28aaaaa:L4]", "[s35bbbbb:L2]", "[s35bbbbb:L3]"]);
  assert.match(batch.text, /enabledModels.*default model.*available-model catalog/);
  assert.match(batch.text, /Do not start by deleting models\.json/);
  assert.doesNotMatch(batch.text, /COLD_OUTSIDE|PRIVATE_OTHER_SCOPE|DREAM_RECURSION|CURRENT_NOT_HISTORY|GREETING_ONLY|FAILED_NOT_ANSWER|TOOL_PAYLOAD/);
  await markDreamCheckpoint(target.dir, batch.checkpoint);
  assert.deepEqual((await collectDreamBatch(options)).ranges, []);
});

test("project evidence follows canonical Git roots and includes only scoped Git facts", async t => {
  const f = await dreamFixture(t);
  const a = path.join(f.cwd, "one", "app");
  const sub = path.join(a, "sub");
  const b = path.join(f.cwd, "two", "app");
  const linked = path.join(f.cwd, "linked");
  await Promise.all([fs.mkdir(sub, { recursive: true }), fs.mkdir(b, { recursive: true })]);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: gitEnvironment(true), stdio: "pipe", windowsHide: true });
  git(a, "init");
  git(b, "init");
  git(a, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "--allow-empty", "-m", "dream git fact");
  git(a, "worktree", "add", "--detach", linked);
  await session({ ...f, cwd: sub, name: "owned-subdir01", entries: [user("A valid scope question"), assistant("Project subdirectory evidence")] });
  await session({ ...f, cwd: linked, name: "owned-worktree", entries: [user("A linked-tree question"), assistant("Linked worktree evidence")] });
  await session({ ...f, cwd: b, name: "other-samedir1", entries: [user("Different Git root"), assistant("OTHER_REPO_SECRET_TEXT")] });
  const target: DreamTarget = { cwd: a, project: projectId(a)!, scope: "project", dir: path.join(f.dataRoot, "project") };
  const batch = await collectDreamBatch({ ...f, target, currentSessionId: "review", now: NOW, instructions });
  assert.equal(batch.ranges.length, 2);
  assert.match(batch.text, /Project subdirectory evidence/);
  assert.match(batch.text, /Linked worktree evidence/);
  assert.match(batch.text, /dream git fact/);
  assert.doesNotMatch(batch.text, /OTHER_REPO_SECRET_TEXT/);
  const sha = git(a, "rev-parse", "HEAD").toString().trim().slice(0, 12);
  assert.ok(batch.anchors.includes(sha));
  assert.ok(!JSON.stringify(batch.checkpoint).includes(sha));
});

test("Git evidence ignores an inherited GIT_DIR and GIT_WORK_TREE", async t => {
  const f = await dreamFixture(t);
  const other = path.join(f.root, "other");
  await fs.mkdir(other);
  for (const [cwd, subject] of [[f.cwd, "current project Git summary"], [other, "unrelated Git summary"]]) {
    await git(["init", "--quiet"], { cwd, isolated: true });
    await git(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "--allow-empty", "-m", subject], { cwd, isolated: true });
  }
  const project = projectId(f.cwd)!;
  const target: DreamTarget = { cwd: f.cwd, project, scope: "project", dir: path.join(f.dataRoot, "projects", project) };
  const env = { GIT_DIR: path.join(other, ".git"), GIT_WORK_TREE: other };
  for (const [key, value] of Object.entries(env)) {
    const before = process.env[key];
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
    process.env[key] = value;
  }
  const batch = await collectDreamBatch({ ...f, target, currentSessionId: "review", now: NOW, instructions });
  assert.match(batch.text, /current project Git summary/);
  assert.doesNotMatch(batch.text, /unrelated Git summary/);
});

test("single oversized message exceeding DREAM_LIMIT is truncated instead of stalling the cursor", async t => {
  const f = await dreamFixture(t);
  const target: DreamTarget = { cwd: f.cwd, scope: "global", dir: path.join(f.dataRoot, "global") };
  await session({
    ...f,
    name: "huge-9999eeee",
    entries: [
      user(`Huge log paste: ${"z".repeat(DREAM_LIMIT + 10_000)}`),
      assistant("Confirmed: keep release timeout at 180s."),
    ],
  });
  const batch = await collectDreamBatch({ ...f, target, currentSessionId: "current", now: NOW, instructions });
  assert.equal(batch.blocked.length, 0);
  assert.deepEqual(batch.anchors, ["[9999eeee:L2]", "[9999eeee:L3]"]);
  assert.match(batch.text, /\[truncated\]/);
  assert.match(batch.text, /keep release timeout at 180s/);
  assert.equal(Object.values(batch.checkpoint.files)[0]?.complete, true);
});

test("budget-blocked sessions still count toward eligibility but do not advance until included", async t => {
  const f = await dreamFixture(t);
  const target: DreamTarget = { cwd: f.cwd, scope: "global", dir: path.join(f.dataRoot, "global") };
  const maxChars = 420;
  const options = { ...f, target, currentSessionId: "current", now: NOW, instructions, maxChars, countTarget: 3 };
  const previous = await session({ ...f, name: "resumed-3333cccc", entries: [user("Previous question"), assistant("Previous answer")] });
  await markDreamCheckpoint(target.dir, (await collectDreamBatch(options)).checkpoint);
  const newExchange = [user(`Another question: ${"b".repeat(140)}`), assistant("Another answer.")];
  await fs.appendFile(previous, `${newExchange.map(entry => JSON.stringify(entry)).join("\n")}\n`);
  await fs.utimes(previous, (NOW + 1000) / 1000, (NOW + 1000) / 1000);
  await session({ ...f, name: "big-1111aaaa", entries: [user(`Question: ${"a".repeat(200)}`), assistant("The first answer.")] });
  await session({ ...f, name: "fresh-2222bbbb", entries: newExchange });

  const batch = await collectDreamBatch(options);
  assert.ok(batch.text.length < maxChars, "the integer budget is not exactly exhausted");
  assert.deepEqual(batch.ranges.map(range => range.session), ["1111aaaa"]);
  assert.equal(batch.eligibleSessions, 3);
  assert.deepEqual(Object.values(batch.checkpoint.files).map(file => file.id), ["big-1111aaaa"]);
  await markDreamCheckpoint(target.dir, batch.checkpoint);
  assert.equal((await collectDreamBatch(options)).ranges[0]?.session, "2222bbbb");
});

test("snapshot and excerpts share the character cap; the batch stops at eight sessions", async t => {
  const f = await dreamFixture(t);
  const target: DreamTarget = { cwd: f.cwd, scope: "global", dir: path.join(f.dataRoot, "global") };
  const dir = path.join(target.dir, "topics");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(target.dir, "MEMORY.md"), "index evidence");
  await fs.writeFile(path.join(target.dir, "STANDING.md"), "read-only pins");
  for (let i = 0; i < 30; i++) await fs.writeFile(path.join(dir, `topic-${i}.md`), "t".repeat(4000));
  for (let i = 0; i < 10; i++) await session({ ...f, name: `batch-0000000${i}`, entries: [user("A complete turn"), assistant("Answer")] });
  const batch = await collectDreamBatch({ ...f, target, currentSessionId: "current", now: NOW, instructions });
  assert.equal(batch.ranges.length, 8);
  assert.ok(batch.text.length <= DREAM_LIMIT);
  assert.match(batch.text, /index evidence[\s\S]*read-only pins[\s\S]*Additional topic bodies omitted[\s\S]*excerpts/);
  assert.equal(await fs.readFile(path.join(target.dir, "STANDING.md"), "utf8"), "read-only pins");
  await assert.rejects(fs.access(path.join(target.dir, "dream-cursor.json")), { code: "ENOENT" });
});
