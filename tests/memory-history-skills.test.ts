import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { registerMemoryHistoryCommands } from "../src/handlers/memory-history.js";
import { git } from "../src/store/local-git.js";
import { MemoryHistory } from "../src/store/memory-history.js";
import { discoverScopedSkillPathsSync, SkillStore } from "../src/store/skill-store.js";
import { TopicStore } from "../src/store/topic-store.js";
import { dreamFixture } from "./helpers/dream-fixtures.js";

const LEGACY_EXCLUDE = `/*\n!/global/\n/global/*\n!/global/STANDING.md\n!/global/dream-cursor.json\n!/global/topics/\n/global/topics/*\n!/global/topics/*.md\n!/projects/\n/projects/*\n!/projects/*/\n/projects/*/*\n!/projects/*/STANDING.md\n!/projects/*/dream-cursor.json\n!/projects/*/topics/\n/projects/*/topics/*\n!/projects/*/topics/*.md\n`;
const memoryGit = async (cwd: string, ...args: string[]) => (await git(args, { cwd, isolated: true })).stdout.toString();

test("MemoryHistory migrates legacy exclude idempotently, commits skill batches, and reloads only on skill undo", async (t) => {
  const f = await dreamFixture(t);
  const history = new MemoryHistory(f.dataRoot);
  const projectId = "demo-a1b2c3d4";
  const globalSkills = new SkillStore(path.join(f.dataRoot, "global"), history, "global");
  const projectSkills = new SkillStore(path.join(f.dataRoot, "projects", projectId), history, `projects/${projectId}`);
  const globalTopics = new TopicStore(path.join(f.dataRoot, "global"), history);

  await globalTopics.create("baseline-note", "Baseline note", "Body");
  await history.init();

  // Simulate an existing v1 repo with CRLF legacy exclude (AND no trailing newline!) -> migration must still place skill rules AFTER legacy ignores!
  const excludeFile = path.join(f.dataRoot, ".git", "info", "exclude");
  await fs.writeFile(excludeFile, LEGACY_EXCLUDE.trimEnd().replace(/\n/g, "\r\n"), "utf8");
  await history.cleanHead();
  const noTrailingMigrated = await fs.readFile(excludeFile, "utf8");
  assert.ok(noTrailingMigrated.indexOf("!/global/skills/") > noTrailingMigrated.indexOf("/global/*"));

  // Also verify a custom rule mentioning !/global/skills/custom/ does NOT falsely skip migrating the full skill block.
  await fs.writeFile(excludeFile, `${LEGACY_EXCLUDE}!/global/skills/custom/\n`, "utf8");
  await history.cleanHead();
  const customMigrated = await fs.readFile(excludeFile, "utf8");
  assert.match(customMigrated, /!\/projects\/\*\/skills\//);
  assert.match(customMigrated, /!\/global\/skills\/custom\//);

  // Also test legacy exclude with a custom user ignore rule (*.env) preserved at the end (highest precedence).
  await fs.writeFile(excludeFile, `${LEGACY_EXCLUDE.replace(/\n/g, "\r\n")}*.env\r\n`, "utf8");

  // 1. Create global skill (migrates exclude while preserving *.env precedence at end of file).
  const g1 = await globalSkills.save({
    name: "deploy-check",
    description: "Check release readiness.",
    instructions: "Inspect [sample](assets/dream-cursor.json).\n",
    files: [{ path: "assets/dream-cursor.json", content: '{"sample":true}\n' }],
  });
  assert.equal(g1.status, "created");
  assert.ok(g1.commitSha);
  const migratedExclude = await fs.readFile(excludeFile, "utf8");
  assert.match(migratedExclude, /!\/global\/skills\//);
  assert.ok(migratedExclude.trimEnd().endsWith("*.env"), "User ignore rule must stay after managed skill rules");
  // Verify *.env inside skills/scripts/ remains ignored so cleanHead() stays green.
  const ignoredEnv = path.join(f.dataRoot, "global", "skills", "deploy-check", "scripts", "local.env");
  await fs.mkdir(path.dirname(ignoredEnv), { recursive: true });
  await fs.writeFile(ignoredEnv, "LOCAL=1\n", "utf8");
  await history.cleanHead();
  await fs.rm(ignoredEnv);

  // 2. Project same-name override + incremental update.
  const p1 = await projectSkills.save({
    name: "deploy-check",
    description: "Project deploy check.",
    instructions: "Run project checks.\n",
    files: [{ path: "scripts/check.sh", content: "echo project\n" }],
  });
  assert.ok(p1.commitSha);
  assert.deepEqual(
    discoverScopedSkillPathsSync(f.dataRoot, projectId),
    [path.join(f.dataRoot, "projects", projectId, "skills", "deploy-check")],
  );

  // Untracked manual file in skills/ is now detected by cleanHead() thanks to exclude migration.
  const strayFile = path.join(f.dataRoot, "projects", projectId, "skills", "deploy-check", "scripts", "stray.sh");
  await fs.writeFile(strayFile, "stray\n", "utf8");
  await assert.rejects(() => history.cleanHead(), /uncommitted changes/);
  await fs.rm(strayFile);

  // Leave a non-tracked user file outside known skill subdirs; undo must never delete it.
  const userKeep = path.join(f.dataRoot, "projects", projectId, "skills", "deploy-check", "USER_NOTES.txt");
  await fs.writeFile(userKeep, "keep me\n", "utf8");

  // 3. /memory-undo on project skill commit reloads Pi and lets global skill reappear!
  const handlers = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>();
  const notes: string[] = [];
  let reloads = 0;
  registerMemoryHistoryCommands({ registerCommand: (name, cmd) => handlers.set(name, cmd.handler) }, history);
  const ctx = {
    hasUI: true,
    ui: { confirm: async () => true, notify: (msg: string) => notes.push(msg) },
    reload: async () => { reloads += 1; },
  } as unknown as ExtensionCommandContext;

  await handlers.get("memory-undo")!(p1.commitSha!, ctx);
  assert.equal(reloads, 1);
  assert.match(notes.at(-1)!, /reloaded skills/);
  assert.equal(await fs.readFile(userKeep, "utf8"), "keep me\n");
  assert.deepEqual(
    discoverScopedSkillPathsSync(f.dataRoot, projectId),
    [path.join(f.dataRoot, "global", "skills", "deploy-check")],
  );

  // 4. Undoing the global skill commit ALSO undoes assets/dream-cursor.json (does not mistake it for scope dream-cursor.json).
  await handlers.get("memory-undo")!(g1.commitSha!, ctx);
  assert.equal(reloads, 2);
  await assert.rejects(fs.access(path.join(f.dataRoot, "global", "skills", "deploy-check", "assets", "dream-cursor.json")));
  assert.deepEqual(discoverScopedSkillPathsSync(f.dataRoot, projectId), []);

  // 5. Undoing a topic commit does NOT trigger skill reload.
  await globalTopics.patch("baseline-note", "Body", "Updated body");
  const topicSha = (await history.head())!;
  await handlers.get("memory-undo")!(topicSha, ctx);
  assert.equal(reloads, 2);
  assert.equal(await memoryGit(f.dataRoot, "status", "--porcelain"), "");
});

for (const [oldPath, newPath] of [
  ["assets/sample", "assets/sample/example.txt"],
  ["assets/sample/example.txt", "assets/sample"],
] as const) {
  test(`MemoryHistory saves ${oldPath} -> ${newPath} and /memory-undo restores the original`, async (t) => {
    const { dataRoot } = await dreamFixture(t);
    const history = new MemoryHistory(dataRoot);
    await history.init();
    const store = new SkillStore(path.join(dataRoot, "global"), history);
    const source = { name: "replace-attachment", description: "Replace an attachment." };
    const created = await store.save({
      ...source,
      instructions: "v1",
      files: [{ path: oldPath, content: "old" }],
    });
    const before = await fs.readFile(created.filePath, "utf8");
    const updated = await store.save({
      ...source,
      instructions: "v2",
      removeFiles: [oldPath],
      files: [{ path: newPath, content: "new" }],
    });
    assert.ok(updated.commitSha);
    assert.equal(await history.cleanHead(), updated.commitSha);
    assert.equal(await fs.readFile(path.join(created.dir, newPath), "utf8"), "new");

    const handlers = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>();
    const notes: string[] = [];
    registerMemoryHistoryCommands({ registerCommand: (name, cmd) => handlers.set(name, cmd.handler) }, history);
    await handlers.get("memory-undo")!(updated.commitSha, {
      reload: async () => {},
      ui: { notify: (msg: string) => notes.push(msg) },
    } as unknown as ExtensionCommandContext);
    assert.match(notes.at(-1)!, /reloaded skills/);
    assert.equal(await fs.readFile(created.filePath, "utf8"), before);
    assert.equal(await fs.readFile(path.join(created.dir, oldPath), "utf8"), "old");
    assert.equal(await memoryGit(dataRoot, "status", "--porcelain"), "");
  });
}

test("MemoryHistory refuses to replace a skill directory containing an ignored file before journaling", async (t) => {
  const { dataRoot } = await dreamFixture(t);
  const history = new MemoryHistory(dataRoot);
  await history.init();
  const store = new SkillStore(path.join(dataRoot, "global"), history);
  const source = { name: "replace-directory", description: "Replace an attachment directory." };
  const created = await store.save({
    ...source,
    instructions: "v1",
    files: [{ path: "assets/sample/old.txt", content: "old" }],
  });
  const before = await fs.readFile(created.filePath, "utf8");
  const sample = path.join(created.dir, "assets", "sample");
  const keep = path.join(sample, ".gitkeep");
  const journalFile = path.join(dataRoot, "runtime", "rejected-skill", "pending.json");
  await fs.writeFile(keep, "unmanaged");
  assert.equal(await history.cleanHead(), created.commitSha);

  await assert.rejects(() => store.save({
    ...source,
    instructions: "v2",
    removeFiles: ["assets/sample/old.txt"],
    files: [{ path: "assets/sample", content: "new" }],
  }, { journalFile }), /unmanaged.*\.gitkeep/i);
  assert.equal(await fs.readFile(created.filePath, "utf8"), before);
  assert.equal(await fs.readFile(path.join(sample, "old.txt"), "utf8"), "old");
  assert.equal(await fs.readFile(keep, "utf8"), "unmanaged");
  assert.equal(await history.cleanHead(), created.commitSha);
  await assert.rejects(fs.lstat(path.dirname(journalFile)), { code: "ENOENT" });
});

for (const [oldPath, newPath] of [
  ["assets/sample", "assets/sample/nested/example.txt"],
  ["assets/sample/nested/example.txt", "assets/sample"],
] as const) {
  test(`MemoryHistory rolls back a failed skill commit changing ${oldPath} to ${newPath}`, async (t) => {
    const { dataRoot } = await dreamFixture(t);
    const history = new MemoryHistory(dataRoot);
    await history.init();
    const store = new SkillStore(path.join(dataRoot, "global"), history);
    const source = { name: "rollback-replacement", description: "Roll back an attachment replacement." };
    const created = await store.save({
      ...source,
      instructions: "v1",
      files: [{ path: oldPath, content: "old" }],
    });
    const before = await fs.readFile(created.filePath, "utf8");
    const journalFile = path.join(dataRoot, "runtime", "rollback-skill", "pending.json");
    await memoryGit(dataRoot, "config", "--local", "user.name", "");

    await assert.rejects(() => store.save({
      ...source,
      instructions: "v2",
      removeFiles: [oldPath],
      files: [{ path: newPath, content: "new" }],
    }, { journalFile }), /Skill batch commit failed and was rolled back:[\s\S]*empty ident name/);
    assert.equal(await fs.readFile(created.filePath, "utf8"), before);
    assert.equal(await fs.readFile(path.join(created.dir, oldPath), "utf8"), "old");
    assert.deepEqual((await store.read(source.name))?.attachments, [oldPath]);
    assert.equal(await history.cleanHead(), created.commitSha);
    await assert.rejects(fs.lstat(journalFile), { code: "ENOENT" });
  });
}

test("MemoryHistory isolates Dream batches from skill batches and rejects stale HEAD or forged journals", async (t) => {
  const f = await dreamFixture(t);
  const history = new MemoryHistory(f.dataRoot);
  const globalSkills = new SkillStore(path.join(f.dataRoot, "global"), history, "global");
  const globalTopics = new TopicStore(path.join(f.dataRoot, "global"), history);

  await history.init();
  const initialHead = await history.cleanHead();

  // An intervening topic commit makes a stale expectedHead skill save fail cleanly.
  await globalTopics.create("topic-a", "Topic A", "Body A");
  await assert.rejects(() => globalSkills.save({
    name: "stale-skill",
    description: "Should fail on stale head.",
    instructions: "Body.\n",
  }, { expectedHead: initialHead }), /HEAD changed during skill save/);

  // Forged Auto-Dream batch targeting a skill file is rejected.
  const dreamJournal = path.join(f.dataRoot, "runtime", "auto-dream", "forged.json");
  const currentHead = (await history.head())!;
  await assert.rejects(() => history.commitBatch({
    expectedHead: currentHead,
    journalFile: dreamJournal,
    subject: "dream: forged",
    files: [{ file: path.join(f.dataRoot, "global", "skills", "evil", "SKILL.md"), content: "---\nname: evil\ndescription: x\n---\nhi\n" }],
  }), /Not an allowed Auto-Dream batch source/);

  // Forged Auto-Dream recovery journal referencing a skill file is rejected.
  await fs.mkdir(path.dirname(dreamJournal), { recursive: true });
  await fs.writeFile(dreamJournal, JSON.stringify({
    version: 1,
    baselineHead: (await history.head())!,
    commitSubject: "dream: forged",
    files: [{ path: "global/skills/evil/SKILL.md", before: null, after: "bad" }],
  }));
  await assert.rejects(() => history.recoverPendingBatch(dreamJournal), /Invalid Auto-Dream recovery journal path/);

  // Skill batch targeting topics or STANDING.md or another skill is rejected.
  await assert.rejects(() => history.commitSkillBatch({
    subject: "skill: forged",
    scopePrefix: "global",
    skillName: "my-skill",
    files: [{ file: path.join(f.dataRoot, "global", "STANDING.md"), content: "- hacked\n" }],
  }), /Not an allowed skill batch target/);

  await assert.rejects(() => history.commitSkillBatch({
    subject: "skill: cross-skill",
    scopePrefix: "global",
    skillName: "my-skill",
    files: [{ file: path.join(f.dataRoot, "global", "skills", "other-skill", "SKILL.md"), content: "bad" }],
  }), /Not an allowed skill batch target/);

  // Failed skill commit rolls back written files cleanly and leaves git status clean.
  await memoryGit(f.dataRoot, "config", "--local", "user.name", "");
  await assert.rejects(() => globalSkills.save({
    name: "rollback-skill",
    description: "Rollback test.",
    instructions: "Body.\n",
    files: [{ path: "scripts/a.sh", content: "echo a\n" }],
  }), /rolled back/);
  await assert.rejects(fs.access(path.join(f.dataRoot, "global", "skills", "rollback-skill", "SKILL.md")));
  assert.equal(await memoryGit(f.dataRoot, "status", "--porcelain"), "");
});
