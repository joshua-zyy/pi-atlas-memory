import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StandingInstructions } from "../../src/store/standing-instructions.js";
import { STANDING_MAX_CHARS, STANDING_MAX_ENTRIES } from "../../src/constants.js";
import { rmTestDir } from "../helpers/cleanup.js";

let root = "", filePath = "";
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-standing-")); filePath = path.join(root, "STANDING.md"); });
afterEach(() => rmTestDir(root));

async function loadedStore(contents?: string) {
  if (contents !== undefined) await fs.writeFile(filePath, contents, "utf-8");
  const store = new StandingInstructions(filePath);
  await store.load();
  return store;
}

describe("StandingInstructions", () => {
  it("parses bullets/comments, handles missing files, and propagates non-ENOENT errors", async () => {
    const empty = await loadedStore();
    assert.deepStrictEqual(empty.list(), []);
    assert.deepStrictEqual(empty.render(), { injectedCount: 0, omittedCount: 0 });

    const parsed = await loadedStore("# my rules\n\n- never run find /\n* always use pnpm\n   scope   searches   \n");
    assert.deepStrictEqual(parsed.list(), ["never run find /", "always use pnpm", "scope searches"]);

    await fs.rm(filePath);
    await fs.mkdir(filePath);
    await assert.rejects(new StandingInstructions(filePath).load(), { code: "EISDIR" });
  });

  it("enforces dedupe, scanner blocks, comment rejection, entry/char caps, remove, and clear", async () => {
    const store = await loadedStore();
    assert.strictEqual((await store.add("  never run find / ")).success, true);
    assert.match((await store.add("Never Run Find /")).error!, /already pinned/i);
    assert.match((await store.add("# heading looks like comment")).error!, /cannot start with '#'/i);
    assert.match((await store.add("export ANTHROPIC_API_KEY=1")).error!, /Blocked:/);
    assert.match((await store.add("x".repeat(STANDING_MAX_CHARS + 1))).error!, new RegExp(`capped at ${STANDING_MAX_CHARS} characters`));

    for (let i = 1; i < STANDING_MAX_ENTRIES; i++) assert.strictEqual((await store.add(`rule ${i}`)).success, true);
    assert.match((await store.add("overflow")).error!, new RegExp(`capped at ${STANDING_MAX_ENTRIES} entries`));

    assert.strictEqual((await store.remove(1)).success, true);
    assert.match((await store.remove(99)).error!, /between 1 and/);
    assert.strictEqual((await store.clear()).success, true);
    assert.strictEqual(await fs.readFile(filePath, "utf-8"), "");
  });

  it("injects an exact-budget store completely and reports over-budget hand edits", async () => {
    assert.deepStrictEqual((await loadedStore("# comment\n")).render(), { injectedCount: 0, omittedCount: 0 });

    const exact = await loadedStore();
    const first = "a".repeat(1000);
    const second = "b".repeat(STANDING_MAX_CHARS - 1001);
    assert.strictEqual((await exact.add(first)).success, true);
    assert.strictEqual((await exact.add(second)).success, true);
    assert.deepStrictEqual(exact.render(), { injectedCount: 2, omittedCount: 0 });

    const over = (await loadedStore(Array.from({ length: 6 }, (_, i) => `${i} ${"y".repeat(450)}`).join("\n") + "\n")).render();
    assert.ok(over.injectedCount > 0 && over.omittedCount > 0 && over.injectedCount + over.omittedCount === 6);
  });
});
