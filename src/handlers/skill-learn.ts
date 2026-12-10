import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { repositoryRoot } from "../project.js";
import { buildSkillLearnPrompt } from "../prompts/skill-learn-guide.js";
import { checkGlobalSkillPrivacyGate, type GlobalPrivacyContext } from "../store/global-privacy-gate.js";
import type { MemoryHistory } from "../store/memory-history.js";
import {
  normalizeSkillName,
  SKILL_MAX_DESCRIPTION_LENGTH,
  SKILL_MAX_NAME_LENGTH,
  type PlannedSkillWrite,
  type SkillSaveResult,
  type SkillStore,
} from "../store/skill-store.js";

const LEARN_MESSAGE_TYPE = "pi-claude-memory-skill-learn";
const SKILL_SAVE_TOOL = "skill_save";
const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls", "memory_read", "memory_search", "session_search", SKILL_SAVE_TOOL]);

export type SkillScope = "project" | "global";
export type SkillTriggerMode = "progressive" | "manual";

export interface SkillLearnDeps {
  globalStore: SkillStore;
  projectFor: (cwd: string) => { id: string; store: SkillStore } | undefined;
  history: MemoryHistory;
}

interface ActiveLearnRun {
  sessionId: string;
  cwd: string;
  project?: { id: string; store: SkillStore };
  expectedHead?: string;
  forcedScope?: SkillScope;
  forcedTrigger?: SkillTriggerMode;
  privacyContext?: GlobalPrivacyContext;
  externalSkillNames: Set<string>;
  inFlight: boolean;
  settled: boolean;
  cancelled: boolean;
  privacyRetries: number;
  saved?: { scope: SkillScope; result: SkillSaveResult };
}

interface ParsedLearnArgs {
  action: "learn" | "list" | "delete";
  scope?: SkillScope;
  trigger?: SkillTriggerMode;
  confirm?: boolean;
  targetName?: string;
  hint?: string;
}

export function parseLearnArgs(raw: string): ParsedLearnArgs | { error: string } {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  let action: ParsedLearnArgs["action"] = "learn";
  let scope: SkillScope | undefined;
  let trigger: SkillTriggerMode | undefined;
  let confirm = false;
  const positional: string[] = [];

  for (const token of tokens) {
    if (token === "--list") {
      if (action !== "learn") return { error: "Cannot combine --list with --delete." };
      action = "list";
    } else if (token === "--delete") {
      if (action !== "learn") return { error: "Cannot combine --delete with --list." };
      action = "delete";
    } else if (token === "--project") {
      if (scope && scope !== "project") return { error: "Cannot specify both --project and --global." };
      scope = "project";
    } else if (token === "--global") {
      if (scope && scope !== "global") return { error: "Cannot specify both --project and --global." };
      scope = "global";
    } else if (token === "--manual") {
      if (trigger && trigger !== "manual") return { error: "Cannot specify both --manual and --auto." };
      trigger = "manual";
    } else if (token === "--auto" || token === "--progressive") {
      if (trigger && trigger !== "progressive") return { error: "Cannot specify both --manual and --auto." };
      trigger = "progressive";
    } else if (token === "--confirm") {
      confirm = true;
    } else if (token.startsWith("--")) {
      return { error: `Unknown option "${token}". Usage: /memory-learn [--project|--global] [--auto|--manual] [hint] | --list | --delete <name> [--project|--global]` };
    } else {
      positional.push(token);
    }
  }

  if (action === "list") {
    if (trigger || confirm || positional.length) {
      return { error: "Usage: /memory-learn --list [--project|--global]" };
    }
    return { action, scope };
  }
  if (action === "delete") {
    if (trigger || positional.length !== 1) {
      return { error: "Usage: /memory-learn --delete <name> [--project|--global] [--confirm]" };
    }
    return { action, scope, confirm, targetName: positional[0] };
  }
  if (confirm) {
    return { error: "--confirm is only valid with --delete." };
  }
  return { action, scope, trigger, hint: positional.length ? positional.join(" ") : undefined };
}

function summarizePlanFiles(plan: PlannedSkillWrite): string {
  const parts = ["SKILL.md"];
  for (const f of plan.addedFiles) parts.push(`+${f}`);
  for (const f of plan.updatedFiles) parts.push(`~${f}`);
  for (const f of plan.removedFiles) parts.push(`-${f}`);
  return parts.join(", ");
}

function collectExternalSkillNames(pi: Pick<ExtensionAPI, "getCommands">, pluginNames: Set<string>): Set<string> {
  const external = new Set<string>();
  for (const cmd of pi.getCommands()) {
    if (cmd.source !== "skill") continue;
    const raw = cmd.name.startsWith("skill:") ? cmd.name.slice("skill:".length) : cmd.name;
    if (raw && !pluginNames.has(raw)) external.add(raw);
  }
  return external;
}

function stripSkillSaveTool(pi: Pick<ExtensionAPI, "getActiveTools" | "setActiveTools">): void {
  const active = pi.getActiveTools();
  if (active.includes(SKILL_SAVE_TOOL)) {
    pi.setActiveTools(active.filter((name) => name !== SKILL_SAVE_TOOL));
  }
}

function buildChoiceLabel(scope: SkillScope, trigger: SkillTriggerMode, skillName: string, recommended: boolean, mode?: "create" | "update"): string {
  const scopeText = scope === "project" ? "Project" : "Global";
  const triggerText = trigger === "progressive" ? "progressive disclosure" : `manual-only (/skill:${skillName})`;
  const modeText = mode ? ` [${mode}]` : "";
  return `${scopeText} · ${triggerText}${modeText}${recommended ? " (Recommended)" : ""}`;
}

export function registerSkillLearn(pi: ExtensionAPI, deps: SkillLearnDeps): void {
  let activeRun: ActiveLearnRun | undefined;

  const isRunSession = (ctx: ExtensionContext) => Boolean(activeRun && activeRun.sessionId === ctx.sessionManager.getSessionId());

  const clearRun = (run: ActiveLearnRun) => {
    if (activeRun === run) activeRun = undefined;
    stripSkillSaveTool(pi);
  };

  pi.on("session_start", () => {
    activeRun = undefined;
    stripSkillSaveTool(pi);
  });

  pi.on("input", (ev, ctx) => {
    if (activeRun && isRunSession(ctx) && ev.source !== "extension" && ctx.isIdle()) {
      clearRun(activeRun);
    }
  });

  pi.on("before_agent_start", (_ev, ctx) => {
    if (!activeRun || !isRunSession(ctx)) {
      stripSkillSaveTool(pi);
    }
  });

  pi.on("tool_call", (ev, ctx) => {
    if (!activeRun || !isRunSession(ctx)) {
      if (ev.toolName === SKILL_SAVE_TOOL) {
        return { block: true, reason: "skill_save is only available during an active /memory-learn turn." };
      }
      return;
    }
    if (READ_ONLY_TOOLS.has(ev.toolName)) return;
    return {
      block: true,
      reason: "During /memory-learn, use skill_save to persist the skill. Direct file writes and shell execution are disabled.",
    };
  });

  pi.registerTool({
    name: SKILL_SAVE_TOOL,
    label: "Save skill",
    description: "Validate and persist a reusable Pi Agent Skill during /memory-learn.",
    defaultActive: false,
    executionMode: "sequential",
    parameters: Type.Object({
      name: Type.String({ description: `ASCII kebab-case skill name (1-${SKILL_MAX_NAME_LENGTH} chars).`, maxLength: SKILL_MAX_NAME_LENGTH }),
      description: Type.String({ description: `Third-person routing description (what it does + when to use it, up to ${SKILL_MAX_DESCRIPTION_LENGTH} chars).`, maxLength: SKILL_MAX_DESCRIPTION_LENGTH }),
      instructions: Type.String({ description: "Markdown body for SKILL.md (without YAML frontmatter; target <=200 lines, max 500 lines)." }),
      files: Type.Optional(Type.Array(Type.Object({
        path: Type.String({ description: "Relative forward-slash path under scripts/, references/, or assets/." }),
        content: Type.String({ description: "UTF-8 text content of the bundled file." }),
      }))),
      remove_files: Type.Optional(Type.Array(Type.String({ description: "Existing attachment relative paths to remove on update." }))),
      recommended_scope: Type.Union([Type.Literal("project"), Type.Literal("global")]),
      scope_reason: Type.String({ description: "One-line reason for the recommended scope." }),
      recommended_trigger: Type.Union([Type.Literal("progressive"), Type.Literal("manual")]),
      trigger_reason: Type.String({ description: "One-line reason for progressive disclosure vs manual-only trigger." }),
    }),
    execute: async (_id, args, signal, _onUpdate, ctx) => {
      const run = activeRun;
      if (!run || run.sessionId !== ctx.sessionManager.getSessionId()) {
        throw new Error("skill_save is only available during an active /memory-learn turn.");
      }
      if (run.settled) {
        return {
          content: [{ type: "text", text: run.cancelled ? "Skill save was already cancelled in this /memory-learn turn." : "A skill was already saved in this /memory-learn turn." }],
          details: { skipped: true },
        };
      }
      if (run.inFlight) {
        throw new Error("Only one skill_save call is allowed at a time during /memory-learn.");
      }
      run.inFlight = true;
      let allowRetry = false;
      try {
        const name = normalizeSkillName(args.name);
        if (run.externalSkillNames.has(name)) {
          allowRetry = true;
          throw new Error(`Skill name "${name}" collides with an externally installed Pi skill. Choose a different name and call skill_save again.`);
        }

        const baseInput = {
          name,
          description: args.description,
          instructions: args.instructions,
          files: args.files,
          removeFiles: args.remove_files,
        };

        const projectStore = run.project?.store;
        const canOfferProject = Boolean(projectStore) && run.forcedScope !== "global";
        const canOfferGlobal = run.forcedScope !== "project";

        let projectPlan: PlannedSkillWrite | undefined;
        let projectError: string | undefined;
        if (canOfferProject && projectStore) {
          try { projectPlan = await projectStore.planSave(baseInput); }
          catch (err) { projectError = err instanceof Error ? err.message : String(err); }
        }

        let globalPlan: PlannedSkillWrite | undefined;
        let globalBlockedReason: string | undefined;
        if (canOfferGlobal) {
          try {
            const candidate = await deps.globalStore.planSave(baseInput);
            const gate = checkGlobalSkillPrivacyGate({
              name: candidate.name,
              description: candidate.description,
              instructions: candidate.instructions,
              files: candidate.finalAttachments,
            }, run.privacyContext);
            if (gate.allowed) globalPlan = candidate;
            else globalBlockedReason = gate.reason;
          } catch (err) {
            globalBlockedReason = err instanceof Error ? err.message : String(err);
          }
        }

        if (!projectPlan && !globalPlan) {
          if (globalBlockedReason && canOfferGlobal && run.privacyRetries < 1) {
            run.privacyRetries += 1;
            allowRetry = true;
            throw new Error(`Global skill privacy gate blocked "${name}": ${globalBlockedReason} Sanitize repository-specific paths/identifiers and call skill_save again.`);
          }
          allowRetry = true;
          throw new Error(projectError ?? globalBlockedReason ?? "Skill validation failed.");
        }

        const candidateScopes: SkillScope[] = [
          ...(projectPlan ? (["project"] as const) : []),
          ...(globalPlan ? (["global"] as const) : []),
        ];
        const candidateTriggers: SkillTriggerMode[] = run.forcedTrigger
          ? [run.forcedTrigger]
          : ["progressive", "manual"];

        const defaultScope: SkillScope = run.forcedScope
          ?? (candidateScopes.includes(args.recommended_scope) ? args.recommended_scope : candidateScopes[0]!);
        const defaultTrigger: SkillTriggerMode = run.forcedTrigger ?? args.recommended_trigger;

        let chosenScope = defaultScope;
        let chosenTrigger = defaultTrigger;

        if (ctx.hasUI) {
          const allPairs: Array<{ scope: SkillScope; trigger: SkillTriggerMode }> = [];
          for (const sc of candidateScopes) {
            for (const tr of candidateTriggers) allPairs.push({ scope: sc, trigger: tr });
          }
          allPairs.sort((a, b) => {
            const aRec = a.scope === defaultScope && a.trigger === defaultTrigger ? 0 : 1;
            const bRec = b.scope === defaultScope && b.trigger === defaultTrigger ? 0 : 1;
            return aRec - bRec;
          });

          const previewPlan = defaultScope === "project" ? (projectPlan ?? globalPlan!) : (globalPlan ?? projectPlan!);
          const modesDiffer = Boolean(projectPlan && globalPlan && projectPlan.mode !== globalPlan.mode);
          const optionMap = new Map<string, { scope: SkillScope; trigger: SkillTriggerMode }>();
          const labels: string[] = [];
          for (const pair of allPairs) {
            const isRec = pair.scope === defaultScope && pair.trigger === defaultTrigger;
            const scopeMode = modesDiffer ? (pair.scope === "project" ? projectPlan!.mode : globalPlan!.mode) : undefined;
            const label = buildChoiceLabel(pair.scope, pair.trigger, name, isRec, scopeMode);
            optionMap.set(label, pair);
            labels.push(label);
          }
          const cancelLabel = "Cancel (do not save)";
          labels.push(cancelLabel);

          const reasonSummary = [args.scope_reason.trim(), args.trigger_reason.trim()].filter(Boolean).join("; ");
          const globalNote = !globalPlan && canOfferGlobal && globalBlockedReason ? ` | Global unavailable: ${globalBlockedReason}` : "";
          const title = `${previewPlan.mode === "create" ? "Create" : "Update"} skill "${name}" [${summarizePlanFiles(previewPlan)}]? Suggestion: ${defaultScope} · ${defaultTrigger}${reasonSummary ? ` (${reasonSummary})` : ""}${globalNote}`;

          const picked = await ctx.ui.select(title, labels, { signal });
          if (!picked || picked === cancelLabel || !optionMap.has(picked)) {
            run.settled = true;
            run.cancelled = true;
            return {
              content: [{ type: "text", text: "Skill save cancelled by user. Nothing was written." }],
              details: { cancelled: true, name },
            };
          }
          const resolved = optionMap.get(picked)!;
          chosenScope = resolved.scope;
          chosenTrigger = resolved.trigger;
        }

        if (signal?.aborted) {
          run.settled = true;
          run.cancelled = true;
          return {
            content: [{ type: "text", text: "Skill save aborted before writing. Nothing was written." }],
            details: { cancelled: true, aborted: true, name },
          };
        }

        const targetStore = chosenScope === "project" ? projectStore! : deps.globalStore;
        let saved: SkillSaveResult;
        try {
          saved = await targetStore.save(
            { ...baseInput, disableModelInvocation: chosenTrigger === "manual" },
            {
              expectedHead: run.expectedHead,
              isGlobal: chosenScope === "global",
              privacyContext: run.privacyContext,
              signal,
            },
          );
        } catch (err) {
          if (err instanceof Error && err.name === "AbortError") {
            run.settled = true;
            run.cancelled = true;
            return {
              content: [{ type: "text", text: "Skill save aborted before writing. Nothing was written." }],
              details: { cancelled: true, aborted: true, name },
            };
          }
          throw err;
        }
        run.saved = { scope: chosenScope, result: saved };
        run.settled = true;

        const triggerDesc = saved.disableModelInvocation ? `manual-only (/skill:${saved.name})` : `progressive disclosure (/skill:${saved.name})`;
        const shaNote = saved.commitSha ? ` [commit ${saved.commitSha.slice(0, 7)}]` : "";
        const fileList = ["SKILL.md", ...saved.attachments].join(", ");
        const text = saved.status === "unchanged"
          ? `Skill ${chosenScope}/${saved.name} is already up to date; no files changed.`
          : `${saved.status === "created" ? "Created" : "Updated"} ${chosenScope} skill "${saved.name}" (${triggerDesc})${shaNote}. Files: ${fileList}. Path: ${saved.filePath}`;
        return {
          content: [{ type: "text", text }],
          details: { scope: chosenScope, ...saved },
        };
      } finally {
        run.inFlight = false;
        if (!allowRetry && !run.settled && signal?.aborted) {
          run.settled = true;
          run.cancelled = true;
        }
      }
    },
  });

  pi.registerCommand("memory-learn", {
    description: "Distill a verified workflow from this session into a Pi skill ([--project|--global] [--auto|--manual] [hint] | --list | --delete <name>)",
    handler: async (rawArgs, ctx: ExtensionCommandContext) => {
      const parsed = parseLearnArgs(rawArgs);
      if ("error" in parsed) {
        ctx.ui.notify(parsed.error, "warning");
        return;
      }

      const project = deps.projectFor(ctx.cwd);

      if (parsed.action === "list") {
        const lines: string[] = [];
        if (parsed.scope !== "global") {
          if (project) {
            const list = await project.store.list();
            lines.push(`Project skills (${project.id}, ${list.length}):`);
            lines.push(...(list.length ? list.map((s) => `  - ${s.name} (${s.disableModelInvocation ? "manual" : "progressive"}): ${s.description}`) : ["  (none)"]));
          } else if (parsed.scope === "project") {
            ctx.ui.notify("There is no project here. Omit --project or use --global.", "warning");
            return;
          }
        }
        if (parsed.scope !== "project") {
          const list = await deps.globalStore.list();
          lines.push(`Global skills (${list.length}):`);
          lines.push(...(list.length ? list.map((s) => `  - ${s.name} (${s.disableModelInvocation ? "manual" : "progressive"}): ${s.description}`) : ["  (none)"]));
        }
        ctx.ui.notify(lines.join("\n"), "info");
        return;
      }

      if (parsed.action === "delete") {
        let name: string;
        try { name = normalizeSkillName(parsed.targetName!); }
        catch (err) { ctx.ui.notify(err instanceof Error ? err.message : String(err), "warning"); return; }

        try {
          if (await deps.history.enabled()) await deps.history.recoverAllPendingSkillBatches();
        } catch (err) {
          ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
          return;
        }

        let targetScope: SkillScope | undefined = parsed.scope;
        if (targetScope === "project" && !project) {
          ctx.ui.notify("There is no project here. Use --global to delete a global skill.", "warning");
          return;
        }
        if (!targetScope) {
          const inProject = project ? Boolean(await project.store.read(name)) : false;
          const inGlobal = Boolean(await deps.globalStore.read(name));
          if (inProject && inGlobal) {
            ctx.ui.notify(`Skill "${name}" exists in both project and global scopes. Pass --project or --global to specify which one to delete.`, "warning");
            return;
          }
          if (inProject) targetScope = "project";
          else if (inGlobal) targetScope = "global";
          else {
            ctx.ui.notify(`Skill "${name}" was not found.`, "warning");
            return;
          }
        }

        const store = targetScope === "project" ? project!.store : deps.globalStore;
        const existing = await store.read(name);
        if (!existing) {
          ctx.ui.notify(`Skill "${name}" was not found in ${targetScope} scope.`, "warning");
          return;
        }
        if (!parsed.confirm) {
          if (!ctx.hasUI) {
            ctx.ui.notify(`Use /memory-learn --delete ${name} --${targetScope} --confirm in non-interactive mode.`, "warning");
            return;
          }
          const ok = await ctx.ui.confirm(`Delete ${targetScope} skill "${name}"?`, `This removes SKILL.md${existing.attachments.length ? ` and ${existing.attachments.length} bundled file(s)` : ""}.`);
          if (!ok) return;
        }

        try {
          const deleted = await store.delete(name);
          const shaNote = deleted.commitSha ? ` (commit ${deleted.commitSha.slice(0, 7)})` : "";
          try {
            await ctx.reload();
            ctx.ui.notify(`Deleted ${targetScope} skill "${name}"${shaNote} and reloaded skills.`, "info");
          } catch (reloadErr) {
            ctx.ui.notify(`Deleted ${targetScope} skill "${name}"${shaNote}, but reload failed (${String(reloadErr)}). Run /reload to refresh skills.`, "warning");
          }
        } catch (err) {
          ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
        }
        return;
      }

      // action === "learn"
      if (activeRun) {
        ctx.ui.notify("Another /memory-learn run is already in progress.", "warning");
        return;
      }
      if (!ctx.isIdle() || ctx.hasPendingMessages()) {
        ctx.ui.notify("Wait for the current response and queued messages to finish before running /memory-learn.", "warning");
        return;
      }
      if (parsed.scope === "project" && !project) {
        ctx.ui.notify("There is no project here. Use --global or start Pi from the target repository.", "warning");
        return;
      }
      if (!ctx.hasUI && !(parsed.scope && parsed.trigger)) {
        ctx.ui.notify("In non-interactive mode, pass both --project|--global and --auto|--manual to /memory-learn.", "warning");
        return;
      }

      let expectedHead: string | undefined;
      try {
        if (await deps.history.enabled()) {
          await deps.history.recoverAllPendingSkillBatches();
          expectedHead = await deps.history.cleanHead();
        }
      } catch (err) {
        ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
        return;
      }

      const [projectSkills, globalSkills] = await Promise.all([
        project ? project.store.list() : Promise.resolve([]),
        deps.globalStore.list(),
      ]);

      let targetExisting: { scope: SkillScope; skill: Awaited<ReturnType<SkillStore["read"]>> & object } | undefined;
      const firstWord = parsed.hint?.trim().split(/\s+/)[0];
      if (firstWord) {
        try {
          const maybeName = normalizeSkillName(firstWord);
          if (parsed.scope !== "global" && project) {
            const found = await project.store.read(maybeName);
            if (found) targetExisting = { scope: "project", skill: found };
          }
          if (!targetExisting && parsed.scope !== "project") {
            const found = await deps.globalStore.read(maybeName);
            if (found) targetExisting = { scope: "global", skill: found };
          }
        } catch { /* hint is free text, not a skill name */ }
      }

      const sessionId = ctx.sessionManager.getSessionId();
      if (!ctx.isIdle() || ctx.hasPendingMessages() || activeRun) {
        ctx.ui.notify("Session state changed during /memory-learn preflight. Try again when idle.", "warning");
        return;
      }

      const pluginNames = new Set([...projectSkills.map((s) => s.name), ...globalSkills.map((s) => s.name)]);
      const externalSkillNames = collectExternalSkillNames(pi, pluginNames);
      const repoRoot = project ? repositoryRoot(ctx.cwd) : undefined;
      const privacyContext: GlobalPrivacyContext | undefined = project
        ? { cwd: ctx.cwd, project: project.id, repoRoot }
        : undefined;

      const run: ActiveLearnRun = {
        sessionId,
        cwd: ctx.cwd,
        project,
        expectedHead,
        forcedScope: parsed.scope,
        forcedTrigger: parsed.trigger,
        privacyContext,
        externalSkillNames,
        inFlight: false,
        settled: false,
        cancelled: false,
        privacyRetries: 0,
      };

      activeRun = run;
      const currentActive = pi.getActiveTools();
      if (!currentActive.includes(SKILL_SAVE_TOOL)) {
        pi.setActiveTools([...currentActive, SKILL_SAVE_TOOL]);
      }

      const prompt = buildSkillLearnPrompt({
        hint: parsed.hint,
        forcedScope: parsed.scope,
        forcedTrigger: parsed.trigger,
        hasProject: Boolean(project),
        projectSkills,
        globalSkills,
        externalSkillNames: [...externalSkillNames].sort(),
        targetExisting,
      });

      let savedOutcome: ActiveLearnRun["saved"];
      try {
        pi.sendMessage({ customType: LEARN_MESSAGE_TYPE, content: prompt, display: true }, { triggerTurn: true });
        await ctx.waitForIdle();
        savedOutcome = run.saved;
      } finally {
        clearRun(run);
      }

      if (savedOutcome && savedOutcome.result.status !== "unchanged") {
        const { scope, result } = savedOutcome;
        const shaNote = result.commitSha
          ? ` (commit ${result.commitSha.slice(0, 7)}; undo with /memory-undo)`
          : " (enable /memory-history init to record undo history)";
        const actionVerb = result.status === "created" ? "Learned" : "Updated";
        try {
          await ctx.reload();
          ctx.ui.notify(`${actionVerb} ${scope} skill "${result.name}" and reloaded Pi (/skill:${result.name})${shaNote}.`, "info");
        } catch (reloadErr) {
          ctx.ui.notify(`${actionVerb} ${scope} skill "${result.name}"${shaNote}, but reload failed (${String(reloadErr)}). Run /reload to activate it.`, "warning");
        }
      }
    },
  });
}
