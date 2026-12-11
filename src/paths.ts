import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function resolveAgentRoot(env = process.env): string {
  const dir = env.PI_CODING_AGENT_DIR?.trim();
  if (!dir) return path.join(os.homedir(), ".pi", "agent");
  return path.resolve(/^~[\\/]/.test(dir) ? path.join(os.homedir(), dir.slice(2)) : dir);
}

export function resolveDataRoot(agentRoot: string): string {
  const current = path.join(agentRoot, "pi-atlas-memory");
  const legacy = path.join(agentRoot, "pi-claude-memory");
  return !fs.existsSync(current) && fs.existsSync(legacy) ? legacy : current;
}

export const AGENT_ROOT = resolveAgentRoot();
export const DATA_ROOT = resolveDataRoot(AGENT_ROOT);
export const SESSIONS_DIR = process.env.PI_CODING_AGENT_SESSION_DIR || path.join(AGENT_ROOT, "sessions");
