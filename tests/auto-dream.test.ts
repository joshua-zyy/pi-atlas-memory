import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  autoDreamStatePath,
  isProjectEligible,
  parseAutoDreamResponse,
  registerAutoDream,
  runProjectAutoDream,
  type AutoDreamModelRef,
  type AutoDreamModelRegistry,
  type AutoDreamModelResult,
} from "../src/handlers/auto-dream.js";
import { loadMemoryConfig } from "../src/prompt-context.js";
import { projectId, repositoryRoot } from "../src/project.js";
import { readDreamCursor } from "../src/store/dream-cursor.js";
import { git } from "../src/store/local-git.js";
import { MemoryHistory } from "../src/store/memory-history.js";
import { StandingInstructions } from "../src/store/standing-instructions.js";
import { TopicStore } from "../src/store/topic-store.js";
import type { AutoDreamConfig } from "../src/types.js";
import { assistant, dreamFixture, NOW, session, user } from "./helpers/dream-fixtures.js";

const memoryGit = async (cwd: string, ...args: string[]) => (await git(args, { cwd, isolated: true })).stdout.toString();

async function waitFor(promise: Promise<void>, label: string, ms = 5000): Promise<void> {
  const ac = new AbortController();
  try {
    await Promise.race([
      promise,
      delay(ms, undefined, { signal: ac.signal }).then(() => { throw new Error(`Timed out waiting for ${label}`); }),
    ]);
  } finally {
    ac.abort();
  }
}

function makeConfig(overrides: Partial<AutoDreamConfig> = {}): AutoDreamConfig {
  return {
    enabled: true,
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
  handler: (context: { systemPrompt?: string; messages: { role: "user"; content: string; timestamp: number }[] }, options?: { signal?: AbortSignal; maxTokens?: number; reasoning?: string }, model?: unknown) => Promise<AutoDreamModelResult>,
  found = true,
) {
  const tracker: {
    registry: AutoDreamModelRegistry;
    calls: number;
    lastModel?: unknown;
    lastContext?: { systemPrompt?: string; messages: { role: "user"; content: string; timestamp: number }[] };
    lastOptions?: { signal?: AbortSignal; maxTokens?: number; reasoning?: string };
  } = {
    calls: 0,
    registry: {
      find(provider, modelId) {
        return found ? { provider, id: modelId, contextWindow: 100_000 } : undefined;
      },
      streamSimple(model, context, options) {
        tracker.calls++;
        tracker.lastModel = model;
        tracker.lastContext = context;
        tracker.lastOptions = options;
        return { result: () => handler(context, options, model) };
      },
    },
  };
  return tracker;
}

async function setupProjectFixture(t: Parameters<Parameters<typeof test>[1]>[0], initHistory = true) {
  const f = await dreamFixture(t);
  await memoryGit(f.cwd, "init", "--quiet");
  const project = projectId(f.cwd)!;
  const projectDir = path.join(f.dataRoot, "projects", project);
  const history = new MemoryHistory(f.dataRoot);
  const store = new TopicStore(projectDir, history);
  if (initHistory) await history.init();
  await session({ ...f, name: "sess-1111aaaa", entries: [user("How do we run checks?"), assistant("Run npm run check before commit.")] });
  await session({ ...f, name: "sess-2222bbbb", entries: [user("Where are migrations stored?"), assistant("Migrations live in db/migrations.")] });
  return { f, project, projectDir, history, store };
}

test("loadMemoryConfig supports minimal zero-config autoDream and validates optional overrides", async t => {
  const f = await dreamFixture(t);
  await fs.mkdir(f.dataRoot, { recursive: true });

  // Omitted autoDream means unconfigured (eligible for one-time onboarding).
  await fs.writeFile(path.join(f.dataRoot, "config.json"), JSON.stringify({}));
  assert.equal(loadMemoryConfig(f.dataRoot).autoDream, undefined);

  // Explicit enabled: false persists opt-out.
  await fs.writeFile(path.join(f.dataRoot, "config.json"), JSON.stringify({ autoDream: { enabled: false } }));
  assert.equal(loadMemoryConfig(f.dataRoot).autoDream?.enabled, false);

  // Minimal enabled: true enables all Git projects + follow current model.
  await fs.writeFile(path.join(f.dataRoot, "config.json"), JSON.stringify({ autoDream: { enabled: true } }));
  assert.deepEqual(loadMemoryConfig(f.dataRoot).autoDream, {
    enabled: true,
    reasoning: "off",
    minSessions: 5,
    cooldownHours: 12,
    retryBackoffMinutes: 60,
    startupDelayMs: 3000,
  });

  // Reject '*' wildcard, unpaired provider/modelId, and invalid reasoning.
  await fs.writeFile(path.join(f.dataRoot, "config.json"), JSON.stringify({
    autoDream: { enabled: true, projects: ["*"] },
  }));
  assert.throws(() => loadMemoryConfig(f.dataRoot), /Omit autoDream\.projects/);

  await fs.writeFile(path.join(f.dataRoot, "config.json"), JSON.stringify({
    autoDream: { enabled: true, provider: "anthropic" },
  }));
  assert.throws(() => loadMemoryConfig(f.dataRoot), /set together/);

  await fs.writeFile(path.join(f.dataRoot, "config.json"), JSON.stringify({
    autoDream: { enabled: true, reasoning: "ultra" },
  }));
  assert.throws(() => loadMemoryConfig(f.dataRoot), /reasoning/);
});

test("project scope defaults to all Git repos, accepts paths or IDs, and honors excludeProjects", async t => {
  const { f, project } = await setupProjectFixture(t, false);
  assert.equal(isProjectEligible(makeConfig(), project), true);
  assert.equal(isProjectEligible(makeConfig({ projects: [f.cwd] }), project), true);
  assert.equal(isProjectEligible(makeConfig({ projects: [project] }), project), true);
  assert.equal(isProjectEligible(makeConfig({ projects: ["other-repo-9999"] }), project), false);
  assert.equal(isProjectEligible(makeConfig({ excludeProjects: [f.cwd] }), project), false);
  assert.equal(isProjectEligible(makeConfig({ projects: [f.cwd], excludeProjects: [project] }), project), false);
});

test("auto-initializes local Git history, follows current session model by default, and locks explicit model", async t => {
  const { f, project, history } = await setupProjectFixture(t, false);
  assert.equal(await history.head(), undefined);

  const sessionModel: AutoDreamModelRef = { provider: "openai", id: "gpt-5.4", contextWindow: 128_000 };
  const mock = mockRegistry(async () => ({
    stopReason: "stop",
    content: [{
      type: "text",
      text: JSON.stringify({
        operations: [{ action: "write", topic: "checks", summary: "Run checks", content: "Run npm run check.", evidence: ["[1111aaaa:L3]"] }],
      }),
    }],
  }), false);

  // Explicit model missing must fail without falling back to sessionModel.
  const lockedFail = await runProjectAutoDream({
    dataRoot: f.dataRoot,
    sessionsDir: f.sessionsDir,
    cwd: f.cwd,
    project,
    currentSessionId: "current-session",
    history,
    config: makeConfig({ provider: "missing", modelId: "nope" }),
    modelRegistry: mock.registry,
    currentModel: sessionModel,
    now: NOW,
  });
  assert.equal(lockedFail.status, "failed");
  assert.match(lockedFail.reason, /model-not-found/);
  assert.equal(mock.calls, 0);
  // History was auto-initialized safely during preflight.
  assert.ok(await history.head());

  // Omitting provider/modelId follows sessionModel directly.
  const followOk = await runProjectAutoDream({
    dataRoot: f.dataRoot,
    sessionsDir: f.sessionsDir,
    cwd: f.cwd,
    project,
    currentSessionId: "current-session",
    history,
    config: makeConfig({ provider: undefined, modelId: undefined }),
    modelRegistry: mock.registry,
    currentModel: sessionModel,
    now: NOW + 120 * 60_000,
  });
  assert.equal(followOk.status, "committed");
  assert.equal(mock.lastModel, sessionModel);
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
    config: makeConfig(),
    modelRegistry: mock.registry,
    now: NOW,
  });

  assert.equal(outcome.status, "committed");
  assert.equal(outcome.operations, 2);
  assert.equal(mock.calls, 1);
  assert.equal("reasoning" in (mock.lastOptions ?? {}), false);
  assert.doesNotMatch(mock.lastContext!.messages[0].content, /SECRET_STANDING_RULE_DO_NOT_SEND/);
  assert.doesNotMatch(mock.lastContext!.messages[0].content, /STANDING\.md/);

  const stateRaw = JSON.parse(await fs.readFile(autoDreamStatePath(f.dataRoot, project), "utf8"));
  assert.equal(stateRaw.lastSuccessAt, NOW);
  assert.equal(stateRaw.retryAfter, undefined);
  assert.equal(await memoryGit(f.dataRoot, "status", "--porcelain"), "");

  const second = await runProjectAutoDream({
    dataRoot: f.dataRoot,
    sessionsDir: f.sessionsDir,
    cwd: f.cwd,
    project,
    currentSessionId: "current-session",
    history,
    config: makeConfig(),
    modelRegistry: mock.registry,
    now: NOW + 60_000,
  });
  assert.deepEqual(second, { status: "skipped", reason: "cooldown" });
  assert.equal(mock.calls, 1);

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
    config: makeConfig(),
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
      config: makeConfig(),
      modelRegistry: mock.registry,
      now: NOW + index * 120 * 60_000,
    });
    assert.equal(outcome.status, "failed");
    assert.deepEqual((await readDreamCursor(projectDir, NOW)).files, {});
  }
});

test("parseAutoDreamResponse accepts a single JSON markdown fence but rejects surrounding prose", () => {
  const payload = JSON.stringify({
    operations: [{ action: "write", topic: "build-and-ci", summary: "Run checks.", content: "Run npm run check.", evidence: ["[1111aaaa:L3]"] }],
  });

  const jsonFenced = parseAutoDreamResponse(
    { stopReason: "stop", content: [{ type: "text", text: `\`\`\`json\n${payload}\n\`\`\`` }] },
    ["[1111aaaa:L3]"],
  );
  assert.equal(jsonFenced.length, 1);
  assert.equal(jsonFenced[0].topic, "build-and-ci");

  const plainFenced = parseAutoDreamResponse(
    { stopReason: "stop", content: [{ type: "text", text: "```\r\n{\"operations\":[]}\r\n```" }] },
    ["[1111aaaa:L3]"],
  );
  assert.deepEqual(plainFenced, []);

  assert.throws(
    () => parseAutoDreamResponse(
      { stopReason: "stop", content: [{ type: "text", text: `Here is the result:\n\`\`\`json\n${payload}\n\`\`\`` }] },
      ["[1111aaaa:L3]"],
    ),
    /not valid JSON/,
  );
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
    config: makeConfig(),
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
    config: makeConfig({ reasoning: "low" }),
    modelRegistry: emptyBatch.registry,
    now: NOW + 120 * 60_000,
  });
  assert.equal(committed.status, "committed");
  assert.equal(committed.operations, 0);
  assert.equal(emptyBatch.lastOptions?.reasoning, "low");
  assert.equal(Object.keys((await readDreamCursor(projectDir, NOW)).files).length, 2);
});

test("scheduler triggers only on interactive startup when idle and cancels on session_shutdown", async t => {
  const { f, history } = await setupProjectFixture(t);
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
    makeConfig({ startupDelayMs: 30 }),
    { now: NOW },
  );

  const makeCtx = (overrides: { hasUI?: boolean; idle?: boolean } = {}) => ({
    cwd: f.cwd,
    hasUI: overrides.hasUI ?? true,
    isIdle: () => overrides.idle ?? true,
    sessionManager: { getSessionId: () => "live-session" },
    modelRegistry: mock.registry,
    ui: { notify: (msg: string) => { notifications.push(msg); resolveNotify(); } },
  }) as unknown as ExtensionContext;

  handlers.get("session_start")!({ type: "session_start", reason: "new" }, makeCtx());
  handlers.get("session_start")!({ type: "session_start", reason: "startup" }, makeCtx({ hasUI: false }));
  handlers.get("session_start")!({ type: "session_start", reason: "startup" }, makeCtx({ idle: false }));
  await delay(60);
  assert.equal(mock.calls, 0);

  handlers.get("session_start")!({ type: "session_start", reason: "startup" }, makeCtx());
  handlers.get("session_shutdown")!({ type: "session_shutdown" }, makeCtx());
  await delay(60);
  assert.equal(mock.calls, 0);

  handlers.get("session_start")!({ type: "session_start", reason: "startup" }, makeCtx());
  await waitFor(notified, "Auto-Dream notification");
  assert.equal(mock.calls, 1);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0], /Auto-Dream updated 1 project topic/);
});

test("one-time onboarding enables, persists config, auto-inits history, and supports permanent opt-out or cancel", async t => {
  // 1) Opt-in for this project only (also verifies auto history init & follow ctx.model).
  const first = await setupProjectFixture(t, false);
  const handlers1 = new Map<string, (event: unknown, ctx: ExtensionContext) => void>();
  let resolveNotify!: () => void;
  const notified = new Promise<void>(resolve => { resolveNotify = resolve; });
  const mock1 = mockRegistry(async () => ({
    stopReason: "stop",
    content: [{
      type: "text",
      text: JSON.stringify({
        operations: [{ action: "write", topic: "first", summary: "First", content: "Saved after onboarding.", evidence: ["[1111aaaa:L3]"] }],
      }),
    }],
  }));
  registerAutoDream(
    { on: (event: string, fn: (e: unknown, ctx: ExtensionContext) => void) => { handlers1.set(event, fn); } } as unknown as ExtensionAPI,
    first.f.dataRoot,
    first.f.sessionsDir,
    first.history,
    undefined,
    { onboardingDelayMs: 20, onboardingMinSessions: 2, now: NOW },
  );
  let selectCalls = 0;
  handlers1.get("session_start")!({ type: "session_start", reason: "startup" }, {
    cwd: first.f.cwd,
    hasUI: true,
    isIdle: () => true,
    sessionManager: { getSessionId: () => "live-1" },
    model: { provider: "openai", id: "gpt-5.4", contextWindow: 128_000 },
    modelRegistry: mock1.registry,
    ui: {
      select: async (_title: string, opts: string[]) => { selectCalls++; return opts[1]; },
      notify: () => resolveNotify(),
    },
  } as unknown as ExtensionContext);
  await waitFor(notified, "onboarding auto-dream commit");
  assert.equal(selectCalls, 1);
  assert.ok(await first.history.head());
  const saved1 = JSON.parse(await fs.readFile(path.join(first.f.dataRoot, "config.json"), "utf8"));
  assert.deepEqual(saved1.autoDream, { enabled: true, projects: [repositoryRoot(first.f.cwd)] });

  // 2) Dismiss with Esc writes nothing; choosing disable writes enabled:false and stops prompting.
  const second = await setupProjectFixture(t, false);
  const handlers2 = new Map<string, (event: unknown, ctx: ExtensionContext) => void>();
  registerAutoDream(
    { on: (event: string, fn: (e: unknown, ctx: ExtensionContext) => void) => { handlers2.set(event, fn); } } as unknown as ExtensionAPI,
    second.f.dataRoot,
    second.f.sessionsDir,
    second.history,
    undefined,
    { onboardingDelayMs: 20, onboardingMinSessions: 2, now: NOW },
  );
  let promptCount = 0;
  let resolvePrompt!: () => void;
  let prompted = new Promise<void>(resolve => { resolvePrompt = resolve; });
  const makePromptCtx = (pick: (opts: string[]) => string | undefined) => ({
    cwd: second.f.cwd,
    hasUI: true,
    isIdle: () => true,
    sessionManager: { getSessionId: () => "live-2" },
    modelRegistry: mock1.registry,
    ui: {
      select: async (_title: string, opts: string[]) => {
        promptCount++;
        const res = pick(opts);
        resolvePrompt();
        return res;
      },
      notify: () => {},
    },
  }) as unknown as ExtensionContext;

  handlers2.get("session_start")!({ type: "session_start", reason: "startup" }, makePromptCtx(() => undefined));
  await waitFor(prompted, "esc onboarding prompt");
  await delay(40);
  await assert.rejects(fs.access(path.join(second.f.dataRoot, "config.json")), { code: "ENOENT" });

  prompted = new Promise<void>(resolve => { resolvePrompt = resolve; });
  handlers2.get("session_start")!({ type: "session_start", reason: "startup" }, makePromptCtx(opts => opts[2]));
  await waitFor(prompted, "disable onboarding prompt");
  await delay(60);
  const saved2 = JSON.parse(await fs.readFile(path.join(second.f.dataRoot, "config.json"), "utf8"));
  assert.deepEqual(saved2.autoDream, { enabled: false });

  // Third startup must not prompt again.
  handlers2.get("session_start")!({ type: "session_start", reason: "startup" }, makePromptCtx(opts => opts[0]));
  await delay(80);
  assert.equal(promptCount, 2);
});
