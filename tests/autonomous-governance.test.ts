import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import {
  autoDreamStatePath,
  runProjectAutoDream,
  type AutoDreamModelRegistry,
} from "../src/handlers/auto-dream.js";
import { projectId } from "../src/project.js";
import { DEFAULT_AUTO_DREAM_CONFIG } from "../src/prompt-context.js";
import { planDreamCursorUpdate, readDreamCursor } from "../src/store/dream-cursor.js";
import { git } from "../src/store/local-git.js";
import { MemoryHistory, type BatchJournal } from "../src/store/memory-history.js";
import { TopicStore } from "../src/store/topic-store.js";
import { assistant, dreamFixture, NOW, session, user } from "./helpers/dream-fixtures.js";
import { firstAnchor, initRepo, mockModelRegistry } from "./helpers/governance-fixtures.js";

test("MemoryHistory commitBatch supports merge/retire deletions, crash recovery, and undo without rewinding cursor", async (t) => {
  const f = await dreamFixture(t);
  const h = new MemoryHistory(f.dataRoot);
  const projectDir = path.join(f.dataRoot, "projects", "gamma-1111");
  const store = new TopicStore(projectDir, h);
  const journalFile = path.join(f.dataRoot, "runtime", "auto-dream", "pending-gamma-1111.json");
  await h.init();
  await store.create("old-build", "Old build notes", "Use legacy build.");
  await store.create("new-build", "Build notes", "Use npm run build.");
  await store.create("obsolete-flag", "Obsolete flag", "Pass --legacy-flag.");

  const expectedHead = (await h.head())!;
  const checkpoint = await readDreamCursor(projectDir, NOW);
  checkpoint.files["s1.jsonl"] = { id: "s1", lastLine: 10, size: 200, mtimeMs: NOW, complete: true };

  // Enforce maxRemovals=2 guardrail
  await assert.rejects(
    () => store.planBatch([
      { action: "retire", topic: "old-build" },
      { action: "retire", topic: "new-build" },
      { action: "retire", topic: "obsolete-flag" },
    ]),
    /at most 2 topic removals or merges/,
  );

  // Crash recovery test: simulate an interrupted deletion journal before commit
  const oldContent = await store.read("old-build");
  const simulatedJournal: BatchJournal = {
    version: 1,
    baselineHead: expectedHead,
    commitSubject: "memory: auto-dream projects/gamma-1111 [crash]",
    files: [{ path: "projects/gamma-1111/topics/old-build.md", before: oldContent, after: null }],
  };
  await fs.mkdir(path.dirname(journalFile), { recursive: true });
  await fs.writeFile(journalFile, JSON.stringify(simulatedJournal, null, 2), "utf8");
  await fs.rm(path.join(projectDir, "topics", "old-build.md"));
  assert.equal(await h.recoverPendingBatch(journalFile), "recovered");
  assert.equal(await store.read("old-build"), oldContent);

  // Real atomic batch: merge old-build into new-build + retire obsolete-flag
  const writes = await store.planBatch([
    { action: "merge", source: "old-build", target: "new-build", summary: "Unified build guide", content: "Use npm run build (replaces legacy build)." },
    { action: "retire", topic: "obsolete-flag" },
  ]);
  const cursorWrite = await planDreamCursorUpdate(projectDir, checkpoint);
  const sha = await h.commitBatch({
    expectedHead,
    journalFile,
    subject: "memory: auto-dream projects/gamma-1111 [merge-retire]",
    files: [...writes, cursorWrite],
  });
  await store.index();

  assert.equal(await store.count(), 1);
  assert.match(await store.read("new-build"), /replaces legacy build/);
  await assert.rejects(() => store.read("old-build"), /not found/);
  await assert.rejects(() => store.read("obsolete-flag"), /not found/);

  // Undo restores both removed topics and previous target content verbatim while preserving cursor
  const cursorBytes = await fs.readFile(path.join(projectDir, "dream-cursor.json"));
  await h.undoWithDetails(sha);
  assert.equal(await store.count(), 3);
  assert.match(await store.read("old-build"), /Use legacy build/);
  assert.match(await store.read("new-build"), /Use npm run build\.$/);
  assert.match(await store.read("obsolete-flag"), /Pass --legacy-flag/);
  assert.deepEqual(await fs.readFile(path.join(projectDir, "dream-cursor.json")), cursorBytes);

  // Guard: refuse deleting STANDING.md or dream-cursor.json, and refuse corrupted before=null journal for baseline files
  const headNow = (await h.head())!;
  await assert.rejects(
    () => h.commitBatch({
      expectedHead: headNow,
      journalFile,
      subject: "memory: bad delete cursor",
      files: [{ file: path.join(projectDir, "dream-cursor.json"), content: null }],
    }),
    /Not an allowed Auto-Dream batch deletion/,
  );
  await assert.rejects(
    () => h.commitBatch({
      expectedHead: headNow,
      journalFile,
      subject: "memory: bad delete standing",
      files: [{ file: path.join(projectDir, "STANDING.md"), content: null }],
    }),
    /Not an allowed Auto-Dream batch source/,
  );

  const curCursor = await fs.readFile(path.join(projectDir, "dream-cursor.json"), "utf8");
  const corruptJournal: BatchJournal = {
    version: 1,
    baselineHead: headNow,
    commitSubject: "memory: corrupt cursor journal",
    files: [{ path: "projects/gamma-1111/dream-cursor.json", before: null, after: curCursor }],
  };
  await fs.writeFile(journalFile, JSON.stringify(corruptJournal, null, 2), "utf8");
  await assert.rejects(() => h.recoverPendingBatch(journalFile), /present in baseline HEAD/);
  assert.equal(await fs.readFile(path.join(projectDir, "dream-cursor.json"), "utf8"), curCursor);
  await fs.rm(journalFile, { force: true });

  // Staged deletion crash recovery restores both working tree and index cleanly
  const targetBefore = await store.read("obsolete-flag");
  const stagedJournal: BatchJournal = {
    version: 1,
    baselineHead: headNow,
    commitSubject: "memory: staged deletion crash",
    files: [{ path: "projects/gamma-1111/topics/obsolete-flag.md", before: targetBefore, after: null }],
  };
  await fs.writeFile(journalFile, JSON.stringify(stagedJournal, null, 2), "utf8");
  await fs.rm(path.join(projectDir, "topics", "obsolete-flag.md"));
  await git(["add", "--", "projects/gamma-1111/topics/obsolete-flag.md"], { cwd: f.dataRoot, isolated: true });
  assert.equal(await h.recoverPendingBatch(journalFile), "recovered");
  assert.equal(await store.read("obsolete-flag"), targetBefore);
});

test("Auto-Dream refuses retiring a topic whose body was redacted as a possible credential in the snapshot", async (t) => {
  const f = await dreamFixture(t);
  await initRepo(f.cwd);
  const project = projectId(f.cwd)!;
  const projectDir = path.join(f.dataRoot, "projects", project);
  await fs.mkdir(path.join(projectDir, "topics"), { recursive: true });
  await fs.writeFile(
    path.join(projectDir, "topics", "redacted-topic.md"),
    "---\nsummary: \"Manual secret note\"\nupdated: 2026-12-09\n---\nLegacy ANTHROPIC_API_KEY reference.\n",
    "utf8",
  );
  const h = new MemoryHistory(f.dataRoot);
  await h.init();
  const store = new TopicStore(projectDir, h);

  await session({
    sessionsDir: f.sessionsDir,
    cwd: f.cwd,
    name: "sess-redact-1",
    entries: [
      user("Clean up old topics."),
      assistant("Trying to retire redacted-topic."),
    ],
  });

  const outcome = await runProjectAutoDream({
    dataRoot: f.dataRoot,
    sessionsDir: f.sessionsDir,
    cwd: f.cwd,
    project,
    currentSessionId: "current-session",
    history: h,
    config: { ...DEFAULT_AUTO_DREAM_CONFIG, enabled: true, minSessions: 1 },
    modelRegistry: mockModelRegistry((prompt) => JSON.stringify({
      operations: [{ action: "retire", topic: "redacted-topic", evidence: [firstAnchor(prompt)] }],
    })),
    currentModel: { provider: "mock", id: "mock-1", contextWindow: 64_000 },
    now: NOW,
  });

  assert.equal(outcome.status, "failed");
  assert.match(outcome.reason, /full body was not included/);
  assert.match(await store.read("redacted-topic"), /ANTHROPIC_API_KEY/);
});

test("Auto-Dream heals a full 30/30 topic store via merge + write in a single commit and surfaces reference check signals", async (t) => {
  const f = await dreamFixture(t);
  await initRepo(f.cwd);
  const project = projectId(f.cwd)!;
  const projectDir = path.join(f.dataRoot, "projects", project);
  const seedStore = new TopicStore(projectDir);
  // Fill 30/30 topics before initializing history so seeding commits once instead of 30 times.
  await seedStore.create("a-ci-part-1", "CI note part 1", "Run check first. See `./src/deleted-module.ts`.");
  await seedStore.create("a-ci-part-2", "CI note part 2", "Run test after check.");
  for (let i = 3; i <= 30; i++) {
    const slug = `topic-${String(i).padStart(2, "0")}`;
    await seedStore.create(slug, `Topic ${i}`, `Note body for topic ${i}.`);
  }
  const h = new MemoryHistory(f.dataRoot);
  await h.init();
  const store = new TopicStore(projectDir, h);
  assert.equal(await store.count(), 30);

  await session({
    sessionsDir: f.sessionsDir,
    cwd: f.cwd,
    name: "sess-full-1",
    entries: [
      user("Let us merge CI notes and remember deployment uses Node 22."),
      assistant("Confirmed: merge CI notes and deploy requires Node 22."),
    ],
  });

  let capturedPrompt = "";
  const outcome = await runProjectAutoDream({
    dataRoot: f.dataRoot,
    sessionsDir: f.sessionsDir,
    cwd: f.cwd,
    project,
    currentSessionId: "current-session",
    history: h,
    config: { ...DEFAULT_AUTO_DREAM_CONFIG, enabled: true, minSessions: 1 },
    modelRegistry: mockModelRegistry((prompt) => {
      capturedPrompt = prompt;
      const anchor = firstAnchor(prompt);
      return JSON.stringify({
        operations: [
          {
            action: "merge",
            source: "a-ci-part-1",
            target: "a-ci-part-2",
            summary: "Unified CI check and test order",
            content: "Run npm run check before npm test.",
            evidence: [anchor],
          },
          {
            action: "write",
            topic: "deploy-node-version",
            summary: "Deployment requires Node 22",
            content: "Always deploy with Node 22 LTS.",
            evidence: [anchor],
          },
        ],
      });
    }),
    currentModel: { provider: "mock", id: "mock-1", contextWindow: 64_000 },
    now: NOW,
  });

  assert.equal(outcome.status, "committed");
  assert.equal(outcome.operations, 2);
  assert.match(capturedPrompt, /30\/30 project topics used/);
  assert.match(capturedPrompt, /Reference check signals/);
  assert.match(capturedPrompt, /deleted-module\.ts/);
  assert.equal(await store.count(), 30);
  await assert.rejects(() => store.read("a-ci-part-1"), /not found/);
  assert.match(await store.read("deploy-node-version"), /Node 22 LTS/);
});

test("Auto-Dream rejects retiring a topic whose full body was omitted or truncated in the snapshot", async (t) => {
  const f = await dreamFixture(t);
  await initRepo(f.cwd);
  const h = new MemoryHistory(f.dataRoot);
  const project = projectId(f.cwd)!;
  const projectDir = path.join(f.dataRoot, "projects", project);
  const store = new TopicStore(projectDir, h);
  await h.init();

  // Body > 1200 chars will be truncated in snapshot()
  await store.create("long-topic", "Long topic", "Detailed rule. ".repeat(150));
  await session({
    sessionsDir: f.sessionsDir,
    cwd: f.cwd,
    name: "sess-trunc-1",
    entries: [
      user("Can we retire long-topic?"),
      assistant("Attempting retire."),
    ],
  });

  const outcome = await runProjectAutoDream({
    dataRoot: f.dataRoot,
    sessionsDir: f.sessionsDir,
    cwd: f.cwd,
    project,
    currentSessionId: "current-session",
    history: h,
    config: { ...DEFAULT_AUTO_DREAM_CONFIG, enabled: true, minSessions: 1 },
    modelRegistry: mockModelRegistry((prompt) => JSON.stringify({
      operations: [{ action: "retire", topic: "long-topic", evidence: [firstAnchor(prompt)] }],
    })),
    currentModel: { provider: "mock", id: "mock-1", contextWindow: 64_000 },
    now: NOW,
  });

  assert.equal(outcome.status, "failed");
  assert.match(outcome.reason, /full body was not included/);
  assert.match(await store.read("long-topic"), /Detailed rule/);
});

test("Auto-Dream persists readable failure reason and notifies backoff once per window", async (t) => {
  const f = await dreamFixture(t);
  await initRepo(f.cwd);
  const h = new MemoryHistory(f.dataRoot);
  const project = projectId(f.cwd)!;
  await h.init();

  await session({
    sessionsDir: f.sessionsDir,
    cwd: f.cwd,
    name: "sess-fail-1",
    entries: [
      user("Trigger model failure."),
      assistant("Acknowledged."),
    ],
  });

  const failingRegistry: AutoDreamModelRegistry = {
    find: (provider, modelId) => ({ provider, id: modelId, contextWindow: 64_000 }),
    streamSimple: () => ({
      result: async () => { throw new Error("upstream socket closed"); },
    }),
  };

  const first = await runProjectAutoDream({
    dataRoot: f.dataRoot,
    sessionsDir: f.sessionsDir,
    cwd: f.cwd,
    project,
    currentSessionId: "current-session",
    history: h,
    config: { ...DEFAULT_AUTO_DREAM_CONFIG, enabled: true, minSessions: 1, retryBackoffMinutes: 60 },
    modelRegistry: failingRegistry,
    currentModel: { provider: "mock", id: "mock-1", contextWindow: 64_000 },
    now: NOW,
  });
  assert.equal(first.status, "failed");
  assert.match(first.reason, /upstream socket closed/);

  const saved = JSON.parse(await fs.readFile(autoDreamStatePath(f.dataRoot, project), "utf8"));
  assert.equal(saved.lastStatus, "failed");
  assert.match(saved.lastError, /upstream socket closed/);
  assert.equal(saved.consecutiveFailures, 1);

  const second = await runProjectAutoDream({
    dataRoot: f.dataRoot,
    sessionsDir: f.sessionsDir,
    cwd: f.cwd,
    project,
    currentSessionId: "current-session",
    history: h,
    config: { ...DEFAULT_AUTO_DREAM_CONFIG, enabled: true, minSessions: 1, retryBackoffMinutes: 60 },
    modelRegistry: failingRegistry,
    currentModel: { provider: "mock", id: "mock-1", contextWindow: 64_000 },
    now: NOW + 60_000,
  });
  assert.equal(second.status, "skipped");
  assert.equal(second.reason, "backoff");
  assert.equal(second.shouldNotifyBackoff, true);
  assert.match(second.lastError ?? "", /upstream socket closed/);

  const third = await runProjectAutoDream({
    dataRoot: f.dataRoot,
    sessionsDir: f.sessionsDir,
    cwd: f.cwd,
    project,
    currentSessionId: "current-session",
    history: h,
    config: { ...DEFAULT_AUTO_DREAM_CONFIG, enabled: true, minSessions: 1, retryBackoffMinutes: 60 },
    modelRegistry: failingRegistry,
    currentModel: { provider: "mock", id: "mock-1", contextWindow: 64_000 },
    now: NOW + 120_000,
  });
  assert.equal(third.status, "skipped");
  assert.equal(third.reason, "backoff");
  assert.equal(third.shouldNotifyBackoff, false);
});
