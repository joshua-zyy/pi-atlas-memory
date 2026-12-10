import type { SkillSummary, StoredSkill } from "../store/skill-store.js";

interface SkillLearnPromptContext {
  hint?: string;
  forcedScope?: "project" | "global";
  forcedTrigger?: "progressive" | "manual";
  hasProject: boolean;
  projectSkills: SkillSummary[];
  globalSkills: SkillSummary[];
  externalSkillNames: string[];
  targetExisting?: { scope: "project" | "global"; skill: StoredSkill };
}

function formatSkillList(skills: SkillSummary[]): string {
  if (!skills.length) return "(none)";
  return skills.map((s) => {
    const mode = s.disableModelInvocation ? "manual-only" : "progressive";
    const files = s.attachments.length ? ` [files: ${s.attachments.join(", ")}]` : "";
    return `- \`${s.name}\` (${mode}): ${s.description}${files}`;
  }).join("\n");
}

export function buildSkillLearnPrompt(ctx: SkillLearnPromptContext): string {
  const lines: string[] = [
    "Distill a reusable Pi Agent Skill from the verified workflow completed in this session, then call `skill_save` once.",
    "",
    "Rules:",
    "- Capture only procedures that were actually verified to work in this session. If there is not enough verified evidence, explain what is missing and do NOT call `skill_save`.",
    "- Never claim a newly drafted wrapper script was executed if it was not actually run in this session.",
    "- Write `description` in the third person, stating BOTH what the skill does and when to trigger it (up to 1024 chars).",
    "- Keep `SKILL.md` instructions direct, imperative, and concise (target <=200 lines, hard limit 500 lines). Include preconditions, concrete steps, verification criteria, and known pitfalls.",
    "- Decide whether a single `SKILL.md` is enough or whether bundled files under `scripts/`, `references/`, or `assets/` genuinely reduce error or bloat (at most 8 files and 64 KiB total, UTF-8 text only).",
    "- In global `SKILL.md`, use exact links like `[helper](scripts/check.sh)` or single backticks like `` `references/guide.md` ``. Reference only direct children of attachment folders, without fragments or aliases.",
    "- When updating an existing skill, keep existing useful steps and omit unchanged attachments from `files` (they are preserved automatically); list obsolete attachments explicitly in `remove_files`.",
    "- Provide `recommended_scope` (`project` or `global`), `scope_reason`, `recommended_trigger` (`progressive` or `manual`), and `trigger_reason`. Prefer `manual` for high-side-effect or narrow workflows.",
    "- Do NOT edit files or run shell commands during this turn. You may use read-only tools if you need to inspect an exact file before calling `skill_save`.",
  ];

  if (!ctx.hasProject) {
    lines.push("- Current working directory is not bound to a project; use `recommended_scope: \"global\"` and omit repository-specific paths, repo names, secrets, commit SHAs, and session anchors.");
  }
  if (ctx.forcedScope) {
    lines.push(`- User requested scope: \`${ctx.forcedScope}\`.${ctx.forcedScope === "global" ? " Ensure all text and attachments are repo-agnostic and pass the global privacy gate." : ""}`);
  }
  if (ctx.forcedTrigger) {
    lines.push(`- User requested trigger mode: \`${ctx.forcedTrigger}\`.`);
  }
  if (ctx.hint) {
    lines.push("", `User focus / instructions:\n${ctx.hint}`);
  }

  lines.push(
    "",
    "Existing project skills:",
    formatSkillList(ctx.projectSkills),
    "",
    "Existing global skills:",
    formatSkillList(ctx.globalSkills),
  );

  if (ctx.externalSkillNames.length) {
    lines.push(
      "",
      `External Pi skill names (avoid colliding with these): ${ctx.externalSkillNames.map((n) => `\`${n}\``).join(", ")}`,
    );
  }

  if (ctx.targetExisting) {
    const { scope, skill } = ctx.targetExisting;
    lines.push(
      "",
      `Existing skill to iterate on (${scope}/${skill.name}):`,
      `Mode: ${skill.disableModelInvocation ? "manual-only" : "progressive"}`,
      `Attachments: ${skill.attachments.length ? skill.attachments.join(", ") : "(none)"}`,
      "Current SKILL.md:",
      "```markdown",
      skill.rawSkillMd.trimEnd(),
      "```",
    );
  }

  return lines.join("\n");
}
