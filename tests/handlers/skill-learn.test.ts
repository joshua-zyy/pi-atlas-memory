import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { checkMemory, checkSkillRefs, registerMemoryCheckCommand } from "../../src/handlers/memory-check.js";
import { formatMemoryStatus } from "../../src/handlers/memory-status.js";
import { parseLearnArgs, registerSkillLearn } from "../../src/handlers/skill-learn.js";
import { projectId } from "../../src/project.js";
import { DatabaseManager } from "../../src/store/db.js";
import { git } from "../../src/store/local-git.js";
import { MemoryHistory } from "../../src/store/memory-history.js";
import { SkillStore } from "../../src/store/skill-store.js";
import { StandingInstructions } from "../../src/store/standing-instructions.js";
import { TopicStore } from "../../src/store/topic-store.js";
import { dreamFixture } from "../helpers/dream-fixtures.js";

function createHarness(options: {
  dataRoot: string;
  cwd: string;
  history: MemoryHistory;
  externalCommands?: Array<{ name: string; source: "skill" | "extension" }>;
  onSendMessage?: (content: string, runTools: (calls: Array<{ name: string; args: any; signal?: AbortSignal }>) => Promise<any[]>) => Promise<void>;
  select?: (title: string, choices: string[], opts?: { signal?: AbortSignal }) => Promise<string | undefined>;
  confirm?: (title: string, msg: string) => Promise<boolean>;
  hasUI?: boolean;
}) {
  const listeners = new Map<string, Array<(...args: any[]) => any>>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const notifications: Array<{ text: string; level: string }> = [];
  const activeHistory: string[][] = [];
  let activeTools = ["read", "bash", "edit", "write", "memory_read", "memory_write"];
  let idle = true;
  let pendingMessages = false;
  let reloads = 0;
  let turnPromise: Promise<void> = Promise.resolve();
  const sessionId = "sess-learn-1";

  const emit = async (event: string, payload: any, ctx: any) => {
    let result: any;
    for (const fn of listeners.get(event) ?? []) {
      const r = await fn(payload, ctx);
      if (r !== undefined) result = r;
    }
    return result;
  };

  const baseCtx: any = {
    cwd: options.cwd,
    hasUI: options.hasUI ?? true,
    isIdle: () => idle,
    hasPendingMessages: () => pendingMessages,
    waitForIdle: async () => { await turnPromise; },
    reload: async () => { reloads += 1; },
    sessionManager: { getSessionId: () => sessionId },
    ui: {
      notify: (text: string, level = "info") => notifications.push({ text, level }),
      select: options.select ?? (async (_title, choices) => choices[0]),
      confirm: options.confirm ?? (async () => true),
    },
  };

  const pi = {
    on: (event: string, handler: (...args: any[]) => any) => {
      const list = listeners.get(event) ?? [];
      list.push(handler);
      listeners.set(event, list);
    },
    registerTool: (tool: any) => tools.set(tool.name, tool),
    registerCommand: (name: string, cmd: any) => commands.set(name, cmd),
    getActiveTools: () => [...activeTools],
    setActiveTools: (next: string[]) => {
      activeTools = [...next];
      activeHistory.push([...activeTools]);
    },
    getCommands: () => (options.externalCommands ?? []).map((c) => ({ ...c, sourceInfo: {} })),
    sendMessage: (msg: { content: string }) => {
      idle = false;
      const runTools = async (calls: Array<{ name: string; args: any; signal?: AbortSignal }>) => {
        const results: any[] = [];
        for (const [idx, call] of calls.entries()) {
          const blocked = await emit("tool_call", { toolName: call.name, input: call.args, toolCallId: `tc-${idx}` }, baseCtx);
          if (blocked?.block) {
            results.push({ blocked: true, reason: blocked.reason });
            continue;
          }
          const tool = tools.get(call.name);
          if (!tool) {
            results.push({ ok: true, passthrough: call.name });
            continue;
          }
          try {
            const res = await tool.execute(`tc-${idx}`, call.args, call.signal, undefined, baseCtx as ExtensionToolContext);
            results.push({ ok: true, res });
          } catch (err) {
            results.push({ ok: false, error: err instanceof Error ? err.message : String(err) });
          }
        }
        return results;
      };
      turnPromise = (async () => {
        try {
          await emit("before_agent_start", { prompt: msg.content }, baseCtx);
          if (options.onSendMessage) await options.onSendMessage(msg.content, runTools);
        } finally {
          idle = true;
        }
      })();
    },
  } as unknown as ExtensionAPI;

  const globalStore = new SkillStore(path.join(options.dataRoot, "global"), options.history, "global");
  const projectFor = (cwd: string) => {
    const id = projectId(cwd);
    if (!id) return undefined;
    return { id, store: new SkillStore(path.join(options.dataRoot, "projects", id), options.history, `projects/${id}`) };
  };

  registerSkillLearn(pi, { globalStore, projectFor, history: options.history });

  return {
    tools,
    commands,
    notifications,
    activeHistory,
    getActiveTools: () => [...activeTools],
    setActiveToolsDirect: (next: string[]) => { activeTools = [...next]; },
    getReloads: () => reloads,
    setBusy: (busy: boolean, queued = false) => { idle = !busy; pendingMessages = queued; },
    emit,
    ctx: baseCtx as ExtensionCommandContext,
    globalStore,
    projectFor,
    runCommand: (args: string) => commands.get("memory-learn").handler(args, baseCtx),
  };
}

test("parseLearnArgs parses flags, hints, list, delete, and rejects invalid combinations", () => {
  assert.deepEqual(parseLearnArgs(""), { action: "learn", scope: undefined, trigger: undefined, hint: undefined });
  assert.deepEqual(parseLearnArgs("--global --manual release-flow fix step 2"), {
    action: "learn",
    scope: "global",
    trigger: "manual",
    hint: "release-flow fix step 2",
  });
  assert.deepEqual(parseLearnArgs("--list --project"), { action: "list", scope: "project" });
  assert.deepEqual(parseLearnArgs("--delete my-skill --global --confirm"), {
    action: "delete",
    scope: "global",
    confirm: true,
    targetName: "my-skill",
  });
  assert.ok("error" in parseLearnArgs("--project --global"));
  assert.ok("error" in parseLearnArgs("--auto --manual"));
  assert.ok("error" in parseLearnArgs("--unknown"));
  assert.ok("error" in parseLearnArgs("--delete"));
});

test("/memory-learn mounts skill_save only for the learn turn, blocks side-effect tools, prompts once, commits, and reloads", async (t) => {
  const f = await dreamFixture(t);
  await git(["init", "--quiet"], { cwd: f.cwd, isolated: true });
  const history = new MemoryHistory(f.dataRoot);
  await history.init();

  const selectCalls: Array<{ title: string; choices: string[] }> = [];
  let toolResults: any[] = [];
  let reloadOrderLog: string[] = [];

  const h = createHarness({
    dataRoot: f.dataRoot,
    cwd: f.cwd,
    history,
    select: async (title, choices) => {
      selectCalls.push({ title, choices });
      // Pick the first (recommended) option.
      return choices[0];
    },
    onSendMessage: async (_content, runTools) => {
      assert.ok(h.getActiveTools().includes("skill_save"), "skill_save should be active during learn turn");
      toolResults = await runTools([
        { name: "bash", args: { command: "echo nope" } },
        { name: "write", args: { path: "evil.md", content: "no" } },
        { name: "read", args: { path: "package.json" } },
        {
          name: "skill_save",
          args: {
            name: "run-isolated-tests",
            description: "Run isolated tests without touching user data. Use when verifying memory changes.",
            instructions: "# Isolated Tests\n\nRun `npm run check` and `npm test`.\n",
            files: [{ path: "scripts/verify.sh", content: "#!/usr/bin/env bash\nnpm test\n" }],
            recommended_scope: "project",
            scope_reason: "Uses project npm scripts",
            recommended_trigger: "progressive",
            trigger_reason: "Frequently used during development",
          },
        },
        // Second skill_save in the same batch must not pop another selector or save twice!
        {
          name: "skill_save",
          args: {
            name: "second-skill",
            description: "Should be skipped.",
            instructions: "Skip me.\n",
            recommended_scope: "project",
            scope_reason: "dup",
            recommended_trigger: "manual",
            trigger_reason: "dup",
          },
        },
      ]);
    },
  });

  // Wrap reload to verify skill_save is already stripped BEFORE reload runs.
  const origReload = h.ctx.reload;
  h.ctx.reload = async () => {
    reloadOrderLog.push(h.getActiveTools().includes("skill_save") ? "still-active" : "cleaned-before-reload");
    await origReload();
  };

  assert.equal(h.tools.get("skill_save").defaultActive, false);
  assert.equal(h.getActiveTools().includes("skill_save"), false);

  // Calling skill_save outside /memory-learn is blocked.
  const outsideBlock = await h.emit("tool_call", { toolName: "skill_save", input: {} }, h.ctx);
  assert.equal(outsideBlock?.block, true);

  await h.runCommand("");

  assert.equal(toolResults[0].blocked, true);
  assert.equal(toolResults[1].blocked, true);
  assert.equal(toolResults[2].ok, true);
  assert.equal(toolResults[3].ok, true);
  assert.equal(toolResults[4].res.details.skipped, true);

  assert.equal(selectCalls.length, 1);
  assert.match(selectCalls[0]!.choices[0]!, /^Project · progressive disclosure \(Recommended\)$/);
  assert.deepEqual(reloadOrderLog, ["cleaned-before-reload"]);
  assert.equal(h.getReloads(), 1);
  assert.equal(h.getActiveTools().includes("skill_save"), false);

  const saved = await h.projectFor(f.cwd)!.store.read("run-isolated-tests");
  assert.ok(saved);
  assert.equal(saved.disableModelInvocation, false);
  assert.deepEqual(saved.attachments, ["scripts/verify.sh"]);
  assert.match(await history.list(), /skill: create projects\/.*\/skills\/run-isolated-tests/);

  // Simulate queuing a normal user message mid-turn: activeRun must stay active and still block write/bash!
  let midTurnWriteBlocked: any;
  const hMid = createHarness({
    dataRoot: f.dataRoot,
    cwd: f.cwd,
    history,
    select: async (_t, choices) => choices.at(-1), // cancel
    onSendMessage: async (_content, runTools) => {
      await hMid.emit("input", { text: "queued follow-up", source: "user" }, hMid.ctx);
      midTurnWriteBlocked = (await runTools([{ name: "write", args: { path: "evil.md", content: "x" } }]))[0];
    },
  });
  await hMid.runCommand("");
  assert.equal(midTurnWriteBlocked?.blocked, true);

  // Simulate crash leaving a pending skill journal + dirty SKILL.md on disk -> next /memory-learn recovers it before cleanHead().
  const crashHead = (await history.head())!;
  const crashSkillFile = path.join(f.dataRoot, "global", "skills", "crashed-skill", "SKILL.md");
  await fs.mkdir(path.dirname(crashSkillFile), { recursive: true });
  await fs.writeFile(crashSkillFile, "---\nname: crashed-skill\ndescription: \"partial\"\n---\npartial\n", "utf8");
  const journalDir = path.join(f.dataRoot, "runtime", "skill-learn");
  await fs.mkdir(journalDir, { recursive: true });
  await fs.writeFile(
    path.join(journalDir, "pending__global__crashed-skill.json"),
    JSON.stringify({
      version: 1,
      baselineHead: crashHead,
      commitSubject: "skill: create global/skills/crashed-skill",
      files: [{ path: "global/skills/crashed-skill/SKILL.md", before: null, after: "---\nname: crashed-skill\ndescription: \"partial\"\n---\npartial\n" }],
    }),
  );
  let recoveredRan = false;
  const hRecover = createHarness({
    dataRoot: f.dataRoot,
    cwd: f.cwd,
    history,
    onSendMessage: async () => { recoveredRan = true; },
  });
  await hRecover.runCommand("");
  assert.equal(recoveredRan, true);
  await assert.rejects(fs.access(crashSkillFile));

  // Interactive mode with BOTH --global and --manual STILL prompts ctx.ui.select() so the user can review or cancel.
  let forcedSelectCount = 0;
  const hForced = createHarness({
    dataRoot: f.dataRoot,
    cwd: f.cwd,
    history,
    select: async (_title, choices) => {
      forcedSelectCount += 1;
      assert.equal(choices.length, 2); // 1 choice + Cancel
      return choices[1]; // Cancel
    },
    onSendMessage: async (_content, runTools) => {
      await runTools([{
        name: "skill_save",
        args: {
          name: "forced-cancel",
          description: "Should be cancellable even when flags are passed.",
          instructions: "Steps.\n",
          recommended_scope: "global",
          scope_reason: "Global",
          recommended_trigger: "manual",
          trigger_reason: "Manual",
        },
      }]);
    },
  });
  await hForced.runCommand("--global --manual");
  assert.equal(forcedSelectCount, 1);
  assert.equal(hForced.getReloads(), 0);
  assert.equal(await hForced.globalStore.read("forced-cancel"), undefined);

  // Abort fired AFTER select() returns (before write starts inside lock) aborts cleanly without writing or reloading.
  const ac = new AbortController();
  let abortResult: any;
  const hAbort = createHarness({
    dataRoot: f.dataRoot,
    cwd: f.cwd,
    history,
    select: async (_title, choices) => {
      ac.abort();
      return choices[0];
    },
    onSendMessage: async (_content, runTools) => {
      abortResult = (await runTools([{
        name: "skill_save",
        args: {
          name: "aborted-after-select",
          description: "Should abort before writing.",
          instructions: "Steps.\n",
          recommended_scope: "project",
          scope_reason: "Local",
          recommended_trigger: "manual",
          trigger_reason: "Manual",
        },
        signal: ac.signal,
      }]))[0];
    },
  });
  await hAbort.runCommand("");
  assert.equal(abortResult.res.details.aborted, true);
  assert.equal(hAbort.getReloads(), 0);
  assert.equal(await hAbort.projectFor(f.cwd)!.store.read("aborted-after-select"), undefined);

  // Simulate Pi restoring skill_save from transcript on a normal turn -> before_agent_start strips it.
  h.setActiveToolsDirect([...h.getActiveTools(), "skill_save"]);
  await h.emit("before_agent_start", { prompt: "normal question" }, h.ctx);
  assert.equal(h.getActiveTools().includes("skill_save"), false);
});

test("/memory-learn cancel/Esc writes nothing, does not reload, and blocks second dialog; external collision retries cleanly", async (t) => {
  const f = await dreamFixture(t);
  await git(["init", "--quiet"], { cwd: f.cwd, isolated: true });
  const history = new MemoryHistory(f.dataRoot);

  let selectCount = 0;
  let results: any[] = [];
  const h = createHarness({
    dataRoot: f.dataRoot,
    cwd: f.cwd,
    history,
    externalCommands: [{ name: "skill:external-tool", source: "skill" }],
    select: async () => {
      selectCount += 1;
      return undefined; // Simulate Esc / cancel
    },
    onSendMessage: async (_content, runTools) => {
      results = await runTools([
        {
          name: "skill_save",
          args: {
            name: "external-tool",
            description: "Collides with external Pi skill.",
            instructions: "Steps.\n",
            recommended_scope: "project",
            scope_reason: "Local",
            recommended_trigger: "progressive",
            trigger_reason: "Auto",
          },
        },
        {
          name: "skill_save",
          args: {
            name: "unique-skill",
            description: "Does not collide.",
            instructions: "Steps.\n",
            recommended_scope: "project",
            scope_reason: "Local",
            recommended_trigger: "manual",
            trigger_reason: "Manual",
          },
        },
        {
          name: "skill_save",
          args: {
            name: "third-skill",
            description: "Should not trigger another prompt after cancel.",
            instructions: "Steps.\n",
            recommended_scope: "project",
            scope_reason: "Local",
            recommended_trigger: "manual",
            trigger_reason: "Manual",
          },
        },
      ]);
    },
  });

  await h.runCommand("");
  assert.equal(results[0].ok, false);
  assert.match(results[0].error, /collides with an externally installed Pi skill/);
  assert.equal(results[1].res.details.cancelled, true);
  assert.equal(results[2].res.details.skipped, true);
  assert.equal(selectCount, 1);
  assert.equal(h.getReloads(), 0);
  assert.equal(await h.projectFor(f.cwd)!.store.read("unique-skill"), undefined);
});

test("/memory-learn --list, --delete, /memory-check skill refs, and /memory-status work without leaking skill checks into checkMemory", async (t) => {
  const f = await dreamFixture(t);
  await git(["init", "--quiet"], { cwd: f.cwd, isolated: true });
  await fs.mkdir(path.join(f.cwd, "src"), { recursive: true });
  await fs.writeFile(path.join(f.cwd, "src", "present.ts"), "export {};\n");
  await fs.writeFile(path.join(f.cwd, "package.json"), JSON.stringify({ scripts: { check: "echo ok" } }));

  const history = new MemoryHistory(f.dataRoot);
  const h = createHarness({ dataRoot: f.dataRoot, cwd: f.cwd, history });
  const proj = h.projectFor(f.cwd)!;
  const topicStore = new TopicStore(path.join(f.dataRoot, "projects", proj.id), history);
  const globalTopics = new TopicStore(path.join(f.dataRoot, "global"), history);
  const globalStanding = new StandingInstructions(globalTopics.standingFile);
  const projStanding = new StandingInstructions(topicStore.standingFile);

  await proj.store.save({
    name: "build-check",
    description: "Verify build and links.",
    instructions: "Read [ok](references/ok.md), [broken](references/missing.md), `src/present.ts`, `src/gone.ts`, `npm run check`, `npm run missing-script`.\n",
    files: [{ path: "references/ok.md", content: "ok\n" }],
  });

  // checkMemory (used by Auto-Dream!) does NOT inspect skills.
  assert.deepEqual(await checkMemory(f.cwd, topicStore), []);

  // checkSkillRefs inspects bundled skill links + checkout refs.
  const skillFindings = await checkSkillRefs(f.cwd, proj.store);
  assert.deepEqual(skillFindings, [
    "skills/build-check/SKILL.md: references/missing.md — missing bundled skill file",
    "skills/build-check/SKILL.md: src/gone.ts — not found in the current checkout",
    "skills/build-check/SKILL.md: npm run missing-script — not found in the current checkout",
  ]);

  // Simulate a pre-existing hand-written skill; a learning save must reject the broken global reference.
  const brokenDir = path.join(f.dataRoot, "global", "skills", "global-broken");
  await fs.mkdir(brokenDir, { recursive: true });
  await fs.writeFile(path.join(brokenDir, "SKILL.md"), "---\nname: global-broken\ndescription: Global skill with broken bundle link.\n---\nRead [gone](references/gone.md).\n");

  // /memory-check command combines topic + project skill + global skill bundle checks.
  let checkHandler!: Parameters<ExtensionAPI["registerCommand"]>[1]["handler"];
  const checkNotes: string[] = [];
  registerMemoryCheckCommand(
    { registerCommand: (_n, cmd) => { checkHandler = cmd.handler; } },
    () => ({ store: topicStore, skills: proj.store }),
    h.globalStore,
  );
  await checkHandler("", { cwd: f.cwd, ui: { notify: (msg: string) => checkNotes.push(msg) } } as unknown as ExtensionCommandContext);
  assert.match(checkNotes[0]!, /skills\/build-check\/SKILL\.md: references\/missing\.md/);
  assert.match(checkNotes[0]!, /global\/skills\/global-broken\/SKILL\.md: references\/gone\.md/);

  // /memory-status includes skill counts and skill ref issues.
  const db = new DatabaseManager(f.dataRoot);
  try {
    const status = await formatMemoryStatus(f.cwd, {
      dataRoot: f.dataRoot,
      globalStore: globalTopics,
      globalStanding,
      globalSkills: h.globalStore,
      projectFor: () => ({ id: proj.id, store: topicStore, standing: projStanding, skills: proj.store }),
      history,
      db,
    });
    assert.match(status, /1\/30 skills/);
    assert.match(status, /References: 4 issue\(s\)/);
  } finally {
    db.close();
  }

  // /memory-learn --delete recovers pending skill journal BEFORE resolving scope (so crashed project delete doesn't accidentally delete global!).
  await history.init();
  await h.globalStore.save({ name: "shared-name", description: "Global version.", instructions: "Global.\n" });
  await proj.store.save({ name: "shared-name", description: "Project version.", instructions: "Project.\n" });
  const beforeCrashHead = (await history.head())!;
  const projSharedFile = path.join(f.dataRoot, "projects", proj.id, "skills", "shared-name", "SKILL.md");
  const projSharedRaw = await fs.readFile(projSharedFile, "utf8");
  // Simulate crash mid-delete of project/shared-name: SKILL.md removed on disk, journal pending, not committed.
  await fs.rm(projSharedFile);
  const jDir = path.join(f.dataRoot, "runtime", "skill-learn");
  await fs.mkdir(jDir, { recursive: true });
  await fs.writeFile(
    path.join(jDir, `pending__projects__${proj.id}__shared-name.json`),
    JSON.stringify({
      version: 1,
      baselineHead: beforeCrashHead,
      commitSubject: `skill: delete projects/${proj.id}/skills/shared-name`,
      files: [{ path: `projects/${proj.id}/skills/shared-name/SKILL.md`, before: projSharedRaw, after: null }],
    }),
  );
  // Running --delete shared-name without scope flag must recover project/shared-name FIRST and warn that both scopes exist (NEVER silently deleting global!).
  await h.runCommand("--delete shared-name --confirm");
  assert.match(h.notifications.at(-1)!.text, /exists in both project and global scopes/);
  assert.ok(await h.globalStore.read("shared-name"));
  assert.ok(await proj.store.read("shared-name"));

  // /memory-learn --list and --delete
  await h.runCommand("--list");
  assert.match(h.notifications.at(-1)!.text, /build-check/);
  await h.runCommand("--delete build-check");
  assert.equal(h.getReloads(), 1);
  assert.equal(await proj.store.read("build-check"), undefined);
});

test("/memory-learn --global gives 1 sanitize retry on privacy gate failure and iterates existing skills with full SKILL.md context", async (t) => {
  const f = await dreamFixture(t);
  await git(["init", "--quiet"], { cwd: f.cwd, isolated: true });
  const history = new MemoryHistory(f.dataRoot);

  let receivedPrompt = "";
  let retryResults: any[] = [];
  const h = createHarness({
    dataRoot: f.dataRoot,
    cwd: f.cwd,
    history,
    select: async (_title, choices) => choices.find((c) => c.includes("manual-only")),
    onSendMessage: async (content, runTools) => {
      receivedPrompt = content;
      retryResults = await runTools([
        {
          name: "skill_save",
          args: {
            name: "clean-global",
            description: "Reusable helper workflow.",
            instructions: "Check `src/private.ts` first.\n",
            recommended_scope: "global",
            scope_reason: "Reusable",
            recommended_trigger: "progressive",
            trigger_reason: "Auto",
          },
        },
        {
          name: "skill_save",
          args: {
            name: "clean-global",
            description: "Reusable helper workflow.",
            instructions: "Run [checker](scripts/check.sh) first.\n",
            files: [{ path: "scripts/check.sh", content: "#!/usr/bin/env bash\necho ok\n" }],
            recommended_scope: "global",
            scope_reason: "Reusable",
            recommended_trigger: "progressive",
            trigger_reason: "Auto",
          },
        },
      ]);
    },
  });

  await h.runCommand("--global");
  assert.equal(retryResults[0].ok, false);
  assert.match(retryResults[0].error, /privacy gate blocked/i);
  assert.equal(retryResults[1].ok, true);
  assert.equal(h.getReloads(), 1);
  const saved = await h.globalStore.read("clean-global");
  assert.ok(saved);
  assert.equal(saved.disableModelInvocation, true);
  assert.deepEqual(saved.attachments, ["scripts/check.sh"]);

  // Now iterate on clean-global: prompt must include existing SKILL.md, and omitting files preserves scripts/check.sh.
  const h2 = createHarness({
    dataRoot: f.dataRoot,
    cwd: f.cwd,
    history,
    onSendMessage: async (content, runTools) => {
      receivedPrompt = content;
      await runTools([{
        name: "skill_save",
        args: {
          name: "clean-global",
          description: "Reusable helper workflow (v2).",
          instructions: "Run [checker](scripts/check.sh) and inspect output.\n",
          recommended_scope: "global",
          scope_reason: "Global",
          recommended_trigger: "manual",
          trigger_reason: "Manual",
        },
      }]);
    },
  });
  await h2.runCommand("--global --manual clean-global refine wording");
  assert.match(receivedPrompt, /Existing skill to iterate on \(global\/clean-global\)/);
  assert.match(receivedPrompt, /scripts\/check\.sh/);
  const updated = await h2.globalStore.read("clean-global");
  assert.ok(updated);
  assert.equal(updated.description, "Reusable helper workflow (v2).");
  assert.deepEqual(updated.attachments, ["scripts/check.sh"]);
});
