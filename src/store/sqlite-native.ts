import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";

type BetterSqlite3DatabaseCtor = new (
  dbPath: string,
  options?: { readonly?: boolean; fileMustExist?: boolean; timeout?: number },
) => any;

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
    return path.dirname(entry);
  } catch { return null; }
}

export function formatBetterSqlite3AbiError(opts: { originalError: unknown; packageRoot: string | null }): string {
  const original = opts.originalError instanceof Error ? opts.originalError.message : String(opts.originalError);
  return [
    "pi-atlas-memory could not load the native better-sqlite3 module for this Node runtime.",
    `Runtime: Node ${process.version} (NODE_MODULE_VERSION ${process.versions.modules}) via ${process.execPath}`,
    `Module: ${opts.packageRoot ?? "(better-sqlite3 package root unknown)"}`,
    `Original error: ${original}`,
    "Fix: rebuild the extension install against the same Node that runs Pi, then restart Pi:",
    opts.packageRoot ? `  cd "${opts.packageRoot}" && npm rebuild better-sqlite3` : "  cd ~/.pi/agent/npm && npm rebuild better-sqlite3",
    "If you installed Pi with Homebrew, either rebuild as above after brew Node upgrades, or install Pi with npm so the extension and host share one Node toolchain.",
  ].join("\n");
}

function wrapAbiError(err: unknown, requireImpl: NodeRequire): never {
  if (!isNativeModuleAbiMismatch(err)) throw err;
  const packageRoot = resolveBetterSqlite3PackageRoot(requireImpl);
  throw new BetterSqlite3LoadError(formatBetterSqlite3AbiError({ originalError: err, packageRoot }), { packageRoot, cause: err });
}

export function loadBetterSqlite3(options: { requireFrom?: string | URL; requireImpl?: NodeRequire } = {}): BetterSqlite3DatabaseCtor {
  const req = options.requireImpl ?? createRequire(options.requireFrom ?? import.meta.url);
  let RawCtor: BetterSqlite3DatabaseCtor;
  try {
    const mod = req("better-sqlite3") as { default?: BetterSqlite3DatabaseCtor } | BetterSqlite3DatabaseCtor;
    RawCtor = (mod as { default?: BetterSqlite3DatabaseCtor }).default ?? (mod as BetterSqlite3DatabaseCtor);
  } catch (err) {
    wrapAbiError(err, req);
  }
  // better-sqlite3 v13 loads its native addon inside `new Database(...)`, not during `require()`.
  return class GuardedSqliteDatabase {
    constructor(dbPath: string, dbOptions?: { readonly?: boolean; fileMustExist?: boolean; timeout?: number }) {
      try {
        return new RawCtor(dbPath, dbOptions);
      } catch (err) {
        wrapAbiError(err, req);
      }
    }
  } as unknown as BetterSqlite3DatabaseCtor;
}

let cachedSqliteCtor: BetterSqlite3DatabaseCtor | null = null;
export function getSqliteDatabaseCtor(): BetterSqlite3DatabaseCtor {
  return (cachedSqliteCtor ??= loadBetterSqlite3());
}
