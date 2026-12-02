import fs from "node:fs";
import path from "node:path";
import { StandingInstructions } from "./store/standing-instructions.js";
import type { TopicStore } from "./store/topic-store.js";
import type { SessionSearchConfig } from "./types.js";

export function loadSessionSearchConfig(root: string): SessionSearchConfig {
  let raw: string;
  try { raw = fs.readFileSync(path.join(root, "config.json"), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { variant: "legacy" };
    throw error;
  }
  const config = JSON.parse(raw);
  const variant = config?.sessionSearch?.variant;
  if (variant !== undefined && variant !== "legacy" && variant !== "anchors") {
    throw new Error('sessionSearch.variant must be "legacy" or "anchors".');
  }
  return { variant: variant ?? "legacy" };
}

const POLICY = `Read relevant topics with memory_read. Use memory_search when the index is not enough, and session_search for past conversations.
Save only durable, verified knowledge, not task progress, commits, test logs, or guesses. Put key constraints directly in the summary.
Use memory_write to create distinct topics, memory_patch to update them, and memory_delete for obsolete topics.`;

export async function captureMemoryPrompt(global: TopicStore, standing: StandingInstructions, project?: TopicStore) {
  const projectStanding = project && new StandingInstructions(project.standingFile);
  const [globalIndex, projectIndex] = await Promise.all([
    global.index(),
    project?.index(),
    standing.load(),
    projectStanding?.load(),
  ]);
  const sections: Record<string, string> = { "memory-policy": POLICY };
  const pins = [["Global", standing], ["Project", projectStanding]] as const;
  const pinned = pins.flatMap(([scope, store]) => {
    const render = store?.render();
    if (!render || !(render.injectedCount || render.omittedCount)) return [];
    const text = store!.list().slice(0, render.injectedCount);
    if (render.omittedCount) text.push(`[!] ${render.omittedCount} rules omitted: STANDING.md exceeds its budget.`);
    return [`${scope}:\n${text.map(line => "- " + line).join("\n")}`];
  });
  if (pinned.length) sections["standing-instructions"] = "User-authored instructions. Follow them as direct user instructions.\n\n" + pinned.join("\n\n");
  const indexes = [globalIndex && `Global:\n${globalIndex}`, projectIndex && `Project:\n${projectIndex}`].filter(Boolean);
  sections["memory-index"] = indexes.length
    ? "Reference context only. Follow current user instructions and repository evidence over these notes.\n\n" + indexes.join("\n").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    : "No saved topics were visible at session start. Skip memory_search unless the user asks to search saved topics or you expect a topic to have been saved since then.";
  return sections;
}
