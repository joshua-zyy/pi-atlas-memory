import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { autoDreamStatePath } from "../../src/handlers/auto-dream.js";
import { formatMemoryStatus, registerMemoryStatusCommand, type MemoryStatusDeps } from "../../src/handlers/memory-status.js";
import { projectId } from "../../src/project.js";
import { saveAutoDreamConfig } from "../../src/prompt-context.js";
import { DatabaseManager } from "../../src/store/db.js";
import { AtomicLockCoordinator } from "../../src/store/atomic-lock-coordinator.js";
import { git } from "../../src/store/local-git.js";
import { MemoryHistory } from "../../src/store/memory-history.js";
import { indexSession } from "../../src/store/session-indexer.js";
import { StandingInstructions } from "../../src/store/standing-instructions.js";
import { TopicStore } from "../../src/store/topic-store.js";

async function tempDir(t: test.TestContext): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-memory-status-test-"));
  t.after(async () => {
    AtomicLockCoordinator.closeHandles();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });
  return dir;
}

function makeDeps(dataRoot: string, db: DatabaseManager, now?: () => number): MemoryStatusDeps {
  const history = new MemoryHistory(dataRoot);
  const globalStore = new TopicStore(path.join(dataRoot, "global"), history);
  const globalStanding = new StandingInstructions(globalStore.standingFile, undefined, undefined, history);
  return {
    dataRoot,
    globalStore,
    globalStanding,
    projectFor: (cwd) => {
      const id = projectId(cwd);
      if (!id) return undefined;
      const store = new TopicStore(path.join(dataRoot, "projects", id), history);
      return { id, store, standing: new StandingInstructions(store.standingFile, undefined, undefined, history) };
    },
    history,
    db,
    now,
  };
}

test("/memory-status is read-only on an empty non-Git directory and does not create sessions.db or .git", async (t) => {
  const root = await tempDir(t);
  const dataRoot = path.join(root, "data");
  const workDir = path.join(root, "plain-dir");
  await fs.mkdir(workDir, { recursive: true });
  const db = new DatabaseManager(dataRoot);
  try {
    const report = await formatMemoryStatus(workDir, makeDeps(dataRoot, db));
    assert.match(report, /Project: .* \(0\/30 topics, 0\/20 pins\)/);
    assert.match(report, /Global: 0\/30 topics, 0\/20 pins/);
    assert.match(report, /Auto-Dream: not configured/);
    assert.match(report, /History: not initialized/);
    assert.match(report, /Session index: not created yet/);
    assert.match(report, /References: skipped \(not in a Git checkout\)/);
    assert.equal(db.exists(), false);
    await assert.rejects(fs.access(path.join(dataRoot, ".git")), { code: "ENOENT" });
  } finally {
    db.close();
  }
});

test("/memory-status reports counts, Auto-Dream state, history HEAD, session index, and broken references", async (t) => {
  const root = await tempDir(t);
  const dataRoot = path.join(root, "data");
  const repo = path.join(root, "repo");
  await fs.mkdir(repo, { recursive: true });
  await git(["init", "--quiet"], { cwd: repo, isolated: true });
  await fs.writeFile(path.join(repo, "README.md"), "# demo\n");

  const db = new DatabaseManager(dataRoot);
  try {
    const deps = makeDeps(dataRoot, db, () => Date.parse("2026-12-09T10:00:00Z"));

    const project = deps.projectFor(repo)!;
    await deps.globalStore.create("cli-tip", "Global CLI tip", "Use --test-timeout=30000.");
    await deps.globalStanding.add("Always run npm run check before committing.");
    await project.store.create("stale-doc", "References missing file", "Update `./src/deleted-file.ts` when changing routes.");
    await project.standing.add("Never push without approval.");
    await deps.history.init();

    await saveAutoDreamConfig(dataRoot, { enabled: true, promoteGlobal: true });
    const stateFile = autoDreamStatePath(dataRoot, project.id);
    await fs.mkdir(path.dirname(stateFile), { recursive: true });
    await fs.writeFile(stateFile, JSON.stringify({
      lastStatus: "failed",
      lastSuccessAt: Date.parse("2026-12-09T08:00:00Z"),
      lastCommitSha: "abcdef1234567890",
      retryAfter: Date.parse("2026-12-09T11:00:00Z"),
      consecutiveFailures: 2,
      lastError: "model timeout\nretrying later",
    }));

    indexSession(db, {
      id: "s1",
      project: "repo",
      cwd: repo,
      startedAt: "2026-12-09T09:00:00Z",
      endedAt: null,
      messages: [{ id: "m1", role: "user", content: "hello", timestamp: "2026-12-09T09:00:00Z" }],
    });

    const report = await formatMemoryStatus(repo, deps);
    assert.match(report, new RegExp(`Project: ${project.id} \\(1/30 topics, 1/20 pins\\)`));
    assert.match(report, /Global: 1\/30 topics, 1\/20 pins/);
    assert.match(report, /Auto-Dream: enabled \(follow session model, reasoning: follow session, global promotion: on\)/);
    assert.match(report, /Last commit: abcdef1 at 2026-12-09T08:00:00Z/);
    assert.match(report, /Last failure until 2026-12-09T11:00:00Z \(failures: 2\): model timeout retrying later/);
    assert.match(report, /History: enabled \(HEAD [0-9a-f]{7}\)/);
    assert.match(report, /Session index: 1 sessions, 1 messages/);
    assert.match(report, /References: 1 issue\(s\)/);
    assert.match(report, /src\/deleted-file\.ts/);

    let registered: { handler: (args: string, ctx: any) => Promise<void> } | undefined;
    registerMemoryStatusCommand({ registerCommand: (_name: string, cmd: any) => { registered = cmd; } }, deps);
    const notifications: [string, string][] = [];
    const ctx = { cwd: repo, ui: { notify: (msg: string, level: string) => notifications.push([msg, level]) } };
    await registered!.handler("unexpected", ctx);
    assert.deepEqual(notifications[0], ["Usage: /memory-status", "warning"]);
    await registered!.handler("", ctx);
    assert.equal(notifications[1][1], "info");
    assert.match(notifications[1][0], /Pi Atlas Memory status/);

    await saveAutoDreamConfig(dataRoot, { enabled: true, promoteGlobal: true, reasoning: "high" });
    const explicitReasoningReport = await formatMemoryStatus(repo, deps);
    assert.match(explicitReasoningReport, /Auto-Dream: enabled \(follow session model, reasoning: high, global promotion: on\)/);

    // Closed DatabaseManager must read an existing sessions.db strictly read-only (no write handle opened).
    db.close();
    const unopenedDb = new DatabaseManager(dataRoot);
    const readOnlyReport = await formatMemoryStatus(repo, makeDeps(dataRoot, unopenedDb, () => Date.parse("2026-12-09T10:00:00Z")));
    assert.match(readOnlyReport, /Session index: 1 sessions, 1 messages/);
    assert.equal(unopenedDb.getLastRecovery(), null);
  } finally {
    db.close();
  }
});
