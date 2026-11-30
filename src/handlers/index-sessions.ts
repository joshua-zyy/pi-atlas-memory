import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { DatabaseManager } from "../store/db.js";
import { indexAllSessions } from "../store/session-indexer.js";

export function registerIndexSessionsCommand(pi: ExtensionAPI, db: DatabaseManager, sessionsDir: string): void {
  pi.registerCommand("memory-index-sessions", {
    description: "Import Pi sessions into the local search index",
    handler: async (_args, ctx) => {
      const result = indexAllSessions(db, sessionsDir);
      ctx.ui.notify(
        `Indexed ${result.messagesIndexed} messages across ${result.sessionsIndexed} sessions. ${result.errors.join("; ")}`.trim(),
        result.errors.length ? "warning" : "info",
      );
    },
  });
}
