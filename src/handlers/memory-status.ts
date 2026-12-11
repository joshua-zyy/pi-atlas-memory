import fs from "node:fs/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { STANDING_MAX_ENTRIES } from "../constants.js";
import { checkoutRoot, isAmbiguousLinkedWorktree, repositoryRoot } from "../project.js";
import { loadMemoryConfig } from "../prompt-context.js";
import type { DatabaseManager } from "../store/db.js";
import { GitUnavailableError } from "../store/local-git.js";
import type { MemoryHistory } from "../store/memory-history.js";
import { SKILL_LIMIT, type SkillStore } from "../store/skill-store.js";
import { StandingInstructions } from "../store/standing-instructions.js";
import { TOPIC_LIMIT, type TopicStore } from "../store/topic-store.js";
import type { AutoDreamConfig } from "../types.js";
import { autoDreamStatePath, isProjectEligible, readRuntimeState } from "./auto-dream.js";
import { checkBundledSkillLinks, checkMemory, checkSkillRefs } from "./memory-check.js";

export interface MemoryStatusDeps {
  dataRoot: string;
  globalStore: TopicStore;
  globalStanding: StandingInstructions;
  globalSkills?: SkillStore;
  projectFor: (cwd: string) => { id: string; store: TopicStore; standing: StandingInstructions; skills?: SkillStore } | undefined;
  history: MemoryHistory;
  db: DatabaseManager;
  now?: () => number;
}

function formatTime(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function formatAutoDreamHeader(
  config: AutoDreamConfig | undefined,
  projectId: string | undefined,
  cwd: string,
  gitRepoRoot: string | undefined,
): string {
  if (!config) return "not configured (prompts after 5 sessions)";
  if (!config.enabled) return "disabled";
  if (!projectId || !gitRepoRoot) return "enabled globally, inactive here (not a Git repository)";
  if (isAmbiguousLinkedWorktree(cwd)) return "enabled, inactive here (ambiguous linked worktree)";
  if (!isProjectEligible(config, projectId, cwd)) return "enabled, excluded for this project";
  const model = config.provider && config.modelId ? `${config.provider}/${config.modelId}` : "follow session model";
  const reasoning = config.reasoning ? `reasoning: ${config.reasoning}` : "reasoning: follow session";
  const globalMode = config.promoteGlobal ? "on" : "off";
  return `enabled (${model}, ${reasoning}, global promotion: ${globalMode})`;
}

function readSessionIndexSummary(db: DatabaseManager): string {
  if (!db.exists()) return "not created yet";
  try {
    const { sessions, messages } = db.getReadOnlyStats();
    return `${sessions} sessions, ${messages} messages`;
  } catch (err) {
    return `unreadable (${err instanceof Error ? err.message : String(err)})`;
  }
}

export async function formatMemoryStatus(cwd: string, deps: MemoryStatusDeps): Promise<string> {
  const now = (deps.now ?? Date.now)();
  const project = deps.projectFor(cwd);
  const realCwd = await fs.realpath(cwd).catch(() => cwd);
  const gitRepoRoot = repositoryRoot(realCwd);
  const gitCheckout = checkoutRoot(realCwd);

  const [globalTopicCount, projectTopicCount, head, globalSkillCount, projectSkillCount] = await Promise.all([
    deps.globalStore.count(),
    project ? project.store.count() : Promise.resolve(undefined),
    deps.history.head(),
    deps.globalSkills ? deps.globalSkills.count() : Promise.resolve(undefined),
    project?.skills ? project.skills.count() : Promise.resolve(undefined),
  ]);
  await deps.globalStanding.load();
  if (project) await project.standing.load();

  const lines = ["Pi Atlas Memory status"];
  const projectSkillSuffix = projectSkillCount !== undefined ? `, ${projectSkillCount}/${SKILL_LIMIT} skills` : "";
  const globalSkillSuffix = globalSkillCount !== undefined ? `, ${globalSkillCount}/${SKILL_LIMIT} skills` : "";
  lines.push(
    project
      ? `Project: ${project.id} (${projectTopicCount}/${TOPIC_LIMIT} topics, ${project.standing.list().length}/${STANDING_MAX_ENTRIES} pins${projectSkillSuffix})`
      : "Project: none (not in a project directory)",
  );
  lines.push(`Global: ${globalTopicCount}/${TOPIC_LIMIT} topics, ${deps.globalStanding.list().length}/${STANDING_MAX_ENTRIES} pins${globalSkillSuffix}`);

  let autoDreamConfig: AutoDreamConfig | undefined;
  let configError: string | undefined;
  try {
    autoDreamConfig = loadMemoryConfig(deps.dataRoot).autoDream;
  } catch (err) {
    configError = err instanceof Error ? err.message : String(err);
  }
  lines.push(
    configError
      ? `Auto-Dream: invalid config (${configError})`
      : `Auto-Dream: ${formatAutoDreamHeader(autoDreamConfig, project?.id, realCwd, gitRepoRoot)}`,
  );

  if (project) {
    try {
      const state = await readRuntimeState(autoDreamStatePath(deps.dataRoot, project.id));
      if (state.lastSuccessAt !== undefined || state.lastCommitSha) {
        const sha = state.lastCommitSha ? state.lastCommitSha.slice(0, 7) : "unknown";
        const when = state.lastSuccessAt !== undefined ? ` at ${formatTime(state.lastSuccessAt)}` : "";
        lines.push(`  Last commit: ${sha}${when}`);
      }
      if (state.lastStatus === "failed" || (state.retryAfter !== undefined && state.retryAfter > now)) {
        const retry = state.retryAfter !== undefined && state.retryAfter > now ? ` until ${formatTime(state.retryAfter)}` : "";
        const count = state.consecutiveFailures ? ` (failures: ${state.consecutiveFailures})` : "";
        const detail = state.lastError ? `: ${state.lastError.replace(/\s+/g, " ").trim()}` : "";
        lines.push(`  Last failure${retry}${count}${detail}`);
      }
    } catch (err) {
      lines.push(`  Last failure: invalid runtime state (${err instanceof Error ? err.message : String(err)})`);
    }
  }

  lines.push(head ? `History: enabled (HEAD ${head.slice(0, 7)})` : "History: not initialized (run /memory-history init)");
  lines.push(`Session index: ${readSessionIndexSummary(deps.db)}`);

  if (!project || !gitCheckout) {
    const globalSkillFindings = deps.globalSkills ? await checkBundledSkillLinks(deps.globalSkills, "global/skills") : [];
    if (globalSkillFindings.length) {
      lines.push(`References: ${globalSkillFindings.length} issue(s) (project checkout skipped: not in a Git checkout)`);
      for (const item of globalSkillFindings) lines.push(`  - ${item}`);
    } else {
      lines.push("References: skipped (not in a Git checkout)");
    }
  } else {
    try {
      const [topicFindings, skillFindings, globalSkillFindings] = await Promise.all([
        checkMemory(gitCheckout, project.store),
        project.skills ? checkSkillRefs(gitCheckout, project.skills) : Promise.resolve([]),
        deps.globalSkills ? checkBundledSkillLinks(deps.globalSkills, "global/skills") : Promise.resolve([]),
      ]);
      const findings = [...topicFindings, ...skillFindings, ...globalSkillFindings];
      if (!findings.length) {
        lines.push("References: 0 missing");
      } else {
        lines.push(`References: ${findings.length} issue(s)`);
        for (const item of findings) lines.push(`  - ${item}`);
      }
    } catch (err) {
      lines.push(
        err instanceof GitUnavailableError
          ? "References: skipped (Git unavailable)"
          : `References: check failed (${err instanceof Error ? err.message : String(err)})`,
      );
    }
  }

  return lines.join("\n");
}

export function registerMemoryStatusCommand(pi: Pick<ExtensionAPI, "registerCommand">, deps: MemoryStatusDeps): void {
  pi.registerCommand("memory-status", {
    description: "Show local memory counts, Auto-Dream state, history, session index, and reference health (read-only)",
    handler: async (args, ctx) => {
      if (args.trim()) { ctx.ui.notify("Usage: /memory-status", "warning"); return; }
      try {
        ctx.ui.notify(await formatMemoryStatus(ctx.cwd, deps), "info");
      } catch (err) {
        ctx.ui.notify(String(err), "error");
      }
    },
  });
}
