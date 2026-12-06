import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";

function readOptional(file: string): string | undefined {
  try { return fs.readFileSync(file, "utf8"); }
  catch (error) {
    if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}

// The checked-out files are in the nearest worktree, even when memory is shared.
export function checkoutRoot(cwd: string): string | undefined {
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const stat = fs.statSync(path.join(dir, ".git"), { throwIfNoEntry: false });
    if (stat?.isDirectory() || stat?.isFile()) return dir;
    if (dir === path.dirname(dir)) return;
  }
}

// Read the same commondir marker as git rev-parse --git-common-dir, without spawning git.
export function repositoryRoot(cwd: string): string | undefined {
  const dir = checkoutRoot(cwd);
  if (!dir) return;
  const dotGit = path.join(dir, ".git");
  if (!fs.statSync(dotGit).isFile()) return dir;
  const marker = /^gitdir:\s*(.+)$/m.exec(readOptional(dotGit) ?? "");
  if (!marker) return dir;
  const gitDir = path.resolve(dir, marker[1].trim());
  const common = readOptional(path.join(gitDir, "commondir"))?.trim();
  if (!common) return dir;
  const shared = fs.realpathSync.native(path.resolve(gitDir, common));
  return path.basename(shared) === ".git" ? path.dirname(shared) : shared;
}

export function projectId(cwd: string): string | undefined {
  const dir = fs.realpathSync.native(cwd);
  if (dir === fs.realpathSync.native(os.homedir()) || dir === path.dirname(dir)) return;
  const root = fs.realpathSync.native(repositoryRoot(dir) ?? dir);
  const identity = process.platform === "win32" ? root.toLowerCase() : root;
  const name = path.basename(identity).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48);
  return `${name || "project"}-${createHash("sha256").update(identity).digest("hex").slice(0, 8)}`;
}
