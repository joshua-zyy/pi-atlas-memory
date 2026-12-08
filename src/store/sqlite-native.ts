import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export type BetterSqlite3DatabaseCtor = new (dbPath: string, options?: { readonly?: boolean; fileMustExist?: boolean; timeout?: number }) => unknown;
export interface SqliteNativeLoadOptions {
  requireFrom?: string | URL; requireImpl?: NodeRequire; rebuild?: (packageRoot: string) => { ok: boolean; detail: string }; allowRebuild?: boolean;
}

export class BetterSqlite3LoadError extends Error {
  readonly code = "BETTER_SQLITE3_LOAD_FAILED";
  readonly packageRoot: string | null;
  readonly causeError: unknown;
  constructor(message: string, options: { packageRoot?: string | null; cause?: unknown } = {}) {
    super(message);
    this.name = "BetterSqlite3LoadError";
    this.packageRoot = options.packageRoot ?? null;
    this.causeError = options.cause;
  }
}

export const isBunRuntime = (): boolean => "Bun" in globalThis;

export function isNativeModuleAbiMismatch(error: unknown): boolean {
  if (!error) return false;
  if (/NODE_MODULE_VERSION|was compiled against a different Node\.js version|ERR_DLOPEN_FAILED/i.test(error instanceof Error ? error.message : String(error))) return true;
  return typeof error === "object" && "code" in error && String((error as { code?: unknown }).code ?? "") === "ERR_DLOPEN_FAILED";
}

export function resolveBetterSqlite3PackageRoot(requireImpl: NodeRequire): string | null {
  try {
    const entry = requireImpl.resolve("better-sqlite3");
    for (let dir = path.dirname(entry); ; ) {
      const pkgPath = path.join(dir, "package.json");
      if (fs.existsSync(pkgPath)) {
        try { if ((JSON.parse(fs.readFileSync(pkgPath, "utf-8")) as { name?: unknown })?.name === "better-sqlite3") return dir; } catch {}
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    const parts = entry.split(path.sep), idx = parts.lastIndexOf("better-sqlite3");
    return idx >= 0 ? (parts.slice(0, idx + 1).join(path.sep) || null) : path.dirname(entry);
  } catch { return null; }
}

function defaultRebuild(packageRoot: string): { ok: boolean; detail: string } {
  const attempts = [...(process.env.npm_execpath ? [[process.execPath, process.env.npm_execpath, "rebuild", "better-sqlite3"]] : []), ["npm", "rebuild", "better-sqlite3"]];
  const details: string[] = [];
  for (const [cmd, ...args] of attempts) {
    const res = spawnSync(cmd, args, { cwd: packageRoot, encoding: "utf-8", env: process.env, timeout: 120_000 });
    if (res.error) { details.push(`${cmd}: ${res.error.message}`); continue; }
    if (res.status === 0) return { ok: true, detail: (res.stdout || res.stderr || "rebuild ok").trim() };
    const out = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
    details.push(`${cmd} exited ${res.status}${out ? `: ${out}` : ""}`);
  }
  return { ok: false, detail: details.join(" | ") || "rebuild failed" };
}

export function formatBetterSqlite3AbiError(opts: { originalError: unknown; packageRoot: string | null; rebuildAttempted: boolean; rebuildDetail?: string }): string {
  const original = opts.originalError instanceof Error ? opts.originalError.message : String(opts.originalError);
  const rebuildLine = opts.rebuildAttempted ? `Automatic rebuild was attempted and failed${opts.rebuildDetail ? `: ${opts.rebuildDetail}` : "."}` : "Automatic rebuild was not attempted.";
  return [
    "pi-claude-memory could not load the native better-sqlite3 module for this Node runtime.",
    `Runtime: Node ${process.version} (NODE_MODULE_VERSION ${process.versions.modules}) via ${process.execPath}`,
    `Module: ${opts.packageRoot ?? "(better-sqlite3 package root unknown)"}`,
    `Original error: ${original}`,
    rebuildLine,
    "Fix: rebuild the extension install against the same Node that runs Pi, then restart Pi:",
    opts.packageRoot ? `  cd "${opts.packageRoot}" && npm rebuild better-sqlite3` : "  cd ~/.pi/agent/npm && npm rebuild better-sqlite3",
    "If you installed Pi with Homebrew, either rebuild as above after brew Node upgrades, or install Pi with npm so the extension and host share one Node toolchain.",
  ].join("\n");
}

export function loadBetterSqlite3(options: SqliteNativeLoadOptions = {}): BetterSqlite3DatabaseCtor {
  const req = options.requireImpl ?? createRequire(options.requireFrom ?? import.meta.url);
  const loadOnce = () => { const mod = req("better-sqlite3") as { default?: BetterSqlite3DatabaseCtor } | BetterSqlite3DatabaseCtor; return (mod as { default?: BetterSqlite3DatabaseCtor }).default ?? (mod as BetterSqlite3DatabaseCtor); };
  const fail = (err: unknown, packageRoot: string | null, rebuildAttempted: boolean, rebuildDetail?: string): never => {
    throw new BetterSqlite3LoadError(formatBetterSqlite3AbiError({ originalError: err, packageRoot, rebuildAttempted, rebuildDetail }), { packageRoot, cause: err });
  };
  try { return loadOnce(); } catch (firstError) {
    const packageRoot = resolveBetterSqlite3PackageRoot(req);
    if (!(options.allowRebuild ?? isNativeModuleAbiMismatch(firstError)) || !packageRoot) {
      if (isNativeModuleAbiMismatch(firstError)) fail(firstError, packageRoot, false);
      throw firstError;
    }
    const res = (options.rebuild ?? defaultRebuild)(packageRoot);
    for (const key of Object.keys(req.cache)) {
      if ((key.includes(`${path.sep}better-sqlite3${path.sep}`) || key.endsWith(`${path.sep}better-sqlite3`)) && (!packageRoot || key.startsWith(packageRoot))) delete req.cache[key];
    }
    if (res.ok) { try { return loadOnce(); } catch (secondError) { return fail(secondError, packageRoot, true, res.detail); } }
    return fail(firstError, packageRoot, true, res.detail);
  }
}

let cachedSqliteCtor: (new (dbPath: string) => any) | null = null;
export function getSqliteDatabaseCtor(): new (dbPath: string) => any {
  if (!cachedSqliteCtor) {
    const req = createRequire(import.meta.url);
    cachedSqliteCtor = isBunRuntime() ? (req("bun:sqlite") as { Database: new (dbPath: string) => any }).Database : loadBetterSqlite3({ requireImpl: req });
  }
  return cachedSqliteCtor;
}
