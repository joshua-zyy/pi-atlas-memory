import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DATA_ROOT, SESSIONS_DIR } from "./paths.js";
import { projectId } from "./project.js";
import { TopicStore } from "./store/topic-store.js";
import { StandingInstructions } from "./store/standing-instructions.js";
import { registerStandingPinCommand } from "./handlers/standing-pin.js";
import { registerDreamCommand } from "./handlers/dream-command.js";
import { registerAutoDream } from "./handlers/auto-dream.js";
import { registerMemoryHistoryCommands } from "./handlers/memory-history.js";
import { registerMemoryCheckCommand } from "./handlers/memory-check.js";
import { MemoryHistory } from "./store/memory-history.js";
import { registerMemoryTools } from "./tools/topic-tools.js";
import { loadMemoryConfig, captureMemoryPrompt } from "./prompt-context.js";
import { DatabaseManager, DATABASE_CLOSED_MESSAGE } from "./store/db.js";
import { indexLiveSession } from "./store/session-indexer.js";
import { joinSessionBackfill, scheduleSessionBackfill, type SessionBackfillState } from "./handlers/session-backfill.js";
import { closeLiveSessionIndex, reportLiveSessionIndexError, scheduleLiveSessionIndex, waitForLiveSessionIndex, type SessionLiveIndexState } from "./handlers/session-live-index.js";
import { registerSessionSearchTool } from "./tools/session-search-tool.js";
import { registerIndexSessionsCommand } from "./handlers/index-sessions.js";

export default function memory(pi: ExtensionAPI): void {
  const { sessionSearch: config, autoDream } = loadMemoryConfig(DATA_ROOT);
  const history = new MemoryHistory(DATA_ROOT);
  const global = new TopicStore(path.join(DATA_ROOT, "global"), history);
  const pins = (store: TopicStore) => new StandingInstructions(store.standingFile, undefined, undefined, undefined, history);
  const standing = pins(global);
  const projectFor = (cwd: string) => {
    const id = projectId(cwd);
    return id ? { id, store: new TopicStore(path.join(DATA_ROOT, "projects", id), history) } : undefined;
  };
  const db = new DatabaseManager(DATA_ROOT);
  const backfill: SessionBackfillState = { inProgress: false, promise: null };
  const live: SessionLiveIndexState = { inProgress: false, promise: null };
  let closed = false;
  let snapshot: Record<string, string> = {};
  db.setOpenGuard(() => { if (closed) throw new Error(DATABASE_CLOSED_MESSAGE); });

  registerMemoryTools(pi, global, projectFor);
  registerMemoryHistoryCommands(pi, history);
  registerMemoryCheckCommand(pi, projectFor);
  registerDreamCommand(pi, DATA_ROOT, SESSIONS_DIR, history);
  registerAutoDream(pi, DATA_ROOT, SESSIONS_DIR, history, autoDream);
  registerStandingPinCommand(pi, standing, cwd => {
    const project = projectFor(cwd)?.store;
    return project && pins(project);
  });
  registerSessionSearchTool(pi, db, config, { sessionsDir: SESSIONS_DIR, beforeSearch: () => joinSessionBackfill(backfill) });
  if (config.variant === "legacy") registerIndexSessionsCommand(pi, db, SESSIONS_DIR);

  pi.on("session_start", async (_event, ctx) => {
    const project = projectFor(ctx.cwd)?.store;
    snapshot = await captureMemoryPrompt(global, standing, project);
    if (config.variant === "legacy") {
      scheduleSessionBackfill(db, SESSIONS_DIR, {
        state: backfill,
        notify: (message, level) => { if (level !== "info") ctx.ui.notify(message, level); },
      });
    }
  });

  pi.on("before_agent_start", (event) => {
    Object.assign(event.systemPromptOptions.sections, snapshot);
  });

  if (config.variant === "legacy") {
    const warn = (error: unknown) => reportLiveSessionIndexError(error, console.warn);
    pi.on("message_end", (_event, ctx) => {
      scheduleLiveSessionIndex(db, ctx.sessionManager, { state: live, onError: warn });
    });
    pi.on("session_shutdown", async (_event, ctx) => {
      closeLiveSessionIndex(live);
      try {
        await Promise.all([joinSessionBackfill(backfill), waitForLiveSessionIndex(undefined, live)]);
        indexLiveSession(db, ctx.sessionManager);
      } finally {
        closed = true;
        db.close();
      }
    });
  }
}
