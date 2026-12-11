import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { planDreamCursorUpdate, readDreamCursor } from "../src/store/dream-cursor.js";
import { git } from "../src/store/local-git.js";
import { MemoryHistory, type BatchJournal } from "../src/store/memory-history.js";
import { TopicStore } from "../src/store/topic-store.js";
import { dreamFixture, NOW } from "./helpers/dream-fixtures.js";

const memoryGit = async (cwd: string, ...args: string[]) => (await git(args, { cwd, isolated: true })).stdout.toString();

test("commitBatch writes topics and cursor in a single commit, refreshes MEMORY.md, and undo keeps cursor", async t => {
  const f = await dreamFixture(t);
  const h = new MemoryHistory(f.dataRoot);
  const projectDir = path.join(f.dataRoot, "projects", "alpha-1234");
  const store = new TopicStore(projectDir, h);
  const journalFile = path.join(f.dataRoot, "runtime", "auto-dream", "pending-alpha-1234.json");
  await h.init();
  await store.create("build", "Build steps", "Run npm test.");

  const expectedHead = (await h.head())!;
  const checkpoint = await readDreamCursor(projectDir, NOW);
  checkpoint.files["s1.jsonl"] = { id: "s1", lastLine: 12, size: 420, mtimeMs: NOW, complete: true };

  const topicWrites = await store.planBatch([
    { action: "patch", topic: "build", oldText: "Run npm test.", newText: "Run npm run check and npm test.", summary: "Build and check steps" },
    { action: "write", topic: "release", summary: "Release checklist", content: "Tag after tests pass." },
  ]);
  const cursorWrite = await planDreamCursorUpdate(projectDir, checkpoint);

  const sha = await h.commitBatch({
    expectedHead,
    journalFile,
    subject: "memory: auto-dream projects/alpha-1234 [batch-1]",
    files: [...topicWrites, cursorWrite],
  });
  await store.index();

  assert.equal(await h.head(), sha);
  const logLines = (await memoryGit(f.dataRoot, "log", "--format=%H %s", `${expectedHead}..HEAD`)).trim().split("\n");
  assert.equal(logLines.length, 1);
  assert.match(logLines[0], /memory: auto-dream projects\/alpha-1234 \[batch-1\]/);
  await assert.rejects(fs.access(journalFile), { code: "ENOENT" });
  assert.equal(await memoryGit(f.dataRoot, "status", "--porcelain"), "");
  const indexText = await fs.readFile(path.join(projectDir, "MEMORY.md"), "utf8");
  assert.match(indexText, /build\.md.*Build and check steps/);
  assert.match(indexText, /release\.md.*Release checklist/);

  const cursorBytes = await fs.readFile(path.join(projectDir, "dream-cursor.json"));
  await h.undoWithDetails(sha);
  assert.match(await store.read("build"), /Run npm test\.$/);
  await assert.rejects(store.read("release"), /not found/);
  assert.deepEqual(await fs.readFile(path.join(projectDir, "dream-cursor.json")), cursorBytes);
  assert.doesNotMatch(await fs.readFile(path.join(projectDir, "MEMORY.md"), "utf8"), /release\.md/);
});

test("concurrent commit in another window discards stale batch even when repo is clean and cursor is unchanged", async t => {
  const f = await dreamFixture(t);
  const h = new MemoryHistory(f.dataRoot);
  const projectDir = path.join(f.dataRoot, "projects", "beta-5678");
  const store = new TopicStore(projectDir, h);
  const journalFile = path.join(f.dataRoot, "runtime", "auto-dream", "pending-beta-5678.json");
  await h.init();
  await store.create("deploy", "Deploy notes", "Step A.\nStep B.");

  const expectedHead = (await h.head())!;
  const checkpoint = await readDreamCursor(projectDir, NOW);
  checkpoint.files["s2.jsonl"] = { id: "s2", lastLine: 8, size: 300, mtimeMs: NOW, complete: true };
  const topicWrites = await store.planBatch([
    { action: "patch", topic: "deploy", oldText: "Step B.", newText: "Step B (auto-dream)." },
  ]);
  const cursorWrite = await planDreamCursorUpdate(projectDir, checkpoint);

  // Another window edits and commits the same topic while background Dream is in flight.
  await store.patch("deploy", "Step A.", "Step A (user corrected).");
  const userHead = (await h.head())!;
  assert.equal(await memoryGit(f.dataRoot, "status", "--porcelain"), "");

  await assert.rejects(
    h.commitBatch({
      expectedHead,
      journalFile,
      subject: "memory: auto-dream projects/beta-5678 [stale]",
      files: [...topicWrites, cursorWrite],
    }),
    /HEAD changed/,
  );

  assert.equal(await h.head(), userHead);
  assert.match(await store.read("deploy"), /Step A \(user corrected\)\.\nStep B\.$/);
  assert.deepEqual((await readDreamCursor(projectDir, NOW)).files, {});
  await assert.rejects(fs.access(journalFile), { code: "ENOENT" });
});

test("commit failure rolls back all batch topic files and uncommitted cursor cleanly", async t => {
  const f = await dreamFixture(t);
  const h = new MemoryHistory(f.dataRoot);
  const projectDir = path.join(f.dataRoot, "projects", "gamma-9012");
  const store = new TopicStore(projectDir, h);
  const journalFile = path.join(f.dataRoot, "runtime", "auto-dream", "pending-gamma-9012.json");
  await h.init();
  await store.create("existing", "Original", "Original body.");

  const expectedHead = (await h.head())!;
  const originalRaw = await store.read("existing");
  const checkpoint = await readDreamCursor(projectDir, NOW);
  checkpoint.files["s3.jsonl"] = { id: "s3", lastLine: 6, size: 200, mtimeMs: NOW, complete: true };
  const topicWrites = await store.planBatch([
    { action: "patch", topic: "existing", oldText: "Original body.", newText: "Updated body." },
    { action: "write", topic: "brand-new", summary: "Brand new", content: "Should be rolled back." },
  ]);
  const cursorWrite = await planDreamCursorUpdate(projectDir, checkpoint);

  // Break git commit to trigger rollback path.
  await memoryGit(f.dataRoot, "config", "--local", "user.name", "");
  await assert.rejects(
    h.commitBatch({
      expectedHead,
      journalFile,
      subject: "memory: auto-dream projects/gamma-9012 [fail]",
      files: [...topicWrites, cursorWrite],
    }),
    /rolled back/,
  );

  await memoryGit(f.dataRoot, "config", "--local", "user.name", "Pi Atlas Memory");
  assert.equal(await h.head(), expectedHead);
  assert.equal(await store.read("existing"), originalRaw);
  await assert.rejects(store.read("brand-new"), /not found/);
  await assert.rejects(fs.access(path.join(projectDir, "dream-cursor.json")), { code: "ENOENT" });
  await assert.rejects(fs.access(journalFile), { code: "ENOENT" });
  assert.equal(await memoryGit(f.dataRoot, "status", "--porcelain"), "");
});

test("recoverPendingBatch restores uncommitted crash residue and cleans post-commit journal", async t => {
  const f = await dreamFixture(t);
  const h = new MemoryHistory(f.dataRoot);
  const projectDir = path.join(f.dataRoot, "projects", "delta-3456");
  const store = new TopicStore(projectDir, h);
  const journalFile = path.join(f.dataRoot, "runtime", "auto-dream", "pending-delta-3456.json");
  await h.init();
  await store.create("notes", "Notes", "Baseline.");

  const baselineHead = (await h.head())!;
  const notesPath = path.join(projectDir, "topics", "notes.md");
  const newPath = path.join(projectDir, "topics", "added.md");
  const cursorPath = path.join(projectDir, "dream-cursor.json");
  const beforeNotes = await fs.readFile(notesPath, "utf8");
  const afterNotes = beforeNotes.replace("Baseline.", "Crashed mid-write.");
  const afterAdded = "---\nsummary: \"Added\"\nupdated: 2026-12-08\n---\nNew file.\n";
  const afterCursor = `${JSON.stringify({ updatedAt: "2026-12-08T00:00:00.000Z", since: NOW, files: { "s4.jsonl": { id: "s4", lastLine: 4, size: 100, mtimeMs: NOW, complete: true } } }, null, 2)}\n`;

  // 1) Simulate crash after partial writes + git add, before commit.
  const journal: BatchJournal = {
    version: 1,
    baselineHead,
    commitSubject: "memory: auto-dream projects/delta-3456 [crash-1]",
    files: [
      { path: "projects/delta-3456/topics/notes.md", before: beforeNotes, after: afterNotes },
      { path: "projects/delta-3456/topics/added.md", before: null, after: afterAdded },
      { path: "projects/delta-3456/dream-cursor.json", before: null, after: afterCursor },
    ],
  };
  await fs.mkdir(path.dirname(journalFile), { recursive: true });
  await fs.writeFile(journalFile, JSON.stringify(journal, null, 2));
  await fs.writeFile(notesPath, afterNotes);
  await fs.writeFile(newPath, afterAdded);
  await fs.writeFile(cursorPath, afterCursor);
  await memoryGit(f.dataRoot, "add", "--force", "--", "projects/delta-3456/topics/notes.md", "projects/delta-3456/topics/added.md");

  assert.equal(await h.recoverPendingBatch(journalFile), "recovered");
  assert.equal(await fs.readFile(notesPath, "utf8"), beforeNotes);
  await assert.rejects(fs.access(newPath), { code: "ENOENT" });
  await assert.rejects(fs.access(cursorPath), { code: "ENOENT" });
  await assert.rejects(fs.access(journalFile), { code: "ENOENT" });
  assert.equal(await memoryGit(f.dataRoot, "status", "--porcelain"), "");

  // 2) Simulate crash right after commit succeeded, leaving journal behind.
  await fs.writeFile(notesPath, afterNotes);
  await memoryGit(f.dataRoot, "add", "--force", "--", "projects/delta-3456/topics/notes.md");
  await memoryGit(f.dataRoot, "commit", "--quiet", "-m", journal.commitSubject);
  const committedHead = (await h.head())!;
  await fs.writeFile(journalFile, JSON.stringify({ ...journal, files: [journal.files[0]] }, null, 2));

  assert.equal(await h.recoverPendingBatch(journalFile), "cleaned");
  assert.equal(await h.head(), committedHead);
  assert.equal(await fs.readFile(notesPath, "utf8"), afterNotes);
  await assert.rejects(fs.access(journalFile), { code: "ENOENT" });
});

test("recoverPendingBatch refuses to overwrite unexpected manual edits after a crash", async t => {
  const f = await dreamFixture(t);
  const h = new MemoryHistory(f.dataRoot);
  const projectDir = path.join(f.dataRoot, "projects", "epsilon-7890");
  const store = new TopicStore(projectDir, h);
  const journalFile = path.join(f.dataRoot, "runtime", "auto-dream", "pending-epsilon-7890.json");
  await h.init();
  await store.create("notes", "Notes", "Baseline.");

  const baselineHead = (await h.head())!;
  const notesPath = path.join(projectDir, "topics", "notes.md");
  const beforeNotes = await fs.readFile(notesPath, "utf8");
  const afterNotes = beforeNotes.replace("Baseline.", "Auto-dream draft.");
  const manualEdit = beforeNotes.replace("Baseline.", "User hand edit after crash.");

  const journal: BatchJournal = {
    version: 1,
    baselineHead,
    commitSubject: "memory: auto-dream projects/epsilon-7890 [crash-2]",
    files: [{ path: "projects/epsilon-7890/topics/notes.md", before: beforeNotes, after: afterNotes }],
  };
  await fs.mkdir(path.dirname(journalFile), { recursive: true });
  await fs.writeFile(journalFile, JSON.stringify(journal, null, 2));
  await fs.writeFile(notesPath, manualEdit);

  await assert.rejects(h.recoverPendingBatch(journalFile), /unexpected manual edits/);
  assert.equal(await fs.readFile(notesPath, "utf8"), manualEdit);
  assert.equal(await fs.readFile(journalFile, "utf8").then(Boolean), true);
});

test("failed initial marker write removes the incomplete .git and allows retry", async t => {
  const { dataRoot } = await dreamFixture(t);
  const h = new MemoryHistory(dataRoot);
  const gitDir = path.join(dataRoot, ".git");
  const marker = path.join(gitDir, "pi-memory-history");
  const writeFile = fs.writeFile;
  const failMarker = t.mock.method(fs, "writeFile", async (file, ...args) => {
    if (file === marker) throw new Error("injected marker write failure");
    return writeFile(file, ...args);
  });
  await assert.rejects(h.init(), /injected marker write failure/);
  failMarker.mock.restore();
  await assert.rejects(fs.access(gitDir), { code: "ENOENT" });

  await h.init();
  assert.ok(await h.head());
});

test("init never takes over an existing non-plugin Git repository", async t => {
  const { cwd } = await dreamFixture(t);
  const h = new MemoryHistory(cwd);
  await memoryGit(cwd, "init", "--quiet");
  const config = path.join(cwd, ".git", "config");
  const original = await fs.readFile(config, "utf8");
  await assert.rejects(h.init(), /already exists.*not taken over/);
  assert.equal(await fs.readFile(config, "utf8"), original);
  assert.equal(await h.head(), undefined);
});

test("commitBatch reports rollback failure alongside the original write failure", async t => {
  const { dataRoot } = await dreamFixture(t);
  const h = new MemoryHistory(dataRoot);
  await h.init();
  const expectedHead = (await h.head())!;
  const journalFile = path.join(dataRoot, "runtime", "pending.json");
  const topic = path.join(dataRoot, "global", "topics", "manual.md");
  const rename = fs.rename;
  const manualEdit = "A manual edit arrived during the batch.";
  t.mock.method(fs, "rename", async (from, to) => {
    if (to !== topic) return rename(from, to);
    await fs.writeFile(topic, manualEdit);
    throw new Error("injected atomic write failure");
  });

  await assert.rejects(
    h.commitBatch({ expectedHead, journalFile, subject: "memory: failing rollback fixture", files: [{ file: topic, content: "Dream draft" }] }),
    /injected atomic write failure[\s\S]*Rollback failed[\s\S]*unexpected manual edits/,
  );
  assert.equal(await fs.readFile(topic, "utf8"), manualEdit);
  await fs.access(journalFile);
});

test("batch recovery and commit refuse STANDING.md before changing it", async t => {
  const { dataRoot } = await dreamFixture(t);
  const h = new MemoryHistory(dataRoot);
  const rel = "projects/fixture-1234/STANDING.md";
  const standing = path.join(dataRoot, rel);
  const journalFile = path.join(dataRoot, "runtime", "pending.json");
  const original = "- A user-authored rule.\n";
  await fs.mkdir(path.dirname(standing), { recursive: true });
  await fs.writeFile(standing, original);
  await h.init();

  const expectedHead = (await h.head())!;
  const subject = "memory: invalid standing batch fixture";
  const journal: BatchJournal = {
    version: 1, baselineHead: expectedHead, commitSubject: subject,
    files: [{ path: rel, before: "- Forged rule.\n", after: original }],
  };
  await fs.mkdir(path.dirname(journalFile), { recursive: true });
  await fs.writeFile(journalFile, JSON.stringify(journal));
  await assert.rejects(h.recoverPendingBatch(journalFile), /STANDING\.md/);
  assert.equal(await fs.readFile(standing, "utf8"), original);
  assert.deepEqual(JSON.parse(await fs.readFile(journalFile, "utf8")), journal);

  await fs.rm(journalFile);
  await assert.rejects(h.commitBatch({ expectedHead, journalFile, subject, files: [{ file: standing, content: "- Overwritten.\n" }] }), /STANDING\.md/);
  assert.equal(await fs.readFile(standing, "utf8"), original);
  assert.equal(await h.head(), expectedHead);
  await assert.rejects(fs.access(journalFile), { code: "ENOENT" });
});

test("planBatch rejects the entire batch in memory without touching disk if any operation fails", async t => {
  const f = await dreamFixture(t);
  const projectDir = path.join(f.dataRoot, "projects", "zeta-0001");
  const store = new TopicStore(projectDir);
  await store.create("one", "One", "Original text.");

  await assert.rejects(
    store.planBatch([
      { action: "write", topic: "two", summary: "Two", content: "Valid new topic." },
      { action: "patch", topic: "one", oldText: "non-existent text", newText: "replacement" },
    ]),
    /old_text did not match/,
  );

  await assert.rejects(store.read("two"), /not found/);
  assert.match(await store.read("one"), /Original text\.$/);
});
