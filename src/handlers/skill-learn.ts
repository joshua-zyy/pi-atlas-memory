import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { repositoryRoot } from "../project.js";
import { buildSkillLearnPrompt } from "../prompts/skill-learn-guide.js";
import type { GlobalPrivacyContext } from "../store/global-privacy-gate.js";
import type { MemoryHistory } from "../store/memory-history.js";
import {
  normalizeSkillName, SKILL_MAX_DESCRIPTION_LENGTH, SKILL_MAX_NAME_LENGTH,
  type PlannedSkillWrite, type SkillSaveResult, type SkillStore,
} from "../store/skill-store.js";
import { reloadAndNotify } from "./memory-history.js";

const SKILL_SAVE = "skill_save";
const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls", "memory_read", "memory_search", "session_search", SKILL_SAVE]);
const INACTIVE = "skill_save is only available during an active /memory-learn turn.";
const FLAGS = new Set(["--list", "--delete", "--project", "--global", "--manual", "--auto", "--progressive", "--confirm"]);

type Scope = "project" | "global";
type Trigger = "progressive" | "manual";
interface ProjectSkills { id: string; store: SkillStore; }
interface LearnDeps { globalStore: SkillStore; projectFor: (cwd: string) => ProjectSkills | undefined; history: MemoryHistory; }
interface Target { scope: Scope; store: SkillStore; }
interface Draft extends Target { plan: PlannedSkillWrite; }
interface Saved { scope: Scope; result: SkillSaveResult; }
interface LearnRun {
  sessionId: string; targets: Target[]; trigger?: Trigger; expectedHead?: string;
  privacyContext?: GlobalPrivacyContext; external: Set<string>;
  inFlight: boolean; privacyRetried: boolean; outcome?: Saved | "cancelled";
}

type ParsedArgs = { scope?: Scope } & (
  | { action: "learn"; trigger?: Trigger; hint?: string }
  | { action: "list" }
  | { action: "delete"; confirm: boolean; targetName: string }
);

export function parseLearnArgs(raw: string): ParsedArgs | { error: string } {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  const positional = tokens.filter((t) => !t.startsWith("--"));
  const flags = new Set(tokens.filter((t) => t.startsWith("--")));
  const unknown = [...flags].find((flag) => !FLAGS.has(flag));
  if (unknown) return { error: `Unknown option "${unknown}". Usage: /memory-learn [--project|--global] [--auto|--manual] [hint] | --list | --delete <name>` };
  if (flags.has("--project") && flags.has("--global")) return { error: "Cannot specify both --project and --global." };
  let scope: Scope | undefined;
  if (flags.has("--project")) scope = "project";
  if (flags.has("--global")) scope = "global";
  const manual = flags.has("--manual"), auto = flags.has("--auto") || flags.has("--progressive");
  if (manual && auto) return { error: "Cannot specify both --manual and --auto." };
  const confirm = flags.has("--confirm");
  if (tokens.filter((t) => t === "--list" || t === "--delete").length > 1) return { error: "Use --list or --delete only once." };
  if (flags.has("--list")) {
    if (manual || auto || confirm || positional.length) return { error: "Usage: /memory-learn --list [--project|--global]" };
    return { action: "list", scope };
  }
  if (flags.has("--delete")) {
    if (manual || auto || positional.length !== 1) return { error: "Usage: /memory-learn --delete <name> [--project|--global] [--confirm]" };
    return { action: "delete", scope, confirm, targetName: positional[0] };
  }
  if (confirm) return { error: "--confirm is only valid with --delete." };
  let trigger: Trigger | undefined;
  if (manual) trigger = "manual";
  if (auto) trigger = "progressive";
  return { action: "learn", scope, trigger, hint: positional.join(" ") || undefined };
}

const errorText = (err: unknown) => err instanceof Error ? err.message : String(err);
const scopeText = (scope: Scope) => scope === "project" ? "Project" : "Global";
const triggerText = (mode: Trigger, name: string) => mode === "manual" ? `manual-only (/skill:${name})` : "progressive disclosure";
const reply = <T>(text: string, details: T) => ({ content: [{ type: "text" as const, text }], details });

async function handleList(ctx: ExtensionCommandContext, targets: Target[], project?: ProjectSkills) {
  if (!targets.length) return ctx.ui.notify("There is no project here. Omit --project or use --global.", "warning");
  const lines: string[] = [];
  for (const { scope, store } of targets) {
    const list = await store.list();
    lines.push(`${scopeText(scope)} skills (${scope === "project" ? `${project!.id}, ` : ""}${list.length}):`);
    if (!list.length) lines.push("  (none)");
    for (const s of list) lines.push(`  - ${s.name} (${s.disableModelInvocation ? "manual" : "progressive"}): ${s.description}`);
  }
  ctx.ui.notify(lines.join("\n"), "info");
}

async function handleDelete(ctx: ExtensionCommandContext, targets: Target[], history: MemoryHistory, args: Extract<ParsedArgs, { action: "delete" }>) {
  let name: string;
  try { name = normalizeSkillName(args.targetName); }
  catch (err) { return ctx.ui.notify(errorText(err), "warning"); }
  if (await history.enabled()) await history.recoverAllPendingSkillBatches();
  if (!targets.length) return ctx.ui.notify("There is no project here. Use --global to delete a global skill.", "warning");
  const matches = [];
  for (const target of targets) {
    const skill = await target.store.read(name);
    if (skill) matches.push({ ...target, skill });
  }
  if (matches.length > 1) return ctx.ui.notify(`Skill "${name}" exists in both project and global scopes. Pass --project or --global.`, "warning");
  const found = matches[0];
  if (!found) return ctx.ui.notify(`Skill "${name}" was not found${args.scope ? ` in ${args.scope} scope` : ""}.`, "warning");
  if (!args.confirm) {
    if (!ctx.hasUI) return ctx.ui.notify(`Use /memory-learn --delete ${name} --${found.scope} --confirm in non-interactive mode.`, "warning");
    const count = found.skill.attachments.length;
    if (!await ctx.ui.confirm(`Delete ${found.scope} skill "${name}"?`, `This removes SKILL.md${count ? ` and ${count} bundled file(s)` : ""}.`)) return;
  }
  const { commitSha } = await found.store.delete(name);
  await reloadAndNotify(ctx, `Deleted ${found.scope} skill "${name}"${commitSha ? ` (commit ${commitSha.slice(0, 7)})` : ""}`);
}

async function findExisting(hint: string | undefined, targets: Target[]) {
  if (!hint) return;
  let name: string;
  try { name = normalizeSkillName(hint.split(/\s+/)[0]); }
  catch { return; } // Free-text hints need not start with a skill name.
  for (const { scope, store } of targets) {
    const skill = await store.read(name);
    if (skill) return { scope, skill };
  }
}

interface Recommendation { recommended_scope: Scope; recommended_trigger: Trigger; scope_reason: string; trigger_reason: string; }
async function chooseSkill(ctx: ExtensionToolContext, run: LearnRun, drafts: Draft[], args: Recommendation, signal?: AbortSignal, globalError?: string) {
  const triggers: Trigger[] = run.trigger ? [run.trigger] : ["progressive", "manual"];
  const trigger = run.trigger ?? args.recommended_trigger;
  const draft = drafts.find((d) => d.scope === args.recommended_scope) ?? drafts[0];
  if (!ctx.hasUI) return { ...draft, trigger };
  const options = drafts.flatMap((d) => triggers.map((t) => ({ ...d, trigger: t })));
  const recommended = (option: typeof options[number]) => option.scope === draft.scope && option.trigger === trigger;
  options.sort((a, b) => Number(recommended(b)) - Number(recommended(a)));
  const { name, mode, addedFiles, updatedFiles, removedFiles } = draft.plan;
  const modesDiffer = drafts.some((d) => d.plan.mode !== mode);
  const labels = new Map(options.map((o) => [
    `${scopeText(o.scope)} · ${triggerText(o.trigger, name)}${modesDiffer ? ` [${o.plan.mode}]` : ""}${recommended(o) ? " (Recommended)" : ""}`, o,
  ]));
  const files = ["SKILL.md", ...addedFiles.map((f) => `+${f}`), ...updatedFiles.map((f) => `~${f}`), ...removedFiles.map((f) => `-${f}`)];
  const reasons = [args.scope_reason.trim(), args.trigger_reason.trim()].filter(Boolean).join("; ");
  const suggestion = `${draft.scope} · ${trigger}${reasons ? ` (${reasons})` : ""}`;
  const title = `${mode === "create" ? "Create" : "Update"} skill "${name}" [${files.join(", ")}]? Suggestion: ${suggestion}${globalError ? ` | Global unavailable: ${globalError}` : ""}`;
  const picked = await ctx.ui.select(title, [...labels.keys(), "Cancel (do not save)"], { signal });
  return picked === undefined ? undefined : labels.get(picked);
}

export function registerSkillLearn(pi: ExtensionAPI, { globalStore, projectFor, history }: LearnDeps): void {
  let activeRun: LearnRun | undefined;
  const runFor = (ctx: ExtensionContext) => activeRun && activeRun.sessionId === ctx.sessionManager.getSessionId() ? activeRun : undefined;
  const stripTool = () => {
    const tools = pi.getActiveTools();
    if (tools.includes(SKILL_SAVE)) pi.setActiveTools(tools.filter((name) => name !== SKILL_SAVE));
  };
  const clearRun = () => { activeRun = undefined; stripTool(); };
  pi.on("session_start", clearRun);
  pi.on("input", (ev, ctx) => { if (activeRun && ev.source !== "extension" && ctx.isIdle() && runFor(ctx)) clearRun(); });
  pi.on("before_agent_start", (_ev, ctx) => { if (!runFor(ctx)) stripTool(); });
  pi.on("tool_call", (ev, ctx) => {
    if (!activeRun || !runFor(ctx)) return ev.toolName === SKILL_SAVE ? { block: true, reason: INACTIVE } : undefined;
    if (!READ_ONLY_TOOLS.has(ev.toolName)) return {
      block: true, reason: "During /memory-learn, use skill_save to persist the skill. Direct file writes and shell execution are disabled.",
    };
  });

  pi.registerTool({
    name: SKILL_SAVE,
    label: "Save skill",
    description: "Validate and persist a reusable Pi Agent Skill during /memory-learn.",
    defaultActive: false,
    executionMode: "sequential",
    parameters: Type.Object({
      name: Type.String({ description: "ASCII kebab-case skill name.", maxLength: SKILL_MAX_NAME_LENGTH }),
      description: Type.String({ description: "Third-person description: what it does and when to use it.", maxLength: SKILL_MAX_DESCRIPTION_LENGTH }),
      instructions: Type.String({ description: "Markdown body for SKILL.md without frontmatter (target 200 lines, max 500)." }),
      files: Type.Optional(Type.Array(Type.Object({
        path: Type.String({ description: "Forward-slash path under scripts/, references/, or assets/." }),
        content: Type.String({ description: "UTF-8 bundled file content." }),
      }))),
      remove_files: Type.Optional(Type.Array(Type.String({ description: "Existing attachment paths to remove on update." }))),
      recommended_scope: Type.Union([Type.Literal("project"), Type.Literal("global")]),
      scope_reason: Type.String({ description: "One-line reason for the recommended scope." }),
      recommended_trigger: Type.Union([Type.Literal("progressive"), Type.Literal("manual")]),
      trigger_reason: Type.String({ description: "One-line reason for the recommended trigger." }),
    }),
    execute: async (_id, args, signal, _onUpdate, ctx) => {
      const run = runFor(ctx);
      if (!run) throw new Error(INACTIVE);
      if (run.outcome) return reply(`Skill save was already ${run.outcome === "cancelled" ? "cancelled" : "completed"} in this /memory-learn turn.`, { skipped: true });
      if (run.inFlight) throw new Error("Only one skill_save call is allowed at a time during /memory-learn.");
      const name = normalizeSkillName(args.name);
      const cancel = (aborted: boolean) => {
        run.outcome = "cancelled";
        return reply(`Skill save ${aborted ? "aborted before writing" : "cancelled by user"}. Nothing was written.`, { cancelled: true, aborted, name });
      };
      run.inFlight = true;
      try {
        if (signal?.aborted) return cancel(true);
        if (run.external.has(name)) throw new Error(`Skill name "${name}" collides with an externally installed Pi skill. Choose a different name and call skill_save again.`);
        const input = { name, description: args.description, instructions: args.instructions, files: args.files, removeFiles: args.remove_files };
        const drafts: Draft[] = [], errors = new Map<Scope, string>();
        for (const target of run.targets) {
          try {
            const plan = await target.store.planSave(input, run.privacyContext);
            drafts.push({ ...target, plan });
          } catch (err) { errors.set(target.scope, errorText(err)); }
        }
        const globalError = errors.get("global");
        if (signal?.aborted) return cancel(true);
        if (!drafts.length) {
          if (globalError?.startsWith("Global skill privacy gate blocked") && !run.privacyRetried) {
            run.privacyRetried = true;
            throw new Error(`${globalError} Sanitize repository-specific paths/identifiers and call skill_save again.`);
          }
          throw new Error(errors.get("project") ?? globalError ?? "Skill validation failed.");
        }
        const choice = await chooseSkill(ctx, run, drafts, args, signal, globalError);
        if (signal?.aborted) return cancel(true);
        if (!choice) return cancel(false);
        const { scope, store, trigger } = choice;
        const result = await store.save({ ...input, disableModelInvocation: trigger === "manual" }, {
          expectedHead: run.expectedHead, privacyContext: run.privacyContext, signal,
        });
        run.outcome = { scope, result };
        const sha = result.commitSha ? ` [commit ${result.commitSha.slice(0, 7)}]` : "";
        const files = ["SKILL.md", ...result.attachments].join(", ");
        const verb = result.status === "created" ? "Created" : "Updated";
        const text = result.status === "unchanged" ? `Skill ${scope}/${name} is already up to date; no files changed.`
          : `${verb} ${scope} skill "${name}" (${triggerText(trigger, name)})${sha}. Files: ${files}. Path: ${result.filePath}`;
        return reply(text, { scope, ...result });
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") return cancel(true);
        throw err;
      } finally { run.inFlight = false; }
    },
  });

  pi.registerCommand("memory-learn", {
    description: "Distill a verified workflow into a Pi skill ([--project|--global] [--auto|--manual] [hint] | --list | --delete <name>)",
    handler: async (raw, ctx) => {
      const args = parseLearnArgs(raw);
      if ("error" in args) return ctx.ui.notify(args.error, "warning");
      const project = projectFor(ctx.cwd);
      const targets: Target[] = [];
      if (project && args.scope !== "global") targets.push({ scope: "project", store: project.store });
      if (args.scope !== "project") targets.push({ scope: "global", store: globalStore });
      try {
        if (args.action === "list") return await handleList(ctx, targets, project);
        if (args.action === "delete") return await handleDelete(ctx, targets, history, args);
        const idle = () => ctx.isIdle() && !ctx.hasPendingMessages();
        if (activeRun) return ctx.ui.notify("Another /memory-learn run is already in progress.", "warning");
        if (!idle()) return ctx.ui.notify("Wait for the current response and queued messages to finish before running /memory-learn.", "warning");
        if (!targets.length) return ctx.ui.notify("There is no project here. Use --global or start Pi from the target repository.", "warning");
        if (!ctx.hasUI && !(args.scope && args.trigger)) return ctx.ui.notify("In non-interactive mode, pass both --project|--global and --auto|--manual to /memory-learn.", "warning");
        let expectedHead: string | undefined;
        if (await history.enabled()) {
          await history.recoverAllPendingSkillBatches();
          expectedHead = await history.cleanHead();
        }
        const [projectSkills, globalSkills, targetExisting] = await Promise.all([
          project?.store.list() ?? [], globalStore.list(), findExisting(args.hint, targets),
        ]);
        if (!idle() || activeRun) return ctx.ui.notify("Session state changed during /memory-learn preflight. Try again when idle.", "warning");
        const pluginNames = new Set([...projectSkills, ...globalSkills].map((s) => s.name));
        const external = new Set(pi.getCommands().filter((c) => c.source === "skill")
          .map((c) => c.name.replace(/^skill:/, "")).filter((name) => name && !pluginNames.has(name)));
        const run: LearnRun = {
          sessionId: ctx.sessionManager.getSessionId(), targets, trigger: args.trigger, expectedHead, external,
          privacyContext: project ? { cwd: ctx.cwd, project: project.id, repoRoot: repositoryRoot(ctx.cwd) } : undefined,
          inFlight: false, privacyRetried: false,
        };
        const prompt = buildSkillLearnPrompt({
          hint: args.hint, forcedScope: args.scope, forcedTrigger: args.trigger, hasProject: Boolean(project),
          projectSkills, globalSkills, externalSkillNames: [...external].sort(), targetExisting,
        });
        activeRun = run;
        let saved: LearnRun["outcome"];
        try {
          const tools = pi.getActiveTools();
          if (!tools.includes(SKILL_SAVE)) pi.setActiveTools([...tools, SKILL_SAVE]);
          pi.sendMessage({ customType: "pi-claude-memory-skill-learn", content: prompt, display: true }, { triggerTurn: true });
          await ctx.waitForIdle();
          if (activeRun === run) saved = run.outcome;
        } finally { if (activeRun === run) clearRun(); }
        if (saved && saved !== "cancelled" && saved.result.status !== "unchanged") {
          const { scope, result } = saved;
          const verb = result.status === "created" ? "Learned" : "Updated";
          const note = result.commitSha ? `commit ${result.commitSha.slice(0, 7)}; undo with /memory-undo` : "enable /memory-history init to record undo history";
          await reloadAndNotify(ctx, `${verb} ${scope} skill "${result.name}" (/skill:${result.name}; ${note})`);
        }
      } catch (err) { ctx.ui.notify(errorText(err), "error"); }
    },
  });
}
