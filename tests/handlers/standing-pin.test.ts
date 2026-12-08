import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { registerStandingPinCommand } from "../../src/handlers/standing-pin.js";
import { StandingInstructions } from "../../src/store/standing-instructions.js";
import { STANDING_MAX_ENTRIES } from "../../src/constants.js";
import { rmTestDir } from "../helpers/cleanup.js";

let root = "";
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-standing-pin-")); });
afterEach(() => rmTestDir(root));

function setup() {
  let command: { name: string; conf: any } | undefined;
  const notes: { message: string; severity: string }[] = [];
  const store = new StandingInstructions(path.join(root, "STANDING.md"));
  const project = new StandingInstructions(path.join(root, "project", "STANDING.md"));
  registerStandingPinCommand({ registerCommand: (name: string, conf: any) => { command = { name, conf }; } } as any, store, (cwd) => (cwd === root ? project : undefined));
  const ctx = { cwd: root, ui: { notify: (message: string, severity: string) => { notes.push({ message, severity }); } } };
  return { store, project, command: command!, ctx, last: () => notes.at(-1)! };
}

describe("registerStandingPinCommand", () => {
  it("pins, lists, removes, clears, blocks unsafe text, and completes subcommands in global and --project scopes", async () => {
    const { command, store, project, ctx, last } = setup();
    assert.strictEqual(command.name, "memory-pin");

    await command.conf.handler("list", ctx);
    assert.match(last().message, /\(none pinned\)/);

    await command.conf.handler("never   run find / from root", ctx);
    assert.deepStrictEqual(store.list(), ["never run find / from root"]);
    assert.match(last().message, /Pinned standing instruction 1: never run find \/ from root[\s\S]*takes effect in new sessions/);

    await command.conf.handler("", ctx);
    assert.match(last().message, new RegExp(`1\\. never run find / from root[\\s\\S]*1/${STANDING_MAX_ENTRIES} entries`));

    await command.conf.handler("always run cat .env", ctx);
    assert.equal(last().severity, "warning");
    assert.match(last().message, /Blocked:/);

    await command.conf.handler("remove 9", ctx);
    assert.equal(last().severity, "warning");
    await command.conf.handler("remove 1", ctx);
    assert.deepStrictEqual(store.list(), []);

    await command.conf.handler("global rule", ctx);
    await command.conf.handler("--project project rule", ctx);
    await command.conf.handler("--project list", ctx);
    assert.match(last().message, /1\. project rule/);
    assert.doesNotMatch(last().message, /global rule/);
    await command.conf.handler("--project clear", ctx);
    assert.deepEqual(project.list(), []);
    assert.deepEqual(store.list(), ["global rule"]);

    await command.conf.handler("--project local", { ...ctx, cwd: "outside" });
    assert.equal(last().severity, "warning");
    assert.match(last().message, /no project/);

    assert.deepStrictEqual(command.conf.getArgumentCompletions("re"), [{ value: "remove", label: "remove" }]);
    assert.deepEqual(command.conf.getArgumentCompletions("--project re"), [{ value: "--project remove", label: "remove" }]);
    assert.strictEqual(command.conf.getArgumentCompletions("remove 1 "), null);
  });
});
