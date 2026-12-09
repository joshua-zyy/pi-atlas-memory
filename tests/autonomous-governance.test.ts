import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
  autoDreamStatePath,
  runProjectAutoDream,
  type AutoDreamModelRegistry,
  type AutoDreamRuntimeState,
} from "../src/handlers/auto-dream.js";
import { projectId } from "../src/project.js";
import { DEFAULT_AUTO_DREAM_CONFIG } from "../src/prompt-context.js";
import { planDreamCursorUpdate, readDreamCursor } from "../src/store/dream-cursor.js";
import { git } from "../src/store/local-git.js";
import { MemoryHistory, type BatchJournal } from "../src/store/memory-history.js";
import { TopicStore } from "../src/store/topic-store.js";
import { assistant, dreamFixture, NOW, session, user } from "./helpers/dream-fixtures.js";

async function initRepo(cwd: string): Promise<void> {
  await git(["init", "--quiet"], { cwd, isolated: true });
  await git(["config", "--local", "user.name", "Test"], { cwd, isolated: true });
  await git(["config", "--local", "user.email", "test@localhost"], { cwd, isolated: true });
  await fs.writeFile(path.join(cwd, "README.md"), "# test\n", "utf8");
  await git(["add", "README.md"], { cwd, isolated: true });
  await git(["commit", "--quiet", "-m", "init"], { cwd, isolated: true });
}

function mockModelRegistry(reply: (prompt: string) => string): AutoDreamModelRegistry {
  return {
    find: (provider, modelId) => ({ provider, id: modelId, contextWindow: 64_000 }),
    streamSimple: (_model, context) => ({
      result: async () => ({
        stopReason: "stop",
        content: [{ type: "text", text: reply(context.messages[0]?.content ?? "") }],
      }),
    }),
  };
}

function firstAnchor(prompt: string): string {
  const m = prompt.match(/\[[\w-]+:L\d+\]/);
  assert.ok(m, "Expected at least one transcript anchor in prompt");
  return m[0];
}

async function setupGovernanceRun(t: TestContext) {
  const f = await dreamFixture(t);
  await initRepo(f.cwd);
  const project = projectId(f.cwd)!;
  const transcript = await session({
    ...f,
    name: "sess-governance",
    entries: [user("How do we catch hung tests?"), assistant("Set a per-test timeout.")],
  });
  return {
    projectDir: path.join(f.dataRoot, "projects", project),
    globalDir: path.join(f.dataRoot, "global"),
    sessionKey: path.relative(f.sessionsDir, transcript),
    runOptions: {
      ...f,
      project,
      currentSessionId: "current-session",
      history: new MemoryHistory(f.dataRoot),
      config: { ...DEFAULT_AUTO_DREAM_CONFIG, enabled: true, minSessions: 1 },
      currentModel: { provider: "mock", id: "mock-1", contextWindow: 64_000 },
      now: NOW,
    },
  };
}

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
  await h.undo(sha);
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

test("Auto-Dream checks final patched global content, enforces 30-topic global cap, and isolates bad global candidates", async (t) => {
  const f = await dreamFixture(t);
  await initRepo(f.cwd);
  const project = projectId(f.cwd)!;
  const projectDir = path.join(f.dataRoot, "projects", project);
  const globalDir = path.join(f.dataRoot, "global");
  const seedGlobal = new TopicStore(globalDir);
  await seedGlobal.create("splice-target", "Splice test", "Keep prefix src/placeholder for testing.");
  for (let i = 2; i <= 29; i++) {
    await seedGlobal.create(`global-note-${String(i).padStart(2, "0")}`, `Global ${i}`, `Reusable note ${i}.`);
  }
  const h = new MemoryHistory(f.dataRoot);
  await h.init();
  const projectStore = new TopicStore(projectDir, h);
  const globalStore = new TopicStore(globalDir, h);
  assert.equal(await globalStore.count(), 29);

  await session({
    sessionsDir: f.sessionsDir,
    cwd: f.cwd,
    name: "sess-global-edge-1",
    entries: [
      user("Store project note and test global guardrails."),
      assistant("Confirmed."),
    ],
  });

  const outcome = await runProjectAutoDream({
    dataRoot: f.dataRoot,
    sessionsDir: f.sessionsDir,
    cwd: f.cwd,
    project,
    currentSessionId: "current-session",
    history: h,
    config: { ...DEFAULT_AUTO_DREAM_CONFIG, enabled: true, minSessions: 1, promoteGlobal: true },
    modelRegistry: mockModelRegistry((prompt) => {
      const anchor = firstAnchor(prompt);
      return JSON.stringify({
        operations: [
          { action: "write", topic: "valid-proj-note", summary: "Project note", content: "Project rule.", evidence: [anchor] },
        ],
        globalOperations: [
          // Bad anchor should be skipped without blocking valid project ops
          { action: "write", topic: "bad-anchor-global", summary: "Bad", content: "Clean text.", evidence: ["[fake0000:L999]"] },
          // Patch splicing private path "src/private.ts" must be caught on final content
          { action: "patch", topic: "splice-target", old_text: "placeholder", new_text: "private.ts", evidence: [anchor] },
          // Exceeds 2-op cap or 30-topic cap when paired with another write
          { action: "write", topic: "clean-global-30", summary: "Clean 30", content: "Always verify exit codes.", evidence: [anchor] },
        ],
      });
    }),
    currentModel: { provider: "mock", id: "mock-1", contextWindow: 64_000 },
    now: NOW,
  });

  assert.equal(outcome.status, "committed");
  assert.equal(outcome.operations, 1);
  assert.equal(outcome.globalOperations, 1);
  assert.equal(outcome.globalSkipped, 2);
  assert.equal(await globalStore.count(), 30);
  assert.match(await projectStore.read("valid-proj-note"), /Project rule/);
  assert.match(await globalStore.read("splice-target"), /src\/placeholder/);
  assert.match(await globalStore.read("clean-global-30"), /verify exit codes/);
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
  const h = new MemoryHistory(f.dataRoot);
  const project = projectId(f.cwd)!;
  const projectDir = path.join(f.dataRoot, "projects", project);
  const store = new TopicStore(projectDir, h);
  await h.init();

  // Fill 30/30 topics; first two are short so they are guaranteed complete in the snapshot.
  await store.create("a-ci-part-1", "CI note part 1", "Run check first. See `./src/deleted-module.ts`.");
  await store.create("a-ci-part-2", "CI note part 2", "Run test after check.");
  for (let i = 3; i <= 30; i++) {
    const slug = `topic-${String(i).padStart(2, "0")}`;
    await store.create(slug, `Topic ${i}`, `Note body for topic ${i}.`);
  }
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

test("Auto-Dream promotes repo-agnostic global tips, skips private global candidates without blocking project commit, and supports single-commit undo", async (t) => {
  const f = await dreamFixture(t);
  await initRepo(f.cwd);
  const h = new MemoryHistory(f.dataRoot);
  const project = projectId(f.cwd)!;
  const projectDir = path.join(f.dataRoot, "projects", project);
  const globalDir = path.join(f.dataRoot, "global");
  const projectStore = new TopicStore(projectDir, h);
  const globalStore = new TopicStore(globalDir, h);
  await h.init();

  await session({
    sessionsDir: f.sessionsDir,
    cwd: f.cwd,
    name: "sess-global-1",
    entries: [
      user("Remember to run npm ci --ignore-scripts everywhere, and this repo uses Vitest."),
      assistant("Noted both the general npm tip and the repo test runner."),
    ],
  });

  const repoName = path.basename(f.cwd);
  const stateFile = autoDreamStatePath(f.dataRoot, project);
  const projectIndex = path.join(projectDir, "MEMORY.md");
  const globalIndex = path.join(globalDir, "MEMORY.md");
  const stateBeforeIndex = new Map<string, AutoDreamRuntimeState>();
  const rename = fs.rename;
  const indexWrites = t.mock.method(fs, "rename", async (from, to) => {
    if (to === projectIndex || to === globalIndex) {
      stateBeforeIndex.set(to, JSON.parse(await fs.readFile(stateFile, "utf8")));
    }
    return rename(from, to);
  });

  const outcome = await runProjectAutoDream({
    dataRoot: f.dataRoot,
    sessionsDir: f.sessionsDir,
    cwd: f.cwd,
    project,
    currentSessionId: "current-session",
    history: h,
    config: { ...DEFAULT_AUTO_DREAM_CONFIG, enabled: true, minSessions: 1, promoteGlobal: true },
    modelRegistry: mockModelRegistry((prompt) => {
      const anchor = firstAnchor(prompt);
      return JSON.stringify({
        operations: [
          {
            action: "write",
            topic: "test-runner",
            summary: "Use Vitest for unit tests",
            content: "Run unit tests via Vitest.",
            evidence: [anchor],
          },
        ],
        globalOperations: [
          {
            action: "write",
            topic: "leaked-private-note",
            summary: "Private repo note",
            content: `In ${repoName}, edit src/secret.ts on C:\\Users\\dev\\work.`,
            evidence: [anchor],
          },
          {
            action: "write",
            topic: "npm-ignore-scripts",
            summary: "Disable npm lifecycle scripts during untrusted installs",
            content: "Prefer `npm ci --ignore-scripts` to prevent third-party postinstall hooks from executing.",
            evidence: [anchor],
          },
        ],
      });
    }),
    currentModel: { provider: "mock", id: "mock-1", contextWindow: 64_000 },
    now: NOW,
  });

  assert.equal(outcome.status, "committed");
  assert.equal(outcome.operations, 1);
  assert.equal(outcome.globalOperations, 1);
  assert.equal(outcome.globalSkipped, 1);
  assert.match(await projectStore.read("test-runner"), /Vitest/);
  assert.match(await globalStore.read("npm-ignore-scripts"), /--ignore-scripts/);
  await assert.rejects(() => globalStore.read("leaked-private-note"), /not found/);

  // Record a successful commit before replacing either generated MEMORY.md.
  for (const indexFile of [projectIndex, globalIndex]) {
    const saved = stateBeforeIndex.get(indexFile);
    assert.equal(saved?.lastStatus, "committed", `Expected committed runtime state before refreshing ${indexFile}`);
    assert.equal(saved?.lastCommitSha, outcome.sha);
  }
  indexWrites.mock.restore();

  // Single undo reverts both project and global changes together
  await h.undo(outcome.sha);
  await assert.rejects(() => projectStore.read("test-runner"), /not found/);
  await assert.rejects(() => globalStore.read("npm-ignore-scripts"), /not found/);
});

test("Auto-Dream blocks a UNC path found only in a JSON-escaped global summary", async (t) => {
  const { runOptions, globalDir } = await setupGovernanceRun(t);
  const outcome = await runProjectAutoDream({
    ...runOptions,
    config: { ...runOptions.config, promoteGlobal: true },
    modelRegistry: mockModelRegistry((prompt) => JSON.stringify({
      operations: [],
      globalOperations: [{
        action: "write",
        topic: "shared-build-notes",
        summary: "Keep build notes on \\\\server\\share",
        content: "Use short notes for common build steps.",
        evidence: [firstAnchor(prompt)],
      }],
    })),
  });

  assert.equal(outcome.status, "committed");
  assert.equal(outcome.globalSkipped, 1);
  await assert.rejects(() => new TopicStore(globalDir).read("shared-build-notes"), /not found/);
});

for (const globalOperations of [null, {}]) {
  test(`Auto-Dream commits project changes and cursor with globalOperations: ${JSON.stringify(globalOperations)}`, async (t) => {
    const { runOptions, projectDir, sessionKey } = await setupGovernanceRun(t);
    const outcome = await runProjectAutoDream({
      ...runOptions,
      config: { ...runOptions.config, promoteGlobal: true },
      modelRegistry: mockModelRegistry((prompt) => JSON.stringify({
        operations: [{ action: "write", topic: "test-timeout", summary: "Set a test timeout", content: "Set a per-test timeout.", evidence: [firstAnchor(prompt)] }],
        globalOperations,
      })),
    });

    assert.equal(outcome.status, "committed");
    assert.equal(outcome.operations, 1);
    assert.equal(outcome.globalSkipped, 1);
    assert.match(await new TopicStore(projectDir).read("test-timeout"), /Set a per-test timeout/);
    assert.equal((await readDreamCursor(projectDir, NOW)).files[sessionKey]?.complete, true);
    const changed = await git(["diff-tree", "--no-commit-id", "--name-only", "-r", outcome.sha], { cwd: runOptions.dataRoot, isolated: true });
    assert.deepEqual(changed.stdout.toString("utf8").trimEnd().split(/\r?\n/), [
      `projects/${runOptions.project}/dream-cursor.json`,
      `projects/${runOptions.project}/topics/test-timeout.md`,
    ]);
  });
}

test("Auto-Dream omits the global index and ignores global writes without promoteGlobal", async (t) => {
  const { runOptions, globalDir } = await setupGovernanceRun(t);
  const globalStore = new TopicStore(globalDir);
  await globalStore.create("shared-cache-tip", "Keep cache keys stable", "Use stable keys to reduce cache misses.");
  const indexFile = path.join(globalDir, "MEMORY.md");
  const indexBefore = await fs.readFile(indexFile, "utf8");
  let capturedPrompt = "";
  const outcome = await runProjectAutoDream({
    ...runOptions,
    modelRegistry: mockModelRegistry((prompt) => {
      capturedPrompt = prompt;
      const anchor = firstAnchor(prompt);
      return JSON.stringify({
        operations: [{ action: "write", topic: "test-timeout", summary: "Set a test timeout", content: "Set a per-test timeout.", evidence: [anchor] }],
        globalOperations: [{ action: "write", topic: "verify-exit-codes", summary: "Verify exit codes", content: "Always verify command exit codes.", evidence: [anchor] }],
      });
    }),
  });

  assert.equal(outcome.status, "committed");
  assert.equal(outcome.operations, 1);
  assert.equal(outcome.globalSkipped, 1);
  assert.doesNotMatch(capturedPrompt, /Global MEMORY\.md|shared-cache-tip/);
  await assert.rejects(() => globalStore.read("verify-exit-codes"), /not found/);
  assert.equal(await fs.readFile(indexFile, "utf8"), indexBefore);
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
