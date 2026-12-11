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

    const Database = loadBetterSqlite3({ requireImpl: require });
    const db = new Database(":memory:");
    db.exec("SELECT 1");
    db.close();
  });

  it("surfaces BetterSqlite3LoadError on ABI mismatch during both require() and new Database(), and passes through non-ABI errors", () => {
    const pkgEntry = path.join("/tmp/fake-npm/node_modules/better-sqlite3/lib/index.js");
    const expectedRoot = path.normalize("/tmp/fake-npm/node_modules/better-sqlite3/lib");

    assert.throws(
      () => loadBetterSqlite3({ requireImpl: fakeReq(() => { throw new Error("NODE_MODULE_VERSION 108"); }, () => pkgEntry) }),
      (err: unknown) => {
        assert.ok(err instanceof BetterSqlite3LoadError);
        assert.match(err.message, /pi-atlas-memory could not load.*npm rebuild better-sqlite3.*Homebrew/s);
        assert.equal(err.packageRoot, expectedRoot);
        return true;
      },
    );

    class AbiMismatchOnOpen {
      constructor(_p: string) { throw Object.assign(new Error("was compiled against a different Node.js version using NODE_MODULE_VERSION 115"), { code: "ERR_DLOPEN_FAILED" }); }
    }
    const Guarded = loadBetterSqlite3({ requireImpl: fakeReq(() => AbiMismatchOnOpen, () => pkgEntry) });
    assert.throws(
      () => new Guarded(":memory:"),
      (err: unknown) => {
        assert.ok(err instanceof BetterSqlite3LoadError);
        assert.match(err.message, /npm rebuild better-sqlite3/);
        return true;
      },
    );

    const formatted = formatBetterSqlite3AbiError({ originalError: new Error("NODE_MODULE_VERSION 115"), packageRoot: "/p/better-sqlite3" });
    assert.match(formatted, /NODE_MODULE_VERSION.*\/p\/better-sqlite3.*npm rebuild better-sqlite3.*Homebrew/s);

    assert.throws(
      () => loadBetterSqlite3({ requireImpl: fakeReq(() => { throw new Error("Cannot find module 'better-sqlite3'"); }, () => { throw new Error("not found"); }) }),
      /Cannot find module 'better-sqlite3'/,
    );
  });
});
