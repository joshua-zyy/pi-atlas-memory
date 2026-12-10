import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { MemoryHistory } from "../store/memory-history.js";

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
        const undone = await history.undoWithDetails(input);
        if (undone.touchedSkills) {
          try {
            await ctx.reload();
            ctx.ui.notify(`Undid memory commit ${undone.target} and reloaded skills. Dream cursors were not changed.`, "info");
          } catch (reloadErr) {
            ctx.ui.notify(`Undid memory commit ${undone.target}, but reload failed (${String(reloadErr)}). Run /reload to refresh skills.`, "warning");
          }
          return;
        }
        ctx.ui.notify(`Undid memory commit ${undone.target}. Dream cursors were not changed.`, "info");
      } catch (err) { ctx.ui.notify(String(err), "error"); }
    },
  });
}
