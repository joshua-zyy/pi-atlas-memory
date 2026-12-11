import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DATA_ROOT, SESSIONS_DIR } from "./paths.js";
import { projectId } from "./project.js";
import { TopicStore } from "./store/topic-store.js";
import { discoverScopedSkillPathsSync, SkillStore } from "./store/skill-store.js";
import { StandingInstructions } from "./store/standing-instructions.js";
import { registerStandingPinCommand } from "./handlers/standing-pin.js";
import { registerDreamCommand } from "./handlers/dream-command.js";
import { registerAutoDream } from "./handlers/auto-dream.js";
import { registerMemoryHistoryCommands } from "./handlers/memory-history.js";
import { registerMemoryCheckCommand } from "./handlers/memory-check.js";
import { registerMemoryStatusCommand } from "./handlers/memory-status.js";
import { registerSkillLearn } from "./handlers/skill-learn.js";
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
  let autoDream: ReturnType<typeof loadMemoryConfig>["autoDream"];
  let autoDreamConfigValid = true;
  try {
    autoDream = loadMemoryConfig(DATA_ROOT).autoDream;
  } catch (err) {
    autoDreamConfigValid = false;
    console.warn(`[pi-atlas-memory] Ignoring invalid config.json for Auto-Dream: ${err instanceof Error ? err.message : String(err)}`);
  }
  const history = new MemoryHistory(DATA_ROOT);
  const globalDir = path.join(DATA_ROOT, "global");
  const global = new TopicStore(globalDir, history);
  const globalSkills = new SkillStore(globalDir, history, "global");
  const pins = (store: TopicStore) => new StandingInstructions(store.standingFile, undefined, undefined, history);
  const standing = pins(global);
  const projectFor = (cwd: string) => {
    const id = projectId(cwd);
    if (!id) return undefined;
    const dir = path.join(DATA_ROOT, "projects", id);
    return { id, store: new TopicStore(dir, history), skills: new SkillStore(dir, history, `projects/${id}`) };
  };
  const db = new DatabaseManager(DATA_ROOT);
  const backfill: SessionBackfillState = { promise: null };
  const live: SessionLiveIndexState = { promise: null };
  let closed = false, snapshot: Record<string, string> = {};
  db.setOpenGuard(() => { if (closed) throw new Error(DATABASE_CLOSED_MESSAGE); });

  pi.on("resources_discover", (ev, ctx) => {
    const project = ctx.isProjectTrusted() ? projectId(ev.cwd) : undefined;
    const skillPaths = discoverScopedSkillPathsSync(DATA_ROOT, project);
    return skillPaths.length ? { skillPaths } : undefined;
  });

  registerMemoryTools(pi, global, projectFor);
  registerSkillLearn(pi, {
    globalStore: globalSkills,
    projectFor: (cwd) => { const p = projectFor(cwd); return p && { id: p.id, store: p.skills }; },
    history,
  });
  registerMemoryHistoryCommands(pi, history);
  registerMemoryCheckCommand(pi, projectFor, globalSkills);
  registerMemoryStatusCommand(pi, {
    dataRoot: DATA_ROOT,
    globalStore: global,
    globalStanding: standing,
    globalSkills,
    projectFor: (cwd) => { const p = projectFor(cwd); return p && { ...p, standing: pins(p.store) }; },
    history,
    db,
  });
  registerDreamCommand(pi, DATA_ROOT, SESSIONS_DIR, history);
  if (autoDreamConfigValid) registerAutoDream(pi, DATA_ROOT, SESSIONS_DIR, history, autoDream);
  registerStandingPinCommand(pi, standing, (cwd) => { const p = projectFor(cwd)?.store; return p && pins(p); });
  registerSessionSearchTool(pi, db, { beforeSearch: () => joinSessionBackfill(backfill) });
  registerIndexSessionsCommand(pi, db, SESSIONS_DIR);

  pi.on("session_start", async (_ev, ctx) => {
    snapshot = await captureMemoryPrompt(global, standing, projectFor(ctx.cwd)?.store);
    scheduleSessionBackfill(db, SESSIONS_DIR, { state: backfill, notify: (msg, level) => { if (level !== "info") ctx.ui.notify(msg, level); } });
  });
  pi.on("before_agent_start", (ev) => { Object.assign(ev.systemPromptOptions.sections, snapshot); });

  const warn = (err: unknown) => reportLiveSessionIndexError(err, console.warn);
  pi.on("message_end", (_ev, ctx) => { scheduleLiveSessionIndex(db, ctx.sessionManager, { state: live, onError: warn }); });
  pi.on("session_shutdown", async (_ev, ctx) => {
    closeLiveSessionIndex(live);
    try {
      await Promise.all([joinSessionBackfill(backfill), waitForLiveSessionIndex(live)]);
      indexLiveSession(db, ctx.sessionManager);
    } finally { closed = true; db.close(); }
  });
}
