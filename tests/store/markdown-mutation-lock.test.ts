import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AtomicLockCoordinator } from "../../src/store/atomic-lock-coordinator.js";
import { withMarkdownMutationLock } from "../../src/store/markdown-mutation-lock.js";
import { rmTestDirSync } from "../helpers/cleanup.js";

describe("markdown mutation lock", () => {
  for (const [code, failureAttempts] of [["SQLITE_IOERR", 1], ["SQLITE_BUSY", 4]] as const) {
    it(`preserves a committed write when release fails with ${code}, then retries on acquire`, async (t) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "markdown-lock-test-"));
      t.after(() => rmTestDirSync(tmpDir));
      const filePath = path.join(tmpDir, "MEMORY.md");
      const warn = t.mock.method(console, "warn", (..._args: unknown[]) => {});
      const prototype = AtomicLockCoordinator.prototype as unknown as { deleteOwnedLock(key: string, token: string): void };
      const originalDeleteOwnedLock = prototype.deleteOwnedLock;
      const failure = Object.assign(new Error("injected release failure"), { code });
      let failRelease = true;
      const deletes = t.mock.method(prototype, "deleteOwnedLock", function (this: AtomicLockCoordinator, key: string, token: string) {
        if (failRelease) throw failure;
        originalDeleteOwnedLock.call(this, key, token);
      });

      const first = await withMarkdownMutationLock(filePath, () => {
        fs.writeFileSync(filePath, "saved");
        return "committed";
      });
      assert.equal(first, "committed");
      assert.equal(fs.readFileSync(filePath, "utf8"), "saved");
      assert.equal(deletes.mock.callCount(), failureAttempts);
      assert.equal(warn.mock.callCount(), 1);
      assert.ok(warn.mock.calls[0].arguments.includes(failure));

      failRelease = false;
      const second = await withMarkdownMutationLock(filePath, () => {
        fs.appendFileSync(filePath, " again");
        return "next mutation";
      });
      assert.equal(second, "next mutation");
      assert.equal(fs.readFileSync(filePath, "utf8"), "saved again");
      assert.equal(deletes.mock.callCount(), failureAttempts + 2);
      assert.equal(warn.mock.callCount(), 1);
    });
  }
});
