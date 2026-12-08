import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";

function readOptional(file: string): string | undefined {
  try { return fs.readFileSync(file, "utf8"); }
  catch (err) { if (!["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err; }
}

export function checkoutRoot(cwd: string): string | undefined {
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const stat = fs.statSync(path.join(dir, ".git"), { throwIfNoEntry: false });
    if (stat?.isDirectory() || stat?.isFile()) return dir;
    if (dir === path.dirname(dir)) return;
  }
}

function resolveRepositoryRoot(cwd: string): { root: string; commonDir: string; ambiguousLinkedWorktree: boolean } | undefined {
  const dir = checkoutRoot(cwd);
  if (!dir) return;
  const dotGit = path.join(dir, ".git");
  if (!fs.statSync(dotGit).isFile()) return { root: dir, commonDir: fs.realpathSync.native(dotGit), ambiguousLinkedWorktree: false };
  const marker = /^gitdir:\s*(.+)$/m.exec(readOptional(dotGit) ?? "");
  if (!marker) return { root: dir, commonDir: fs.realpathSync.native(dotGit), ambiguousLinkedWorktree: false };
  const gitDir = path.resolve(dir, marker[1].trim());
  const common = readOptional(path.join(gitDir, "commondir"))?.trim();
  const shared = fs.realpathSync.native(common ? path.resolve(gitDir, common) : gitDir);
  if (!common) return { root: dir, commonDir: shared, ambiguousLinkedWorktree: false };
  return path.basename(shared) === ".git"
    ? { root: path.dirname(shared), commonDir: shared, ambiguousLinkedWorktree: false }
    : { root: shared, commonDir: shared, ambiguousLinkedWorktree: true };
}

export function repositoryRoot(cwd: string): string | undefined {
  return resolveRepositoryRoot(cwd)?.root;
}

export function commonGitDir(cwd: string): string | undefined {
  const dir = resolveRepositoryRoot(cwd)?.commonDir;
  return dir && process.platform === "win32" ? dir.toLowerCase() : dir;
}

export function isAmbiguousLinkedWorktree(cwd: string): boolean {
  return resolveRepositoryRoot(cwd)?.ambiguousLinkedWorktree === true;
}

export function projectId(cwd: string): string | undefined {
  const dir = fs.realpathSync.native(cwd);
  if (dir === fs.realpathSync.native(os.homedir()) || dir === path.dirname(dir)) return;
  const root = fs.realpathSync.native(repositoryRoot(dir) ?? dir);
  const id = process.platform === "win32" ? root.toLowerCase() : root;
  const name = path.basename(id).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48);
  return `${name || "project"}-${createHash("sha256").update(id).digest("hex").slice(0, 8)}`;
}
