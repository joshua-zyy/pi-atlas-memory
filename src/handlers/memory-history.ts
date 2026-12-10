import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { MemoryHistory } from "../store/memory-history.js";

export async function reloadAndNotify(ctx: ExtensionCommandContext, change: string, note = ""): Promise<void> {
  try { await ctx.reload(); }
  catch (err) {
    ctx.ui.notify(`${change}, but reload failed (${String(err)}). Run /reload to refresh skills.${note}`, "warning");
    return;
  }
  ctx.ui.notify(`${change} and reloaded skills.${note}`, "info");
}

export function registerMemoryHistoryCommands(pi: Pick<ExtensionAPI, "registerCommand">, history: MemoryHistory): void {
  pi.registerCommand("memory-history", {
    description: "Explicitly enable local Git history for your memory files (init)",
    handler: async (args, ctx) => {
      const input = args.trim();
      if (input !== "init" && input !== "init --confirm") { ctx.ui.notify("Usage: /memory-history init [--confirm]", "warning"); return; }
      try {
        if (input === "init") {
          await history.requireGit();
          if (!ctx.hasUI) { ctx.ui.notify("Use /memory-history init --confirm to include existing memory files in a local Git baseline.", "warning"); return; }
          if (!await ctx.ui.confirm("Enable local memory history?", "Existing global and project topics, pinned instructions, and Dream cursors will be saved in the first local Git commit. Deleted content remains in history. Nothing is sent anywhere.")) return;
        }
        await history.init();
        ctx.ui.notify("Local memory history enabled. The initial baseline is saved. Use /memory-undo --list to view history.", "info");
      } catch (err) { ctx.ui.notify(String(err), "error"); }
    },
  });
  pi.registerCommand("memory-undo", {
    description: "List local memory history (--list) or undo one commit by SHA",
    handler: async (args, ctx) => {
      try {
        const input = args.trim();
        if (input === "--list") {
          ctx.ui.notify(await history.list(), "info");
          return;
        }
        const { target, touchedSkills } = await history.undoWithDetails(input);
        const change = `Undid memory commit ${target}`;
        if (touchedSkills) await reloadAndNotify(ctx, change, " Dream cursors were not changed.");
        else ctx.ui.notify(`${change}. Dream cursors were not changed.`, "info");
      } catch (err) { ctx.ui.notify(String(err), "error"); }
    },
  });
}
