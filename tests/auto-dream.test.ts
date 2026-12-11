import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  autoDreamJournalPath,
  autoDreamStatePath,
  isProjectEligible,
  parseAutoDreamPayload,
  registerAutoDream,
  runProjectAutoDream,
  type AutoDreamModelRef,
  type AutoDreamModelRegistry,
  type AutoDreamModelResult,
} from "../src/handlers/auto-dream.js";
import { loadMemoryConfig } from "../src/prompt-context.js";
import { projectId } from "../src/project.js";
import { readDreamCursor } from "../src/store/dream-cursor.js";
import { git } from "../src/store/local-git.js";
import { MemoryHistory, type BatchJournal } from "../src/store/memory-history.js";
import { StandingInstructions } from "../src/store/standing-instructions.js";
import { TopicStore } from "../src/store/topic-store.js";
import type { AutoDreamConfig } from "../src/types.js";
import { assistant, dreamFixture, NOW, session, user } from "./helpers/dream-fixtures.js";

const memoryGit = async (cwd: string, ...args: string[]) => (await git(args, { cwd, isolated: true })).stdout.toString();
const emptyResponse: AutoDreamModelResult = { stopReason: "stop", content: [{ type: "text", text: '{"operations":[]}' }] };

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

  // Minimal enabled: true enables all Git projects + follow current model and thinking level.
  await fs.writeFile(path.join(f.dataRoot, "config.json"), JSON.stringify({ autoDream: { enabled: true } }));
  assert.deepEqual(loadMemoryConfig(f.dataRoot).autoDream, {
    enabled: true,
    minSessions: 5,
    cooldownHours: 12,
    retryBackoffMinutes: 60,
    startupDelayMs: 3000,
  });

  // Explicit reasoning override is preserved.
  await fs.writeFile(path.join(f.dataRoot, "config.json"), JSON.stringify({ autoDream: { enabled: true, reasoning: "medium" } }));
  assert.equal(loadMemoryConfig(f.dataRoot).autoDream?.reasoning, "medium");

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

test("linked worktree of a separate Git directory skips Auto-Dream without changing existing project IDs", async t => {
  const f = await dreamFixture(t);
  const main = path.join(f.root, "main-repo");
  const shared = path.join(f.root, "git-storage");
  const linked = path.join(f.root, "linked");
  await fs.mkdir(main);
  await memoryGit(main, "init", "--quiet");
  const mainProject = projectId(main)!;
  await memoryGit(main, "init", "--quiet", "--separate-git-dir", shared);
  await memoryGit(main, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "--allow-empty", "-m", "fixture");
  await memoryGit(main, "worktree", "add", "--detach", linked);

  assert.equal(projectId(main), mainProject);
  const linkedProject = projectId(linked)!;
  const history = new MemoryHistory(f.dataRoot);
  const mock = mockRegistry(async () => emptyResponse);
  for (const name of ["wt-1111aaaa", "wt-2222bbbb"]) {
    await session({ ...f, cwd: linked, name, entries: [user("Build?"), assistant("Run npm test.")] });
  }
  const outcome = await runProjectAutoDream({
    dataRoot: f.dataRoot, sessionsDir: f.sessionsDir, cwd: linked, project: linkedProject,
    currentSessionId: "live-session", history, config: makeConfig({ excludeProjects: [main] }), modelRegistry: mock.registry, now: NOW,
  });
  assert.deepEqual(outcome, { status: "skipped", reason: "not-eligible" });
  const rawIdOutcome = await runProjectAutoDream({
    dataRoot: f.dataRoot, sessionsDir: f.sessionsDir, cwd: linked, project: linkedProject,
    currentSessionId: "live-session", history, config: makeConfig({ excludeProjects: [mainProject] }), modelRegistry: mock.registry, now: NOW,
  });
  assert.deepEqual(rawIdOutcome, { status: "skipped", reason: "ambiguous-worktree" });
  assert.equal(mock.calls, 0);
  assert.equal(await history.enabled(), false);

  // Even when the separate Git directory is itself named ".git", path exclusion matches via commonGitDir.
  const mainDot = path.join(f.root, "main-dot");
  const sharedDot = path.join(f.root, "metadata", ".git");
  const linkedDot = path.join(f.root, "linked-dot");
  await fs.mkdir(mainDot);
  await fs.mkdir(path.dirname(sharedDot), { recursive: true });
  await memoryGit(mainDot, "init", "--quiet", "--separate-git-dir", sharedDot);
  await memoryGit(mainDot, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "--allow-empty", "-m", "fixture");
  await memoryGit(mainDot, "worktree", "add", "--detach", linkedDot);
  const linkedDotProject = projectId(linkedDot)!;
  for (const name of ["wtd-1111aaaa", "wtd-2222bbbb"]) {
    await session({ ...f, cwd: linkedDot, name, entries: [user("Build?"), assistant("Run npm test.")] });
  }
  const dotOutcome = await runProjectAutoDream({
    dataRoot: f.dataRoot, sessionsDir: f.sessionsDir, cwd: linkedDot, project: linkedDotProject,
    currentSessionId: "live-session", history, config: makeConfig({ excludeProjects: [mainDot] }), modelRegistry: mock.registry, now: NOW,
  });
  assert.deepEqual(dotOutcome, { status: "skipped", reason: "not-eligible" });
  assert.equal(mock.calls, 0);
});

test("non-Git directories skip Auto-Dream and are not scheduled for onboarding or background runs", async t => {
  const f = await dreamFixture(t);
  const project = projectId(f.cwd)!;
  const history = new MemoryHistory(f.dataRoot);
  const mock = mockRegistry(async () => emptyResponse);
  for (const name of ["local-1111aaaa", "local-2222bbbb"]) {
    await session({ ...f, name, entries: [user("What is the build command?"), assistant("Run npm run build.")] });
  }

  const scheduled = t.mock.fn(() => "live-session");
  const ctx = { cwd: f.cwd, hasUI: true, sessionManager: { getSessionId: scheduled } } as unknown as ExtensionContext;
  for (const config of [undefined, makeConfig()]) {
    const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => void>();
    registerAutoDream(
      { on: handlers.set.bind(handlers) } as unknown as ExtensionAPI,
      f.dataRoot, f.sessionsDir, history, config, { onboardingDelayMs: 20, onboardingMinSessions: 2, now: NOW },
    );
    handlers.get("session_start")!({ reason: "startup" }, ctx);
    handlers.get("session_shutdown")!({}, ctx);
  }
  const outcome = await runProjectAutoDream({
    ...f, project, currentSessionId: "live-session", history, config: makeConfig(), modelRegistry: mock.registry, now: NOW,
  });
  assert.deepEqual(outcome, { status: "skipped", reason: "not-a-git-repository" });
  assert.equal(scheduled.mock.callCount(), 0);
  assert.equal(mock.calls, 0);
  await assert.rejects(fs.access(f.dataRoot), { code: "ENOENT" });
});

test("auto-initializes local Git history only with an available model, and follows the current model when not locked", async t => {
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
  await assert.rejects(fs.access(path.join(f.dataRoot, ".git")), { code: "ENOENT" });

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
  assert.ok(await history.head());
});

test("recovers an interrupted batch even when the configured model is unavailable", async t => {
  const { f, project, projectDir, history, store } = await setupProjectFixture(t);
  await store.create("build", "Build guide", "Run npm test.");
  const file = path.join(projectDir, "topics", "build.md");
  const before = await fs.readFile(file, "utf8");
  const after = before.replace("Run npm test.", "Interrupted batch draft.");
  const baselineHead = (await history.head())!;
  const rel = `projects/${project}/topics/build.md`;
  const journalFile = autoDreamJournalPath(f.dataRoot, project);
  const journal: BatchJournal = {
    version: 1, baselineHead, commitSubject: "memory: interrupted auto-dream fixture",
    files: [{ path: rel, before, after }],
  };
  await fs.mkdir(path.dirname(journalFile), { recursive: true });
  await fs.writeFile(journalFile, JSON.stringify(journal));
  await fs.writeFile(file, after);
  await memoryGit(f.dataRoot, "add", "--", rel);

  const mock = mockRegistry(async () => emptyResponse, false);
  const outcome = await runProjectAutoDream({
    ...f, project, currentSessionId: "live-session", history, config: makeConfig(), modelRegistry: mock.registry, now: NOW,
  });
  assert.equal(outcome.status, "failed");
  assert.match(outcome.reason, /model-not-found/);
  assert.equal(mock.calls, 0);
  assert.equal(await fs.readFile(file, "utf8"), before);
  assert.equal(await memoryGit(f.dataRoot, "status", "--porcelain"), "");
  assert.equal(await history.head(), baselineHead);
  await assert.rejects(fs.access(journalFile), { code: "ENOENT" });
});

test("below-threshold sessions do not initialize memory history", async t => {
  const { f, project, history } = await setupProjectFixture(t, false);
  const mock = mockRegistry(async () => emptyResponse);
  const outcome = await runProjectAutoDream({
    ...f, project, currentSessionId: "live-session", history, config: makeConfig({ minSessions: 3 }), modelRegistry: mock.registry, now: NOW,
  });
  assert.deepEqual(outcome, { status: "skipped", reason: "below-threshold" });
  assert.equal(mock.calls, 0);
  await assert.rejects(fs.access(path.join(f.dataRoot, ".git")), { code: "ENOENT" });
});

test("Auto-Dream reports a history initialization failure without calling the model", async t => {
  const { f, project, history } = await setupProjectFixture(t, false);
  t.mock.method(history, "init", async () => { throw new Error("Cannot write history baseline"); });
  const mock = mockRegistry(async () => emptyResponse);
  const outcome = await runProjectAutoDream({
    ...f, project, currentSessionId: "live-session", history, config: makeConfig(), modelRegistry: mock.registry, now: NOW,
  });
  assert.equal(outcome.status, "failed");
  assert.match(outcome.reason, /history-init-failed.*Cannot write history baseline/);
  assert.equal(mock.calls, 0);
});

test("dirty memory history blocks Auto-Dream before any model call", async t => {
  const { f, project, projectDir, history, store } = await setupProjectFixture(t);
  await store.create("build", "Build guide", "Run npm test.");
  const file = path.join(projectDir, "topics", "build.md");
  await fs.appendFile(file, "Hand edit not yet committed.\n");
  const head = await history.head();
  const mock = mockRegistry(async () => emptyResponse);
  const outcome = await runProjectAutoDream({
    ...f, project, currentSessionId: "live-session", history, config: makeConfig(), modelRegistry: mock.registry, now: NOW,
  });
  assert.equal(mock.calls, 0);
  assert.equal(outcome.status, "failed");
  assert.match(outcome.reason, /Memory history has uncommitted changes/);
  assert.equal(await history.head(), head);
  assert.deepEqual((await readDreamCursor(projectDir, NOW)).files, {});
  assert.match(await fs.readFile(file, "utf8"), /Hand edit not yet committed/);
});

test("a commit during snapshot collection rejects the batch as stale-head", async t => {
  const { f, project, projectDir, history, store } = await setupProjectFixture(t);
  await store.create("build", "Build guide", "Run npm test.");
  const indexFile = path.join(projectDir, "MEMORY.md");
  const otherStore = new TopicStore(path.join(f.dataRoot, "global"), history);
  const readFile = fs.readFile;
  let concurrentHead: string | undefined;
  t.mock.method(fs, "readFile", async (file, ...args) => {
    const bytes = await readFile(file, ...args);
    if (file === indexFile && !concurrentHead) {
      await otherStore.create("manual", "Manual write", "Saved while Dream is collecting its snapshot.");
      concurrentHead = await history.head();
    }
    return bytes;
  });

  const mock = mockRegistry(async () => emptyResponse);
  const outcome = await runProjectAutoDream({
    ...f, project, currentSessionId: "live-session", history, config: makeConfig(), modelRegistry: mock.registry, now: NOW,
  });
  assert.ok(concurrentHead, "another window committed while reading the index snapshot");
  assert.deepEqual(outcome, { status: "skipped", reason: "stale-head" });
  assert.equal(mock.calls, 1);
  assert.equal(await history.head(), concurrentHead);
  assert.deepEqual((await readDreamCursor(projectDir, NOW)).files, {});
});

test("first-time history initialization re-collects the snapshot after baseline creation", async t => {
  const { f, project, history, store } = await setupProjectFixture(t, false);
  const init = history.init.bind(history);
  let wroteBeforeInit = false;
  t.mock.method(history, "init", async () => {
    if (!wroteBeforeInit) {
      wroteBeforeInit = true;
      await store.create("concurrent", "Concurrent note", "Written before initial baseline.");
    }
    return init();
  });

  const mock = mockRegistry(async () => emptyResponse);
  const outcome = await runProjectAutoDream({
    ...f, project, currentSessionId: "live-session", history, config: makeConfig(), modelRegistry: mock.registry, now: NOW,
  });
  assert.equal(outcome.status, "committed");
  assert.equal(mock.calls, 1);
  const prompt = mock.lastContext?.messages[0]?.content ?? "";
  assert.match(prompt, /Concurrent note/);
  assert.match(prompt, /Written before initial baseline/);
});

test("model call does not hold the history lock; an intervening commit makes the batch stale", async t => {
  const { f, project, projectDir, history, store } = await setupProjectFixture(t);
  const mock = mockRegistry(async () => {
    await store.create("manual", "Manual write", "Saved while the model is running.");
    return emptyResponse;
  });
  const outcome = await runProjectAutoDream({
    ...f, project, currentSessionId: "live-session", history, config: makeConfig(), modelRegistry: mock.registry, now: NOW,
  });
  assert.deepEqual(outcome, { status: "skipped", reason: "stale-head" });
  assert.equal(mock.calls, 1);
  assert.match(await store.read("manual"), /Saved while the model is running/);
  assert.deepEqual((await readDreamCursor(projectDir, NOW)).files, {});
});

test("auto-dream commits write + patch in one commit, omits STANDING.md, ignores runtime state in Git, and supports undo", async t => {
  const { f, project, projectDir, history, store } = await setupProjectFixture(t);
  await store.create("build", "Build guide", "Run npm test.");
  const pins = new StandingInstructions(store.standingFile, undefined, undefined, history);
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
  assert.equal("maxTokens" in (mock.lastOptions ?? {}), false);
  assert.match(mock.lastContext!.messages[0].content, /MEMORY\.md[\s\S]*topics\/build\.md[\s\S]*Run npm test\./);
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
  await history.undoWithDetails(outcome.sha);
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

test("parseAutoDreamPayload accepts a single JSON markdown fence but rejects surrounding prose", () => {
  const payload = JSON.stringify({
    operations: [{ action: "write", topic: "build-and-ci", summary: "Run checks.", content: "Run npm run check.", evidence: ["[1111aaaa:L3]"] }],
  });

  const jsonFenced = parseAutoDreamPayload(
    { stopReason: "stop", content: [{ type: "text", text: `\`\`\`json\n${payload}\n\`\`\`` }] },
    ["[1111aaaa:L3]"],
  ).operations;
  assert.equal(jsonFenced.length, 1);
  assert.equal(jsonFenced[0].topic, "build-and-ci");

  const plainFenced = parseAutoDreamPayload(
    { stopReason: "stop", content: [{ type: "text", text: "```\r\n{\"operations\":[]}\r\n```" }] },
    ["[1111aaaa:L3]"],
  ).operations;
  assert.deepEqual(plainFenced, []);

  assert.throws(
    () => parseAutoDreamPayload(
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
      select: async (title: string, opts: string[]) => {
        selectCalls++;
        assert.deepEqual(opts, ["Enable for this project only", "Enable for all Git projects", "Keep disabled (don't ask again)"]);
        assert.match(title, /session excerpts.*project memory.*current model/s);
        assert.match(title, /Git history.*entire memory directory/s);
        return opts[0];
      },
      notify: () => resolveNotify(),
    },
  } as unknown as ExtensionContext);
  await waitFor(notified, "onboarding auto-dream commit");
  assert.equal(selectCalls, 1);
  assert.ok(await first.history.head());
  const saved1 = JSON.parse(await fs.readFile(path.join(first.f.dataRoot, "config.json"), "utf8"));
  assert.deepEqual(saved1.autoDream, { enabled: true, promoteGlobal: true, projects: [first.project] });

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
  const configFile = path.join(second.f.dataRoot, "config.json");
  let saved2Raw: string | undefined;
  for (let deadline = Date.now() + 2000; Date.now() < deadline; ) {
    try { saved2Raw = await fs.readFile(configFile, "utf8"); break; }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; await delay(20); }
  }
  assert.ok(saved2Raw !== undefined, "expected onboarding opt-out to persist config.json");
  const saved2 = JSON.parse(saved2Raw);
  assert.deepEqual(saved2.autoDream, { enabled: false });

  // Third startup must not prompt again.
  handlers2.get("session_start")!({ type: "session_start", reason: "startup" }, makePromptCtx(opts => opts[0]));
  await delay(80);
  assert.equal(promptCount, 2);
});

test("Auto-Dream inherits session thinking level by default, honors explicit overrides, skips non-reasoning models, and leaves maxTokens uncapped", async t => {
  const emptyOk = async () => ({ stopReason: "stop", content: [{ type: "text", text: '{"operations":[]}' }] });

  // 1) Follow session thinking level on a reasoning-capable model (no hardcoded maxTokens).
  {
    const { f, project, history } = await setupProjectFixture(t);
    const mock = mockRegistry(emptyOk);
    const outcome = await runProjectAutoDream({
      dataRoot: f.dataRoot,
      sessionsDir: f.sessionsDir,
      cwd: f.cwd,
      project,
      currentSessionId: "current-session",
      history,
      config: makeConfig({ provider: undefined, modelId: undefined, reasoning: undefined }),
      modelRegistry: mock.registry,
      currentModel: { provider: "openai", id: "gpt-6.2-sol", contextWindow: 128_000, reasoning: true },
      currentReasoning: "high",
      now: NOW,
    });
    assert.equal(outcome.status, "committed");
    assert.equal(mock.lastOptions?.reasoning, "high");
    assert.equal("maxTokens" in (mock.lastOptions ?? {}), false);
  }

  // 2) Skip reasoning option when the resolved model reports reasoning: false.
  {
    const { f, project, history } = await setupProjectFixture(t);
    const mock = mockRegistry(emptyOk);
    const outcome = await runProjectAutoDream({
      dataRoot: f.dataRoot,
      sessionsDir: f.sessionsDir,
      cwd: f.cwd,
      project,
      currentSessionId: "current-session",
      history,
      config: makeConfig({ provider: undefined, modelId: undefined, reasoning: undefined }),
      modelRegistry: mock.registry,
      currentModel: { provider: "openai", id: "gpt-4o-mini", contextWindow: 128_000, reasoning: false },
      currentReasoning: "high",
      now: NOW,
    });
    assert.equal(outcome.status, "committed");
    assert.equal("reasoning" in (mock.lastOptions ?? {}), false);
  }

  // 3) Explicit config.reasoning overrides session thinking level (including "off").
  {
    const { f, project, history } = await setupProjectFixture(t);
    const mockLow = mockRegistry(emptyOk);
    const lowOutcome = await runProjectAutoDream({
      dataRoot: f.dataRoot,
      sessionsDir: f.sessionsDir,
      cwd: f.cwd,
      project,
      currentSessionId: "current-session",
      history,
      config: makeConfig({ provider: undefined, modelId: undefined, reasoning: "low" }),
      modelRegistry: mockLow.registry,
      currentModel: { provider: "openai", id: "gpt-6.2-sol", contextWindow: 128_000, reasoning: true },
      currentReasoning: "high",
      now: NOW,
    });
    assert.equal(lowOutcome.status, "committed");
    assert.equal(mockLow.lastOptions?.reasoning, "low");

    const { f: fOff, project: projectOff, history: historyOff } = await setupProjectFixture(t);
    const mockOff = mockRegistry(emptyOk);
    const offOutcome = await runProjectAutoDream({
      dataRoot: fOff.dataRoot,
      sessionsDir: fOff.sessionsDir,
      cwd: fOff.cwd,
      project: projectOff,
      currentSessionId: "current-session",
      history: historyOff,
      config: makeConfig({ provider: undefined, modelId: undefined, reasoning: "off" }),
      modelRegistry: mockOff.registry,
      currentModel: { provider: "openai", id: "gpt-6.2-sol", contextWindow: 128_000, reasoning: true },
      currentReasoning: "high",
      now: NOW,
    });
    assert.equal(offOutcome.status, "committed");
    assert.equal("reasoning" in (mockOff.lastOptions ?? {}), false);
  }

  // 4) registerAutoDream forwards pi.getThinkingLevel() when config.reasoning is omitted.
  {
    const { f, history } = await setupProjectFixture(t);
    const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => void>();
    let resolveNotify!: () => void;
    const notified = new Promise<void>(resolve => { resolveNotify = resolve; });
    const mock = mockRegistry(async () => ({
      stopReason: "stop",
      content: [{
        type: "text",
        text: JSON.stringify({
          operations: [{ action: "write", topic: "thinking", summary: "Inherited thinking", content: "Captured.", evidence: ["[1111aaaa:L3]"] }],
        }),
      }],
    }));
    registerAutoDream(
      {
        on: (event: string, fn: (e: unknown, ctx: ExtensionContext) => void) => { handlers.set(event, fn); },
        getThinkingLevel: () => "medium",
      } as unknown as ExtensionAPI,
      f.dataRoot,
      f.sessionsDir,
      history,
      makeConfig({ provider: undefined, modelId: undefined, reasoning: undefined, startupDelayMs: 20 }),
      { now: NOW },
    );
    handlers.get("session_start")!({ type: "session_start", reason: "startup" }, {
      cwd: f.cwd,
      hasUI: true,
      isIdle: () => true,
      sessionManager: { getSessionId: () => "live-thinking" },
      model: { provider: "openai", id: "gpt-6.2-sol", contextWindow: 128_000, reasoning: true },
      modelRegistry: mock.registry,
      ui: { notify: () => resolveNotify() },
    } as unknown as ExtensionContext);
    await waitFor(notified, "inherited thinking level auto-dream commit");
    assert.equal(mock.lastOptions?.reasoning, "medium");
    assert.equal("maxTokens" in (mock.lastOptions ?? {}), false);
  }

  // 5) Corrupted runtime state JSON enters backoff instead of silently wiping cooldown/backoff.
  {
    const { f, project, history } = await setupProjectFixture(t);
    const stateFile = autoDreamStatePath(f.dataRoot, project);
    await fs.mkdir(path.dirname(stateFile), { recursive: true });
    await fs.writeFile(stateFile, "{corrupt json", "utf8");
    const mock = mockRegistry(emptyOk);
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
    assert.equal(outcome.status, "failed");
    assert.match(outcome.reason, /runtime-state-corrupt/);
    assert.equal(mock.calls, 0);
  }
});
