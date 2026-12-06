import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerDreamCommand } from "../src/handlers/dream-command.js";
import { projectId } from "../src/project.js";
import { DREAM_PENDING_ENTRY, DREAM_REVIEW_ENTRY } from "../src/store/dream-cursor.js";
import { TopicStore } from "../src/store/topic-store.js";
import { assistant, dreamFixture, session, user } from "./helpers/dream-fixtures.js";

const reply = [
  "| No. | Action | Topic | Summary and change | Evidence |",
  "| --- | --- | --- | --- | --- |",
  "| 1 | write | startup-models | Check the startup model list | [abc12345:L3] |",
  "| 2 | pin-candidate | - | Consider an instruction | [abc12345:L2] |",
].join("\n");

function harness(f: Awaited<ReturnType<typeof dreamFixture>>, entries: any[] = []) {
  const handlers = new Map<string, (...args: any[]) => any>();
  const messages: { text: string; trigger: boolean }[] = [];
  const notes: string[] = [];
  const previews: string[] = [];
  let command!: (args: string, ctx: unknown) => Promise<void>;
  let idle = true;
  let nextToolId = 0;
  const ctx = {
    cwd: f.cwd,
    hasUI: true,
    model: { provider: "fixture", id: "not-a-real-model" },
    isIdle: () => idle,
    sessionManager: { getSessionId: () => "audit-12345678", getEntries: () => [...entries], getBranch: () => [...entries] },
    ui: {
      notify: (text: string) => { notes.push(text); },
      editor: async (_title: string, text: string): Promise<string | undefined> => { previews.push(text); return undefined; },
    },
  };
  registerDreamCommand({
    on: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn),
    registerCommand: (_name: string, options: { handler: typeof command }) => { command = options.handler; },
    appendEntry: (customType: string, data: unknown) => { entries.push({ type: "custom", customType, data }); },
    sendMessage: (message: { content: string; customType: string }, options: { triggerTurn: boolean }) => {
      messages.push({ text: message.content, trigger: options.triggerTurn });
      entries.push({ type: "custom_message", ...message });
      idle = false;
      emit("before_agent_start", { messageType: "custom", message });
    },
  } as unknown as ExtensionAPI, f.dataRoot, f.sessionsDir);
  function emit(name: string, event: unknown) { return handlers.get(name)!(event, ctx); }
  emit("session_start", {});
  function finish(text: string, outcome = "completed", stopReason = "stop") {
    const final = assistant(text, stopReason);
    entries.push(final);
    const result = emit("agent_before_settle", { outcome, entries: [], context: { contextMessages: [final.message] } });
    if (result) entries.push(...result.entries);
    idle = true;
    emit("agent_settled", { aborted: outcome === "aborted" });
    return result;
  }
  function input(text: string, source = "interactive") {
    const result = emit("input", { text, source });
    if (result?.action !== "handled") emit("before_agent_start", { messageType: "user", prompt: text });
    return result;
  }
  function tool(toolName: string, input = {}, toolCallId = `fixture-call-${++nextToolId}`) {
    return emit("tool_call", { toolName, input, toolCallId });
  }
  function toolResult(toolCallId: string, isError: boolean) {
    handlers.get("tool_result")?.({ toolCallId, isError }, ctx);
  }
  return { command: (args: string) => command(args, ctx), ctx, entries, messages, notes, previews, finish, input, tool, toolResult, emit };
}

async function seed(f: Awaited<ReturnType<typeof dreamFixture>>) {
  return session({ ...f, name: "local-abc12345", mtime: Date.now(), entries: [user("How to diagnose model warnings?"), assistant("Check the selection list and default model separately.")] });
}

function cursor(f: Awaited<ReturnType<typeof dreamFixture>>) {
  return path.join(f.dataRoot, "projects", projectId(f.cwd)!, "dream-cursor.json");
}

test("nonempty sessions are rejected; dry-run stays local and cannot be marked", async t => {
  const f = await dreamFixture(t);
  await seed(f);
  const h = harness(f, [user("Ongoing work")]);
  await h.command("");
  assert.match(h.notes.at(-1)!, /\/new/);
  await h.command("--dry-run");
  assert.match(h.notes.at(-1)!, /1 selected session.*2 text line/);
  assert.match(h.notes.at(-1)!, /abc12345:L1–L3/);
  assert.doesNotMatch(h.notes.at(-1)!, /selection list/);
  await h.command("--mark");
  assert.match(h.notes.at(-1)!, /dry run cannot be marked/i);
  assert.equal(h.messages.length, 0);
  assert.equal(h.entries.length, 1);
  await assert.rejects(fs.access(f.dataRoot), { code: "ENOENT" });
});

test("proposal tools are hard blocked; typed approval allows exactly the selected topic action", async t => {
  const f = await dreamFixture(t);
  await seed(f);
  const h = harness(f);
  const args = { scope: "project", topic: "startup-models" };
  assert.equal(h.tool("bash"), undefined);
  await h.command("");
  assert.equal(h.entries[0].customType, DREAM_REVIEW_ENTRY);
  assert.equal(h.messages.length, 1);
  assert.ok(h.messages[0].trigger);
  assert.match(h.messages[0].text, /\[abc12345:L3\]/);
  for (const name of ["memory_read", "memory_write", "memory_patch", "memory_delete", "bash", "codemode", "mcp__anything"]) {
    assert.equal(h.tool(name, args).block, true, name);
  }
  await h.command("--dry-run");
  assert.equal(h.messages.length, 1);
  assert.ok(h.finish(reply));
  const relocated = harness({ ...f, cwd: f.root }, h.entries);
  assert.equal(relocated.input("apply 1")?.action, "handled");
  assert.ok(relocated.tool("memory_write", args).block);
  // Resuming uses the saved review marker and batch, not mutable runtime state.
  const resumed = harness(f, h.entries);
  assert.ok(resumed.tool("memory_write", args).block);
  assert.equal(resumed.input("apply 2")?.action, "handled");
  resumed.input("apply 1", "extension");
  assert.ok(resumed.tool("memory_write", args).block);
  resumed.input("执行 1");
  assert.ok(resumed.tool("memory_write", { ...args, scope: "global" }).block);
  assert.ok(resumed.tool("memory_write", { ...args, topic: "other-topic" }).block);
  assert.ok(resumed.tool("memory_patch", args).block);
  assert.ok(resumed.tool("codemode").block);
  assert.ok(resumed.tool("bash").block);
  assert.equal(resumed.tool("memory_read", args), undefined);
  assert.equal(resumed.tool("memory_write", args), undefined);
  assert.ok(resumed.tool("memory_write", args).block);
  resumed.emit("agent_settled", { aborted: false });
  assert.ok(resumed.tool("memory_read", args).block);
});

test("proposal tables accept surrounding prose, alignment, code spans and Markdown topic aliases", async t => {
  const f = await dreamFixture(t);
  await seed(f);
  const h = harness(f);
  await h.command("");
  const result = h.finish([
    "Two candidates for review:",
    "",
    "| No. | Action | Topic | Summary and change | Evidence |",
    "| :--- | :---: | ---: | ---- | :--- |",
    "| 1 | `patch` | `Startup-Models.md` | Check the startup list | [abc12345:L3] |",
    "| 2 | write | model-defaults.md | Record how defaults are selected | [abc12345:L2] |",
    "I have not changed any files.",
  ].join("\n"));
  assert.deepEqual(result?.entries[0].data.proposals, [
    { number: 1, action: "patch", topic: "startup-models" },
    { number: 2, action: "write", topic: "model-defaults" },
  ]);
});

test("a failed exact patch releases its approval for one successful retry", async t => {
  const f = await dreamFixture(t);
  await seed(f);
  const store = new TopicStore(path.dirname(cursor(f)));
  await store.create("startup-models", "Model checks", "Old clause\nKeep this clause\n");
  const h = harness(f);
  await h.command("");
  assert.ok(h.finish(reply.replace("1 | write", "1 | patch")));
  h.input("执行 1");
  const args = { scope: "project", topic: "startup-models", old_text: "Old clause ", new_text: "Updated clause" };
  assert.equal(h.tool("memory_patch", args, "patch-1"), undefined);
  assert.ok(h.tool("memory_patch", args).block);
  h.toolResult("unrelated", true);
  assert.ok(h.tool("memory_patch", args).block);
  await assert.rejects(store.patch(args.topic, args.old_text, args.new_text), /old_text did not match/);
  h.toolResult("patch-1", true);
  const corrected = { ...args, topic: " Startup-Models.MD ", old_text: "Old clause" };
  assert.equal(h.tool("memory_read", corrected), undefined);
  assert.equal(h.tool("memory_patch", corrected, "patch-2"), undefined);
  await store.patch(corrected.topic, corrected.old_text, corrected.new_text);
  h.toolResult("patch-2", false);
  assert.ok(h.tool("memory_patch", corrected).block);
  assert.match(await store.read(args.topic), /Updated clause\nKeep this clause\n$/);
});

test("--mark uses a persisted completed batch without rescanning or including later appended lines", async t => {
  const f = await dreamFixture(t);
  const file = await seed(f);
  const h = harness(f);
  await h.command("");
  await h.command("--mark");
  assert.match(h.notes.at(-1)!, /No completed Dream batch/);
  assert.ok(h.finish("无建议变更。"));
  const frozen = h.entries.find(entry => entry.customType === DREAM_PENDING_ENTRY);
  assert.equal(Object.values(frozen.data.checkpoint.files as Record<string, { lastLine: number }>)[0].lastLine, 3);
  await fs.appendFile(file, `${JSON.stringify(user("Not covered by this batch"))}\n`);
  const resumed = harness(f, h.entries);
  await resumed.command("--global --mark");
  assert.match(resumed.notes.at(-1)!, /No completed Dream batch/);
  // A fresh scan would now see no session files at all.
  await fs.rename(f.sessionsDir, `${f.sessionsDir}-moved`);
  await resumed.command("--mark");
  assert.match(resumed.notes.at(-1)!, /Marked the frozen/);
  const data = JSON.parse(await fs.readFile(cursor(f), "utf8"));
  assert.equal(Object.values(data.files as Record<string, { lastLine: number }>)[0].lastLine, 3);
  await resumed.command("--mark");
  assert.match(resumed.notes.at(-1)!, /No completed Dream batch/);
});

test("aborted or unsupported proposals never create a markable batch", async t => {
  const f = await dreamFixture(t);
  await seed(f);
  for (const [text, outcome] of [[reply.replace("abc12345:L3", "abc12345:L9"), "completed"], [reply, "aborted"]]) {
    const h = harness(f);
    await h.command("");
    assert.equal(h.finish(text, outcome), undefined);
    await h.command("--mark");
    assert.match(h.notes.at(-1)!, /No completed Dream batch/);
    await assert.rejects(fs.access(cursor(f)), { code: "ENOENT" });
  }
});

test("global evidence is cwd-bound, locally visible before sending, and cancelable", async t => {
  const f = await dreamFixture(t);
  await seed(f);
  await session({ ...f, cwd: f.root, name: "other-98765432", mtime: Date.now(), entries: [user("Different scope"), assistant("OTHER_PROJECT_PRIVATE_TEXT")] });
  const h = harness(f);
  await h.command("--global --dry-run");
  assert.match(h.notes.at(-1)!, /non-repository directory/);
  assert.equal(h.previews.length, 0);
  assert.equal(h.messages.length, 0);
  await h.command("--global");
  assert.equal(h.previews.length, 1);
  assert.doesNotMatch(h.previews[0], /OTHER_PROJECT_PRIVATE_TEXT/);
  assert.equal(h.messages.length, 0);
  assert.equal(h.entries.length, 0);
  h.ctx.ui.editor = async (_title, text) => text.replace("[abc12345:L3] assistant", "[12345678:L3] assistant");
  await h.command("--global");
  assert.equal(h.messages.length, 0);
  assert.match(h.notes.at(-1)!, /only original line anchors/i);
  h.ctx.ui.editor = async (_title, text) => text.split("\n").filter(line => !line.startsWith("[abc12345:")).join("\n");
  await h.command("--global");
  assert.equal(h.messages.length, 0);
  assert.equal(h.entries.length, 0);
  assert.match(h.notes.at(-1)!, /no session evidence remains/i);
  h.ctx.ui.editor = async (_title, text) => text.replace("selection list and default model", "redacted options");
  await h.command("--global");
  assert.equal(h.messages.length, 1);
  assert.match(h.messages[0].text, /redacted options/);
  assert.doesNotMatch(h.messages[0].text, /selection list and default model|OTHER_PROJECT_PRIVATE_TEXT/);
});

test("global preview can remove a whole evidence line, which is then not citable", async t => {
  const f = await dreamFixture(t);
  await seed(f);
  const h = harness(f);
  h.ctx.ui.editor = async (_title, text) => text.split("\n").filter(line => !line.startsWith("[abc12345:L3]")).join("\n");
  await h.command("--global");
  assert.equal(h.messages.length, 1);
  assert.match(h.messages[0].text, /\[abc12345:L2\]/);
  assert.doesNotMatch(h.messages[0].text, /\[abc12345:L3\]|selection list and default model/);
  assert.equal(h.finish(reply), undefined);
  await h.command("--global --mark");
  assert.match(h.notes.at(-1)!, /No completed Dream batch/);

  const kept = harness(f);
  kept.ctx.ui.editor = h.ctx.ui.editor;
  await kept.command("--global");
  assert.ok(kept.finish(reply.replace("abc12345:L3", "abc12345:L2")));
  await kept.command("--global --mark");
  const data = JSON.parse(await fs.readFile(path.join(f.dataRoot, "global", "dream-cursor.json"), "utf8"));
  assert.equal(Object.values(data.files as Record<string, { lastLine: number }>)[0].lastLine, 3);
});
