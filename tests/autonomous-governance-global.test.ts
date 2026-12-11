import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import {
  autoDreamStatePath,
  runProjectAutoDream,
  type AutoDreamRuntimeState,
} from "../src/handlers/auto-dream.js";
import { projectId } from "../src/project.js";
import { DEFAULT_AUTO_DREAM_CONFIG } from "../src/prompt-context.js";
import { readDreamCursor } from "../src/store/dream-cursor.js";
import { git } from "../src/store/local-git.js";
import { MemoryHistory } from "../src/store/memory-history.js";
import { TopicStore } from "../src/store/topic-store.js";
import { assistant, dreamFixture, NOW, session, user } from "./helpers/dream-fixtures.js";
import { firstAnchor, initRepo, mockModelRegistry, setupGovernanceRun } from "./helpers/governance-fixtures.js";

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
  await h.undoWithDetails(outcome.sha);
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
