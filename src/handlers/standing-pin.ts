import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { STANDING_MAX_CHARS, STANDING_MAX_ENTRIES } from "../constants.js";
import type { StandingInstructions } from "../store/standing-instructions.js";

const SUBCOMMANDS = ["list", "remove", "clear"] as const;
const PROJECT_PREFIX = /^--project(?:\s+|$)/;

function formatList(store: StandingInstructions, project: boolean): string[] {
  const command = project ? "/memory-pin --project" : "/memory-pin";
  const instructions = store.list();
  const lines = ["", "  ╔══════════════════════════════════════════════╗", "  ║          📌 Standing Instructions            ║", "  ╚══════════════════════════════════════════════╝", ""];
  if (!instructions.length) {
    return [...lines, "  (none pinned)", "", project ? "  Pin a rule for this project:" : "  Pin a rule for all projects:", `    ${command} Ask before pushing`, ""];
  }
  const { injectedCount, omittedCount } = store.render();
  return [
    ...lines,
    ...instructions.map((item, i) => `  ${i + 1}. ${item}`),
    "",
    `  ${instructions.length}/${STANDING_MAX_ENTRIES} entries · ${instructions.join("\n").length}/${STANDING_MAX_CHARS} chars`,
    `  Injected into every ${project ? "project " : ""}session: ${injectedCount}`,
    ...(omittedCount > 0 ? [`  ⚠️ ${omittedCount} over budget and NOT injected — remove or shorten entries.`] : []),
    `  File: ${store.getFilePath()}`,
    "",
    `  ${command} remove <n> · ${command} clear`,
    "",
  ];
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
      return (project ? SUBCOMMANDS : [...SUBCOMMANDS, "--project"])
        .filter((name) => name.startsWith(input))
        .map((name) => ({ value: project ? `--project ${name}` : name, label: name }));
    },
    handler: async (args, ctx) => {
      const raw = args.trim(), project = PROJECT_PREFIX.test(raw);
      const store = project ? projectFor(ctx.cwd) : global;
      if (!store) { ctx.ui.notify("There is no project here; omit --project to manage global rules.", "warning"); return; }
      const input = raw.replace(PROJECT_PREFIX, "");
      const [head, ...rest] = input.split(/\s+/);
      const sub = head?.toLowerCase();

      if (!input || sub === "list") { await store.load(); ctx.ui.notify(formatList(store, project).join("\n"), "info"); return; }
      if (sub === "clear") {
        const res = await store.clear();
        ctx.ui.notify(res.success ? `📌 ${res.message}` : `❌ ${res.error}`, res.success ? "info" : "warning");
        return;
      }
      if (sub === "remove") {
        const res = await store.remove(Number(rest[0]));
        ctx.ui.notify(res.success ? [`📌 ${res.message}`, "", ...formatList(store, project)].join("\n") : `❌ ${res.error}`, res.success ? "info" : "warning");
        return;
      }
      const res = await store.add(input);
      ctx.ui.notify(res.success ? [`📌 ${res.message}`, "", "  It takes effect in new sessions.", ""].join("\n") : `❌ ${res.error}`, res.success ? "info" : "warning");
    },
  });
}
