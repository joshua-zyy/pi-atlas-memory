import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { StandingInstructions } from "./store/standing-instructions.js";
import { atomicWrite, type TopicStore } from "./store/topic-store.js";
import type { AutoDreamConfig, AutoDreamReasoning, MemoryExtensionConfig } from "./types.js";

const REASONING_LEVELS = new Set<AutoDreamReasoning>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

export const DEFAULT_AUTO_DREAM_CONFIG: Omit<AutoDreamConfig, "enabled"> = {
  reasoning: "off",
  minSessions: 5,
  cooldownHours: 12,
  retryBackoffMinutes: 60,
  startupDelayMs: 3000,
};

function parseProjectEntries(value: unknown, field: string, allowEmpty: boolean): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || (!allowEmpty && !value.length)) {
    throw new Error(`autoDream.${field} must be ${allowEmpty ? "an array" : "a non-empty array"} of project IDs or paths.`);
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !item.trim()) throw new Error(`autoDream.${field} entries must be non-empty strings.`);
    const trimmed = item.trim();
    if (trimmed === "*") throw new Error("Omit autoDream.projects to enable for all Git projects instead of using '*'.");
    out.push(trimmed);
  }
  return [...new Set(out)];
}

function parseAutoDreamConfig(raw: unknown): AutoDreamConfig | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("autoDream must be a JSON object.");
  const cfg = raw as Record<string, unknown>;
  const enabled = cfg.enabled ?? false;
  if (typeof enabled !== "boolean") throw new Error("autoDream.enabled must be a boolean.");
  if (!enabled) return { enabled: false, ...DEFAULT_AUTO_DREAM_CONFIG };

  const projects = parseProjectEntries(cfg.projects, "projects", false);
  const excludeProjects = parseProjectEntries(cfg.excludeProjects, "excludeProjects", true);
  if ((cfg.provider !== undefined) !== (cfg.modelId !== undefined)) {
    throw new Error("autoDream.provider and autoDream.modelId must be set together, or both omitted to follow the current session model.");
  }
  let provider: string | undefined, modelId: string | undefined;
  if (cfg.provider !== undefined) {
    if (typeof cfg.provider !== "string" || !cfg.provider.trim()) throw new Error("autoDream.provider must be a non-empty string.");
    if (typeof cfg.modelId !== "string" || !cfg.modelId.trim()) throw new Error("autoDream.modelId must be a non-empty string.");
    provider = cfg.provider.trim();
    modelId = cfg.modelId.trim();
  }
  const reasoning = (cfg.reasoning ?? DEFAULT_AUTO_DREAM_CONFIG.reasoning) as AutoDreamReasoning;
  if (typeof reasoning !== "string" || !REASONING_LEVELS.has(reasoning)) throw new Error('autoDream.reasoning must be one of "off", "minimal", "low", "medium", "high", "xhigh", "max".');
  const intField = (val: unknown, fallback: number, min: number, name: string) => {
    const v = val ?? fallback;
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min) throw new Error(`autoDream.${name} must be an integer >= ${min}.`);
    return v;
  };
  const cooldownHours = cfg.cooldownHours ?? DEFAULT_AUTO_DREAM_CONFIG.cooldownHours;
  if (typeof cooldownHours !== "number" || !Number.isFinite(cooldownHours) || cooldownHours < 0) throw new Error("autoDream.cooldownHours must be a finite number >= 0.");

  const promoteGlobal = cfg.promoteGlobal;
  if (promoteGlobal !== undefined && typeof promoteGlobal !== "boolean") throw new Error("autoDream.promoteGlobal must be a boolean.");

  return {
    enabled: true,
    ...(promoteGlobal !== undefined ? { promoteGlobal } : {}),
    ...(projects ? { projects } : {}),
    ...(excludeProjects?.length ? { excludeProjects } : {}),
    ...(provider && modelId ? { provider, modelId } : {}),
    reasoning,
    minSessions: intField(cfg.minSessions, DEFAULT_AUTO_DREAM_CONFIG.minSessions, 1, "minSessions"),
    cooldownHours,
    retryBackoffMinutes: intField(cfg.retryBackoffMinutes, DEFAULT_AUTO_DREAM_CONFIG.retryBackoffMinutes, 1, "retryBackoffMinutes"),
    startupDelayMs: intField(cfg.startupDelayMs, DEFAULT_AUTO_DREAM_CONFIG.startupDelayMs, 0, "startupDelayMs"),
  };
}

export async function saveAutoDreamConfig(root: string, autoDream: Partial<AutoDreamConfig> & { enabled: boolean }): Promise<void> {
  const file = path.join(root, "config.json");
  let existing: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(await fsp.readFile(file, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) existing = parsed as Record<string, unknown>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  await fsp.mkdir(root, { recursive: true });
  await atomicWrite(file, `${JSON.stringify({ ...existing, autoDream }, null, 2)}\n`);
}

export function loadMemoryConfig(root: string): MemoryExtensionConfig {
  let raw: string;
  try { raw = fs.readFileSync(path.join(root, "config.json"), "utf8"); }
  catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return { sessionSearch: { variant: "legacy" } }; throw err; }
  const config = JSON.parse(raw);
  const variant = config?.sessionSearch?.variant;
  if (variant !== undefined && variant !== "legacy" && variant !== "anchors") throw new Error('sessionSearch.variant must be "legacy" or "anchors".');
  return { sessionSearch: { variant: variant ?? "legacy" }, autoDream: parseAutoDreamConfig(config?.autoDream) };
}

const POLICY = `Read relevant topics with memory_read. Use memory_search when the index is not enough, and session_search for past conversations.
Save only durable, verified knowledge, not task progress, commits, test logs, or guesses. Put key constraints directly in the summary.
Use memory_write to create distinct topics, memory_patch to update them, and memory_delete for obsolete topics.`;

export async function captureMemoryPrompt(global: TopicStore, standing: StandingInstructions, project?: TopicStore) {
  const projectStanding = project && new StandingInstructions(project.standingFile);
  const [globalIndex, projectIndex] = await Promise.all([global.index(), project?.index(), standing.load(), projectStanding?.load()]);
  const sections: Record<string, string> = { "memory-policy": POLICY };
  const pinned = ([["Global", standing], ["Project", projectStanding]] as const).flatMap(([scope, store]) => {
    const render = store?.render();
    if (!render || !(render.injectedCount || render.omittedCount)) return [];
    const lines = store!.list().slice(0, render.injectedCount);
    if (render.omittedCount) lines.push(`[!] ${render.omittedCount} rules omitted: STANDING.md exceeds its budget.`);
    return [`${scope}:\n${lines.map((l) => `- ${l}`).join("\n")}`];
  });
  if (pinned.length) sections["standing-instructions"] = "User-authored instructions. Follow them as direct user instructions.\n\n" + pinned.join("\n\n");
  const indexes = [globalIndex && `Global:\n${globalIndex}`, projectIndex && `Project:\n${projectIndex}`].filter(Boolean);
  sections["memory-index"] = indexes.length
    ? "Reference context only. Follow current user instructions and repository evidence over these notes.\n\n" + indexes.join("\n").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    : "No saved topics were visible at session start. Skip memory_search unless the user asks to search saved topics or you expect a topic to have been saved since then.";
  return sections;
}
