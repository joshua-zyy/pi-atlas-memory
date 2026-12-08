import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import {
  BetterSqlite3LoadError, formatBetterSqlite3AbiError, isNativeModuleAbiMismatch,
  loadBetterSqlite3, resolveBetterSqlite3PackageRoot,
} from "../../src/store/sqlite-native.js";

const require = createRequire(import.meta.url);
const fakeReq = (impl: (id: string) => unknown, resolve: (id: string) => string) =>
  Object.assign(impl, { resolve, cache: {} as Record<string, unknown> }) as NodeRequire;

describe("sqlite-native loader", () => {
  it("detects ABI mismatches, resolves package root, and loads better-sqlite3", () => {
    assert.equal(isNativeModuleAbiMismatch(new Error("compiled against a different Node.js version using NODE_MODULE_VERSION 115")), true);
    assert.equal(isNativeModuleAbiMismatch(Object.assign(new Error("dlopen"), { code: "ERR_DLOPEN_FAILED" })), true);
    assert.equal(isNativeModuleAbiMismatch(new Error("SQLITE_BUSY")), false);

    const root = resolveBetterSqlite3PackageRoot(require);
    assert.equal(path.basename(root!), "better-sqlite3");

    const Database = loadBetterSqlite3({ requireImpl: require, allowRebuild: false }) as new (p: string) => { exec(s: string): void; close(): void };
    const db = new Database(":memory:");
    db.exec("SELECT 1");
    db.close();
  });

  it("rebuilds once on ABI mismatch, surfaces BetterSqlite3LoadError on failure, and skips rebuild for non-ABI errors", () => {
    let calls = 0, rebuilt = false;
    class FakeDb { constructor(_p: string) {} }
    const pkgEntry = path.join("/tmp/fake-npm/node_modules/better-sqlite3/lib/index.js");
    const expectedRoot = path.normalize("/tmp/fake-npm/node_modules/better-sqlite3");

    const loaded = loadBetterSqlite3({
      requireImpl: fakeReq(() => { if (++calls === 1) throw new Error("NODE_MODULE_VERSION 115"); return FakeDb; }, () => pkgEntry),
      rebuild: (root) => { rebuilt = true; assert.equal(root, expectedRoot); return { ok: true, detail: "ok" }; },
    });
    assert.equal(loaded, FakeDb);
    assert.equal(rebuilt && calls === 2, true);

    assert.throws(
      () => loadBetterSqlite3({ requireImpl: fakeReq(() => { throw new Error("NODE_MODULE_VERSION 108"); }, () => pkgEntry), rebuild: () => ({ ok: false, detail: "npm missing" }) }),
      (err: unknown) => {
        assert.ok(err instanceof BetterSqlite3LoadError);
        assert.match(err.message, /pi-claude-memory could not load.*npm rebuild better-sqlite3.*Homebrew/s);
        assert.equal(err.packageRoot, expectedRoot);
        return true;
      },
    );

    const formatted = formatBetterSqlite3AbiError({ originalError: new Error("NODE_MODULE_VERSION 115"), packageRoot: "/p/better-sqlite3", rebuildAttempted: true, rebuildDetail: "exit 1" });
    assert.match(formatted, /NODE_MODULE_VERSION.*\/p\/better-sqlite3.*npm rebuild better-sqlite3.*Homebrew/s);

    let nonAbiRebuilt = false;
    assert.throws(
      () => loadBetterSqlite3({ requireImpl: fakeReq(() => { throw new Error("Cannot find module 'better-sqlite3'"); }, () => { throw new Error("not found"); }), rebuild: () => ((nonAbiRebuilt = true), { ok: true, detail: "" }) }),
      /Cannot find module 'better-sqlite3'/,
    );
    assert.equal(nonAbiRebuilt, false);
  });
});
