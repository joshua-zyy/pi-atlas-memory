import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  autoDreamStatePath,
  registerAutoDream,
  runProjectAutoDream,
  type AutoDreamModelRegistry,
  type AutoDreamModelResult,
} from "../src/handlers/auto-dream.js";
import { loadMemoryConfig } from "../src/prompt-context.js";
import { projectId } from "../src/project.js";
import { readDreamCursor } from "../src/store/dream-cursor.js";
import { git } from "../src/store/local-git.js";
import { MemoryHistory } from "../src/store/memory-history.js";
import { StandingInstructions } from "../src/store/standing-instructions.js";
import { TopicStore } from "../src/store/topic-store.js";
import type { AutoDreamConfig } from "../src/types.js";
import { assistant, dreamFixture, NOW, session, user } from "./helpers/dream-fixtures.js";

const memoryGit = async (cwd: string, ...args: string[]) => (await git(args, { cwd, isolated: true })).stdout.toString();

function makeConfig(project: string, overrides: Partial<AutoDreamConfig> = {}): AutoDreamConfig {
  return {
    enabled: true,
    projects: [project],
    provider: "anthropic",
    modelId: "claude-haiku-4-5",
    reasoning: "off",
    minSessions: 2,
    cooldownHours: 12,
    retryBackoffMinutes: 60,
    startupDelayMs: 20,
    ...overrides,
  };
}

function mockRegistry(
  handler: (context: { systemPrompt?: string; messages: { role: "user"; content: string; timestamp: number }[] }, options?: { signal?: AbortSignal; maxTokens?: number; reasoning?: string }) => Promise<AutoDreamModelResult>,
  found = true,
): { registry: AutoDreamModelRegistry; calls: number; lastContext?: { systemPrompt?: string; messages: { role: "user"; content: string; timestamp: number }[] }; lastOptions?: { signal?: AbortSignal; maxTokens?: number; reasoning?: string } } {
  const tracker: {
    registry: AutoDreamModelRegistry;
    calls: number;
    lastContext?: { systemPrompt?: string; messages: { role: "user"; content: string; timestamp: number }[] };
    lastOptions?: { signal?: AbortSignal; maxTokens?: number; reasoning?: string };
  } = {
    calls: 0,
    registry: {
      find(provider, modelId) {
        return found ? { provider, id: modelId, contextWindow: 100_000 } : undefined;
      },
      streamSimple(_model, context, options) {
        tracker.calls++;
        tracker.lastContext = context;
        tracker.lastOptions = options;
        return { result: () => handler(context, options) };
      },
    },
  };
  return tracker;
}

async function setupProjectFixture(t: Parameters<Parameters<typeof test>[1]>[0]) {
  const f = await dreamFixture(t);
  await memoryGit(f.cwd, "init", "--quiet");
  const project = projectId(f.cwd)!;
  const projectDir = path.join(f.dataRoot, "projects", project);
  const history = new MemoryHistory(f.dataRoot);
  const store = new TopicStore(projectDir, history);
  await history.init();
  await session({ ...f, name: "sess-1111aaaa", entries: [user("How do we run checks?"), assistant("Run npm run check before commit.")] });
  await session({ ...f, name: "sess-2222bbbb", entries: [user("Where are migrations stored?"), assistant("Migrations live in db/migrations.")] });
  return { f, project, projectDir, history, store };
}

test("loadMemoryConfig validates autoDream allowlist, explicit model, and defaults", async t => {
  const f = await dreamFixture(t);
  await fs.mkdir(f.dataRoot, { recursive: true });

  await fs.writeFile(path.join(f.dataRoot, "config.json"), JSON.stringify({
    autoDream: { enabled: true, projects: ["*"], provider: "anthropic", modelId: "claude-haiku" },
  }));
  assert.throws(() => loadMemoryConfig(f.dataRoot), /wildcards/);

  await fs.writeFile(path.join(f.dataRoot, "config.json"), JSON.stringify({
    autoDream: { enabled: true, projects: ["repo-1234"], provider: "", modelId: "claude-haiku" },
  }));
  assert.throws(() => loadMemoryConfig(f.dataRoot), /provider/);

  await fs.writeFile(path.join(f.dataRoot, "config.json"), JSON.stringify({
    autoDream: { enabled: true, projects: ["repo-1234"], provider: "anthropic", modelId: "claude-haiku", reasoning: "ultra" },
  }));
  assert.throws(() => loadMemoryConfig(f.dataRoot), /reasoning/);

  await fs.writeFile(path.join(f.dataRoot, "config.json"), JSON.stringify({
    autoDream: { enabled: false, projects: ["*"] },
  }));
  assert.equal(loadMemoryConfig(f.dataRoot).autoDream, undefined);

  await fs.writeFile(path.join(f.dataRoot, "config.json"), JSON.stringify({
    autoDream: { enabled: true, projects: ["repo-1234"], provider: "anthropic", modelId: "claude-haiku" },
  }));
  const loaded = loadMemoryConfig(f.dataRoot);
  assert.deepEqual(loaded.autoDream, {
    enabled: true,
    projects: ["repo-1234"],
    provider: "anthropic",
    modelId: "claude-haiku",
    reasoning: "off",
    minSessions: 5,
    cooldownHours: 12,
    retryBackoffMinutes: 60,
    startupDelayMs: 3000,
  });
});

test("auto-dream commits write + patch in one commit, omits STANDING.md, ignores runtime state in Git, and supports undo", async t => {
  const { f, project, projectDir, history, store } = await setupProjectFixture(t);
  await store.create("build", "Build guide", "Run npm test.");
  const pins = new StandingInstructions(store.standingFile, undefined, undefined, undefined, history);
  await pins.add("SECRET_STANDING_RULE_DO_NOT_SEND");

  const mock = mockRegistry(async () => ({
    stopReason: "stop",
    content: [{
      type: "text",
      text: JSON.stringify({
        operations: [
          {
            action: "patch",
            topic: "build",
            old_text: "Run npm test.",
            new_text: "Run npm run check and npm test.",
            summary: "Build and check guide",
            evidence: ["[1111aaaa:L3]"],
          },
          {
            action: "write",
            topic: "migrations",
            summary: "Database migrations location",
            content: "Store SQL migrations under `db/migrations`.",
            evidence: ["[2222bbbb:L3]"],
          },
        ],
      }),
    }],
  }));

  const outcome = await runProjectAutoDream({
    dataRoot: f.dataRoot,
    sessionsDir: f.sessionsDir,
    cwd: f.cwd,
    project,
    currentSessionId: "current-session",
    history,
    config: makeConfig(project),
    modelRegistry: mock.registry,
    now: NOW,
  });

  assert.equal(outcome.status, "committed");
  assert.equal(outcome.operations, 2);
  assert.equal(mock.calls, 1);
  assert.equal("reasoning" in (mock.lastOptions ?? {}), false);
  assert.doesNotMatch(mock.lastContext!.messages[0].content, /SECRET_STANDING_RULE_DO_NOT_SEND/);
  assert.doesNotMatch(mock.lastContext!.messages[0].content, /STANDING\.md/);

  // Runtime state file exists and is ignored by MemoryHistory's .git/info/exclude.
  const stateRaw = JSON.parse(await fs.readFile(autoDreamStatePath(f.dataRoot, project), "utf8"));
  assert.equal(stateRaw.lastSuccessAt, NOW);
  assert.equal(stateRaw.retryAfter, undefined);
  assert.equal(await memoryGit(f.dataRoot, "status", "--porcelain"), "");

  // Cooldown prevents immediate re-run.
  const second = await runProjectAutoDream({
    dataRoot: f.dataRoot,
    sessionsDir: f.sessionsDir,
    cwd: f.cwd,
    project,
    currentSessionId: "current-session",
    history,
    config: makeConfig(project),
    modelRegistry: mock.registry,
    now: NOW + 60_000,
  });
  assert.deepEqual(second, { status: "skipped", reason: "cooldown" });
  assert.equal(mock.calls, 1);

  // /memory-undo reverts topics while preserving committed cursor.
  const cursorBytes = await fs.readFile(path.join(projectDir, "dream-cursor.json"));
  await history.undo(outcome.sha);
  assert.match(await store.read("build"), /Run npm test\.$/);
  await assert.rejects(store.read("migrations"), /not found/);
  assert.deepEqual(await fs.readFile(path.join(projectDir, "dream-cursor.json")), cursorBytes);
});

test("adapter ignoring abort past deadline is cut off, discards late result, and sets backoff", async t => {
  const { f, project, projectDir, history } = await setupProjectFixture(t);
  let resolvedLate = false;
  const mock = mockRegistry(async () => {
    await delay(180);
    resolvedLate = true;
    return {
      stopReason: "stop",
      content: [{
        type: "text",
        text: JSON.stringify({
          operations: [{ action: "write", topic: "late", summary: "Late", content: "Must not write.", evidence: ["[1111aaaa:L3]"] }],
        }),
      }],
    };
  });

  const outcome = await runProjectAutoDream({
    dataRoot: f.dataRoot,
    sessionsDir: f.sessionsDir,
    cwd: f.cwd,
    project,
    currentSessionId: "current-session",
    history,
    config: makeConfig(project),
    modelRegistry: mock.registry,
    now: NOW,
    timeoutMs: 40,
  });

  assert.equal(outcome.status, "failed");
  assert.match(outcome.reason, /timed out/);
  await delay(220);
  assert.equal(resolvedLate, true);
  assert.deepEqual((await readDreamCursor(projectDir, NOW)).files, {});
  const state = JSON.parse(await fs.readFile(autoDreamStatePath(f.dataRoot, project), "utf8"));
  assert.equal(state.retryAfter, NOW + 60 * 60_000);
  assert.equal(state.lastSuccessAt, undefined);
});

test("rejects error, length, empty, and toolCall responses without advancing cursor", async t => {
  const { f, project, projectDir, history } = await setupProjectFixture(t);
  const badResponses: AutoDreamModelResult[] = [
    { stopReason: "error", content: [{ type: "text", text: '{"operations":[]}' }] },
    { stopReason: "length", content: [{ type: "text", text: '{"operations":[]}' }] },
    { stopReason: "stop", content: [{ type: "text", text: "   " }] },
    { stopReason: "stop", content: [{ type: "toolCall" }, { type: "text", text: '{"operations":[]}' }] },
  ];

  for (const [index, bad] of badResponses.entries()) {
    const mock = mockRegistry(async () => bad);
    const outcome = await runProjectAutoDream({
      dataRoot: f.dataRoot,
      sessionsDir: f.sessionsDir,
      cwd: f.cwd,
      project,
      currentSessionId: "current-session",
      history,
      config: makeConfig(project),
      modelRegistry: mock.registry,
      now: NOW + index * 120 * 60_000,
    });
    assert.equal(outcome.status, "failed");
    assert.deepEqual((await readDreamCursor(projectDir, NOW)).files, {});
  }
});

test("one failing patch aborts the entire batch; valid empty operations commits cursor only", async t => {
  const { f, project, projectDir, history, store } = await setupProjectFixture(t);
  await store.create("existing", "Existing", "Line one.");

  const badBatch = mockRegistry(async () => ({
    stopReason: "stop",
    content: [{
      type: "text",
      text: JSON.stringify({
        operations: [
          { action: "write", topic: "fresh", summary: "Fresh", content: "Should not be written.", evidence: ["[1111aaaa:L3]"] },
          { action: "patch", topic: "existing", old_text: "MISSING", new_text: "Line two.", evidence: ["[2222bbbb:L3]"] },
        ],
      }),
    }],
  }));

  const failed = await runProjectAutoDream({
    dataRoot: f.dataRoot,
    sessionsDir: f.sessionsDir,
    cwd: f.cwd,
    project,
    currentSessionId: "current-session",
    history,
    config: makeConfig(project),
    modelRegistry: badBatch.registry,
    now: NOW,
  });
  assert.equal(failed.status, "failed");
  await assert.rejects(store.read("fresh"), /not found/);
  assert.deepEqual((await readDreamCursor(projectDir, NOW)).files, {});

  const emptyBatch = mockRegistry(async () => ({
    stopReason: "stop",
    content: [{ type: "text", text: '{"operations":[]}' }],
  }));
  const committed = await runProjectAutoDream({
    dataRoot: f.dataRoot,
    sessionsDir: f.sessionsDir,
    cwd: f.cwd,
    project,
    currentSessionId: "current-session",
    history,
    config: makeConfig(project, { reasoning: "low" }),
    modelRegistry: emptyBatch.registry,
    now: NOW + 120 * 60_000,
  });
  assert.equal(committed.status, "committed");
  assert.equal(committed.operations, 0);
  assert.equal(emptyBatch.lastOptions?.reasoning, "low");
  assert.equal(Object.keys((await readDreamCursor(projectDir, NOW)).files).length, 2);
});

test("scheduler triggers only on interactive startup when idle and cancels on session_shutdown", async t => {
  const { f, project, history } = await setupProjectFixture(t);
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => void>();
  const notifications: string[] = [];
  let resolveNotify!: () => void;
  const notified = new Promise<void>(resolve => { resolveNotify = resolve; });
  const mock = mockRegistry(async () => ({
    stopReason: "stop",
    content: [{
      type: "text",
      text: JSON.stringify({
        operations: [{ action: "write", topic: "auto", summary: "Auto topic", content: "Captured.", evidence: ["[1111aaaa:L3]"] }],
      }),
    }],
  }));

  registerAutoDream(
    { on: (event: string, fn: (e: unknown, ctx: ExtensionContext) => void) => { handlers.set(event, fn); } } as unknown as ExtensionAPI,
    f.dataRoot,
    f.sessionsDir,
    history,
    makeConfig(project, { startupDelayMs: 30 }),
  );

  const makeCtx = (overrides: { hasUI?: boolean; idle?: boolean } = {}) => ({
    cwd: f.cwd,
    hasUI: overrides.hasUI ?? true,
    isIdle: () => overrides.idle ?? true,
    sessionManager: { getSessionId: () => "live-session" },
    modelRegistry: mock.registry,
    ui: { notify: (msg: string) => { notifications.push(msg); resolveNotify(); } },
  }) as unknown as ExtensionContext;

  // Non-startup, headless, and busy sessions do not trigger.
  handlers.get("session_start")!({ type: "session_start", reason: "new" }, makeCtx());
  handlers.get("session_start")!({ type: "session_start", reason: "startup" }, makeCtx({ hasUI: false }));
  handlers.get("session_start")!({ type: "session_start", reason: "startup" }, makeCtx({ idle: false }));
  await delay(60);
  assert.equal(mock.calls, 0);

  // Shutdown cancels pending startup timer before it fires.
  handlers.get("session_start")!({ type: "session_start", reason: "startup" }, makeCtx());
  handlers.get("session_shutdown")!({ type: "session_shutdown" }, makeCtx());
  await delay(60);
  assert.equal(mock.calls, 0);

  // Interactive idle startup triggers and notifies on commit.
  handlers.get("session_start")!({ type: "session_start", reason: "startup" }, makeCtx());
  const waitAbort = new AbortController();
  try {
    await Promise.race([
      notified,
      delay(5000, undefined, { signal: waitAbort.signal }).then(() => { throw new Error("Timed out waiting for Auto-Dream notification"); }),
    ]);
  } finally {
    waitAbort.abort();
  }
  assert.equal(mock.calls, 1);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0], /Auto-Dream updated 1 project topic/);
});
