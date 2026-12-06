/**
 * /memory-pin — the only writer of STANDING.md besides the user's own editor.
 *
 * Deliberately not a tool: background review, consolidation and the correction
 * detector must have no path into the always-injected block (#121). Keeping it
 * a slash command makes model-authored standing instructions structurally
 * impossible rather than merely forbidden by prompt.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { STANDING_MAX_CHARS, STANDING_MAX_ENTRIES } from "../constants.js";
import type { StandingInstructions } from "../store/standing-instructions.js";

const SUBCOMMANDS = ["list", "remove", "clear"] as const;
const PROJECT_PREFIX = /^--project(?:\s+|$)/;

function formatList(store: StandingInstructions, project: boolean): string[] {
  const command = project ? "/memory-pin --project" : "/memory-pin";
  const instructions = store.list();
  const lines: string[] = [];
  lines.push("");
  lines.push("  ╔══════════════════════════════════════════════╗");
  lines.push("  ║          📌 Standing Instructions            ║");
  lines.push("  ╚══════════════════════════════════════════════╝");
  lines.push("");

  if (instructions.length === 0) {
    lines.push("  (none pinned)");
    lines.push("");
    lines.push(project ? "  Pin a rule for this project:" : "  Pin a rule for all projects:");
    lines.push(`    ${command} Ask before pushing`);
    lines.push("");
    return lines;
  }

  const { injectedCount, omittedCount } = store.render();
  const used = instructions.join("\n").length;
  for (const [index, instruction] of instructions.entries()) {
    lines.push(`  ${index + 1}. ${instruction}`);
  }
  lines.push("");
  lines.push(`  ${instructions.length}/${STANDING_MAX_ENTRIES} entries · ${used}/${STANDING_MAX_CHARS} chars`);
  lines.push(`  Injected into every ${project ? "project " : ""}session: ${injectedCount}`);
  if (omittedCount > 0) {
    lines.push(`  ⚠️ ${omittedCount} over budget and NOT injected — remove or shorten entries.`);
  }
  lines.push(`  File: ${store.getFilePath()}`);
  lines.push("");
  lines.push(`  ${command} remove <n> · ${command} clear`);
  lines.push("");
  return lines;
}

export function registerStandingPinCommand(
  pi: Pick<ExtensionAPI, "registerCommand">,
  global: StandingInstructions,
  projectFor: (cwd: string) => StandingInstructions | undefined,
): void {
  pi.registerCommand("memory-pin", {
    description: "Pin a standing instruction for every session or for this project with --project",
    getArgumentCompletions: (prefix) => {
      const trimmed = prefix.trimStart();
      const project = PROJECT_PREFIX.test(trimmed);
      const input = trimmed.replace(PROJECT_PREFIX, "");
      if (/\s/.test(input)) return null;
      const options = project ? SUBCOMMANDS : [...SUBCOMMANDS, "--project"];
      return options.filter(name => name.startsWith(input))
        .map(name => ({ value: project ? "--project " + name : name, label: name }));
    },
    handler: async (args, ctx) => {
      const raw = args.trim();
      const project = PROJECT_PREFIX.test(raw);
      const store = project ? projectFor(ctx.cwd) : global;
      if (!store) {
        ctx.ui.notify("There is no project here; omit --project to manage global rules.", "warning");
        return;
      }
      const input = raw.replace(PROJECT_PREFIX, "");
      const [head, ...rest] = input.split(/\s+/);
      const subcommand = head?.toLowerCase();

      if (input === "" || subcommand === "list") {
        await store.load();
        ctx.ui.notify(formatList(store, project).join("\n"), "info");
        return;
      }

      if (subcommand === "clear") {
        const result = await store.clear();
        ctx.ui.notify(result.success ? `📌 ${result.message}` : `❌ ${result.error}`, result.success ? "info" : "warning");
        return;
      }

      if (subcommand === "remove") {
        const position = Number(rest[0]);
        const result = await store.remove(position);
        if (!result.success) {
          ctx.ui.notify(`❌ ${result.error}`, "warning");
          return;
        }
        ctx.ui.notify([`📌 ${result.message}`, "", ...formatList(store, project)].join("\n"), "info");
        return;
      }

      const result = await store.add(input);
      if (!result.success) {
        ctx.ui.notify(`❌ ${result.error}`, "warning");
        return;
      }

      // Echo exactly what will be injected, so the user can see the stored text
      // rather than trusting that their phrasing survived normalization.
      ctx.ui.notify(
        [
          `📌 ${result.message}`,
          "",
          "  It takes effect in new sessions.",
          "",
        ].join("\n"),
        "info",
      );
    },
  });
}
