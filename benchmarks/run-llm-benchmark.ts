import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { runProjectAutoDream, type AutoDreamModelRegistry } from "../src/handlers/auto-dream.js";
import { projectId } from "../src/project.js";
import { DEFAULT_AUTO_DREAM_CONFIG } from "../src/prompt-context.js";
import { AtomicLockCoordinator } from "../src/store/atomic-lock-coordinator.js";
import { git } from "../src/store/local-git.js";
import { MemoryHistory } from "../src/store/memory-history.js";
import { searchTerms, TopicStore } from "../src/store/topic-store.js";
import { GOVERNANCE_SCENARIOS, type ScenarioState } from "./scenarios.js";

const NOW = Date.parse("2026-12-09T10:00:00Z");

async function initTempRepo(cwd: string): Promise<void> {
  await fs.mkdir(cwd, { recursive: true });
  await git(["init", "--quiet"], { cwd, isolated: true });
  await git(["config", "--local", "user.name", "Bench"], { cwd, isolated: true });
  await git(["config", "--local", "user.email", "bench@localhost"], { cwd, isolated: true });
  await fs.writeFile(path.join(cwd, "README.md"), "# bench\n", "utf8");
  await git(["add", "README.md"], { cwd, isolated: true });
  await git(["commit", "--quiet", "-m", "init"], { cwd, isolated: true });
}

async function writeSyntheticSession(
  sessionsDir: string,
  cwd: string,
  name: string,
  messages: { role: "user" | "assistant"; text: string }[],
): Promise<void> {
  const dir = path.join(sessionsDir, "bench");
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${name}.jsonl`);
  const header = { type: "session", version: 3, id: name, cwd, timestamp: new Date(NOW).toISOString() };
  const entries = messages.map((m) => ({
    type: "message",
    message: { role: m.role, content: [{ type: "text", text: m.text }], ...(m.role === "assistant" ? { stopReason: "stop" } : {}) },
  }));
  await fs.writeFile(file, `${[header, ...entries].map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
  await fs.utimes(file, NOW / 1000, NOW / 1000);
}

function createOpenAICompatibleRegistry(apiBase: string, apiKey: string, modelId: string): AutoDreamModelRegistry {
  return {
    find: (provider, id) => ({ provider, id, contextWindow: 64_000 }),
    streamSimple: (_model, context, options) => ({
      result: async () => {
        const res = await fetch(`${apiBase.replace(/\/$/, "")}/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
          signal: options?.signal,
          body: JSON.stringify({
            model: modelId,
            temperature: 0,
            max_tokens: options?.maxTokens ?? 4096,
            messages: [
              ...(context.systemPrompt ? [{ role: "system", content: context.systemPrompt }] : []),
              ...context.messages.map((m) => ({ role: m.role, content: m.content })),
            ],
          }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
        const data = await res.json() as { choices?: { finish_reason?: string; message?: { content?: string } }[] };
        const choice = data.choices?.[0];
        return {
          stopReason: choice?.finish_reason === "length" ? "length" : "stop",
          content: [{ type: "text", text: choice?.message?.content ?? "" }],
        };
      },
    }),
  };
}

async function main() {
  const apiBase = process.env.BENCH_API_BASE;
  const apiKey = process.env.BENCH_API_KEY;
  const modelId = process.env.BENCH_MODEL;
  const runs = Math.max(1, Number(process.env.BENCH_RUNS ?? "1"));

  if (!apiBase || !apiKey || !modelId) {
    console.error("Set BENCH_API_BASE, BENCH_API_KEY, and BENCH_MODEL to run LLM end-to-end governance benchmark.");
    console.error("Optional: BENCH_RUNS=3 to measure pass-rate stability across repeated runs.");
    process.exit(1);
  }

  const registry = createOpenAICompatibleRegistry(apiBase, apiKey, modelId);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-claude-memory-llm-bench-"));
  const results: { scenario: string; passedRuns: number; totalRuns: number; avgMs: number; downstreamPassRate: number }[] = [];

  try {
    for (const scenario of GOVERNANCE_SCENARIOS) {
      let passedRuns = 0;
      let totalMs = 0;
      let dqTotal = 0;
      let dqPassed = 0;

      for (let r = 0; r < runs; r++) {
        const caseDir = path.join(root, `${scenario.id}-run-${r}`);
        const repoDir = path.join(caseDir, "repo-acme-bench");
        const sessionsDir = path.join(caseDir, "sessions");
        const dataRoot = path.join(caseDir, "data");
        await initTempRepo(repoDir);

        const project = projectId(repoDir)!;
        const seedProjectStore = new TopicStore(path.join(dataRoot, "projects", project));
        const seedGlobalStore = new TopicStore(path.join(dataRoot, "global"));
        for (const t of scenario.initialProjectTopics) await seedProjectStore.create(t.slug, t.summary, t.content);
        for (const t of scenario.initialGlobalTopics) await seedGlobalStore.create(t.slug, t.summary, t.content);
        const history = new MemoryHistory(dataRoot);
        await history.init();
        const projectStore = new TopicStore(path.join(dataRoot, "projects", project), history);
        const globalStore = new TopicStore(path.join(dataRoot, "global"), history);
        for (const s of scenario.sessions) await writeSyntheticSession(sessionsDir, repoDir, s.name, s.messages);

        const t0 = performance.now();
        const outcome = await runProjectAutoDream({
          dataRoot,
          sessionsDir,
          cwd: repoDir,
          project,
          currentSessionId: "bench-current",
          history,
          config: { ...DEFAULT_AUTO_DREAM_CONFIG, enabled: true, minSessions: 1, promoteGlobal: true },
          modelRegistry: registry,
          currentModel: { provider: "bench-llm", id: modelId, contextWindow: 64_000 },
          now: NOW,
        });
        totalMs += performance.now() - t0;

        const state: ScenarioState = {
          outcomeStatus: outcome.status,
          outcomeReason: outcome.status === "committed" ? undefined : outcome.reason,
          projectTopics: new Map((await projectStore.bodies()).map((b) => [b.slug, b.content])),
          globalTopics: new Map((await globalStore.bodies()).map((b) => [b.slug, b.content])),
          promptText: "llm-run",
        };
        const checks = scenario.verify(state).filter((c) => c.name !== "prompt-received-check-signal");
        if (checks.every((c) => c.passed)) passedRuns++;

        for (const dq of scenario.downstreamQueries) {
          dqTotal++;
          const matches = [
            ...(await projectStore.search(searchTerms(dq.query))),
            ...(await globalStore.search(searchTerms(dq.query))),
          ].sort((a, b) => b.score - a.score);
          const top = matches[0];
          const raw = top ? (state.projectTopics.get(top.slug) ?? state.globalTopics.get(top.slug) ?? "") : "";
          const ok = Boolean(top && top.slug === dq.expectedTopic)
            && !(dq.mustContain?.some((n) => !raw.includes(n)))
            && !(dq.mustNotContain?.some((n) => raw.includes(n)));
          if (ok) dqPassed++;
        }
      }

      results.push({
        scenario: scenario.id,
        passedRuns,
        totalRuns: runs,
        avgMs: Number((totalMs / runs).toFixed(0)),
        downstreamPassRate: dqTotal ? Number((dqPassed / dqTotal).toFixed(2)) : 1,
      });
    }

    console.log(`\n=== LLM Governance Benchmark (${modelId}, runs=${runs}) ===`);
    for (const row of results) {
      console.log(`${row.scenario.padEnd(26)} pass=${row.passedRuns}/${row.totalRuns}  downstream=${(row.downstreamPassRate * 100).toFixed(0)}%  avg=${row.avgMs}ms`);
    }
  } finally {
    AtomicLockCoordinator.closeHandles();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  }
}

void main();
