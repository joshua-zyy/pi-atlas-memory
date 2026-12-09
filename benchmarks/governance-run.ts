import fs from "node:fs/promises";
import path from "node:path";
import { runProjectAutoDream, type AutoDreamModelRef, type AutoDreamModelRegistry } from "../src/handlers/auto-dream.js";
import { projectId } from "../src/project.js";
import { DEFAULT_AUTO_DREAM_CONFIG } from "../src/prompt-context.js";
import { git } from "../src/store/local-git.js";
import { MemoryHistory } from "../src/store/memory-history.js";
import { searchTerms, TopicStore } from "../src/store/topic-store.js";
import { piSessionJsonl } from "./pi-session.js";
import { topicBody, type GovernanceScenario, type ScenarioState, type SeedMessage } from "./scenarios.js";

export const NOW = Date.parse("2026-12-09T10:00:00Z");

export async function initFixtureRepo(cwd: string): Promise<void> {
  await fs.mkdir(cwd, { recursive: true });
  await git(["init", "--quiet", "--template="], { cwd, isolated: true });
}

export async function writeSyntheticSession(
  sessionsDir: string, cwd: string, name: string, messages: SeedMessage[], mtime = NOW,
): Promise<void> {
  const dir = path.join(sessionsDir, "bench");
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${name}.jsonl`);
  await fs.writeFile(file, piSessionJsonl(name, cwd, new Date(mtime), messages.map(({ role, text }) => ({ role, content: text }))));
  await fs.utimes(file, mtime / 1000, mtime / 1000);
}

async function readDocuments(store: TopicStore) {
  return new Map(await Promise.all((await store.bodies()).map(async ({ slug }) => [slug, await store.read(slug)] as const)));
}

export async function runGovernanceCase(
  caseDir: string, scenario: GovernanceScenario, registry: AutoDreamModelRegistry, model: AutoDreamModelRef,
) {
  const cwd = path.join(caseDir, "repo-acme-bench");
  const sessionsDir = path.join(caseDir, "sessions");
  const dataRoot = path.join(caseDir, "data");
  await initFixtureRepo(cwd);
  const project = projectId(cwd)!;
  const projectDir = path.join(dataRoot, "projects", project);
  const globalDir = path.join(dataRoot, "global");
  for (const [dir, topics] of [[projectDir, scenario.initialProjectTopics], [globalDir, scenario.initialGlobalTopics]] as const) {
    const store = new TopicStore(dir);
    for (const { slug, summary, content } of topics) await store.create(slug, summary, content);
  }
  for (const { name, messages } of scenario.sessions) await writeSyntheticSession(sessionsDir, cwd, name, messages);

  const history = new MemoryHistory(dataRoot);
  let promptText = "";
  const outcome = await runProjectAutoDream({
    dataRoot, sessionsDir, cwd, project, currentSessionId: "bench-current", history, now: NOW,
    config: { ...DEFAULT_AUTO_DREAM_CONFIG, enabled: true, minSessions: 1, promoteGlobal: true },
    modelRegistry: {
      find: (provider, id) => registry.find(provider, id),
      streamSimple: (ref, context, options) => {
        promptText = context.messages[0].content;
        return registry.streamSimple(ref, context, options);
      },
    },
    currentModel: model,
  });

  const projectStore = new TopicStore(projectDir);
  const globalStore = new TopicStore(globalDir);
  const [projectTopics, globalTopics] = await Promise.all([readDocuments(projectStore), readDocuments(globalStore)]);
  const state: ScenarioState = {
    outcomeStatus: outcome.status,
    outcomeReason: outcome.status === "committed" ? undefined : outcome.reason,
    projectTopics, globalTopics,
    promptText,
  };
  const downstream = [];
  for (const query of scenario.downstreamQueries) {
    const terms = searchTerms(query.query);
    const [projectMatches, globalMatches] = await Promise.all([projectStore.search(terms), globalStore.search(terms)]);
    const top = [
      ...projectMatches.map((match) => ({ ...match, scope: "project" as const })),
      ...globalMatches.map((match) => ({ ...match, scope: "global" as const })),
    ].sort((a, b) => b.score - a.score)[0];
    const topicsByScope = { project: projectTopics, global: globalTopics };
    const body = top ? topicBody(topicsByScope[top.scope].get(top.slug)!) : "";
    downstream.push({
      ...query,
      mustContain: query.mustContain?.map(String),
      observedTopic: top?.slug ?? null,
      observedScope: top?.scope ?? null,
      passed: top !== undefined
        && (query.expectedTopic === undefined || top.slug === query.expectedTopic)
        && (query.expectedScope === undefined || top.scope === query.expectedScope)
        && !query.mustContain?.some((needle) => typeof needle === "string" ? !body.includes(needle) : !needle.test(body))
        && !query.mustNotContain?.some((needle) => body.includes(needle)),
    });
  }
  return { outcome, state, checks: scenario.verify(state), downstream };
}
