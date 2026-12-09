import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import type { TestContext } from "node:test";
import type { AutoDreamModelRegistry } from "../../src/handlers/auto-dream.js";
import { projectId } from "../../src/project.js";
import { DEFAULT_AUTO_DREAM_CONFIG } from "../../src/prompt-context.js";
import { git } from "../../src/store/local-git.js";
import { MemoryHistory } from "../../src/store/memory-history.js";
import { assistant, dreamFixture, NOW, session, user } from "./dream-fixtures.js";

export async function initRepo(cwd: string): Promise<void> {
  await git(["init", "--quiet"], { cwd, isolated: true });
  await git(["config", "--local", "user.name", "Test"], { cwd, isolated: true });
  await git(["config", "--local", "user.email", "test@localhost"], { cwd, isolated: true });
  await fs.writeFile(path.join(cwd, "README.md"), "# test\n", "utf8");
  await git(["add", "README.md"], { cwd, isolated: true });
  await git(["commit", "--quiet", "-m", "init"], { cwd, isolated: true });
}

export function mockModelRegistry(reply: (prompt: string) => string): AutoDreamModelRegistry {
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

export function firstAnchor(prompt: string): string {
  const m = prompt.match(/\[[\w-]+:L\d+\]/);
  assert.ok(m, "Expected at least one transcript anchor in prompt");
  return m[0];
}

export async function setupGovernanceRun(t: TestContext) {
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
