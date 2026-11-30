import os from "node:os";
import path from "node:path";

export function resolveAgentRoot(env = process.env): string {
  const dir = env.PI_CODING_AGENT_DIR?.trim();
  if (!dir) return path.join(os.homedir(), ".pi", "agent");
  return path.resolve(/^~[\\/]/.test(dir) ? path.join(os.homedir(), dir.slice(2)) : dir);
}

export const AGENT_ROOT = resolveAgentRoot();
export const DATA_ROOT = path.join(AGENT_ROOT, "pi-claude-memory");
export const SESSIONS_DIR = process.env.PI_CODING_AGENT_SESSION_DIR || path.join(AGENT_ROOT, "sessions");
