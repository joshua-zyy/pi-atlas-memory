import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { formatSkillsForPrompt, loadSkills } from "@earendil-works/pi-coding-agent";
import { checkGlobalSkillPrivacyGate } from "../../src/store/global-privacy-gate.js";
import {
  discoverScopedSkillPathsSync,
  SKILL_LIMIT,
  SKILL_MAX_FILES,
  SKILL_MAX_INSTRUCTIONS_LINES,
  SKILL_MAX_TOTAL_BYTES,
  SkillStore,
} from "../../src/store/skill-store.js";
import { rmTestDir } from "../helpers/cleanup.js";

async function tempRoot(t: test.TestContext): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-skill-store-"));
  t.after(() => rmTestDir(dir));
  return dir;
}

const PRIVACY_CTX = {
  cwd: "D:/work/acme-billing-service",
  repoRoot: "D:/work/acme-billing-service",
  project: "acme-billing-service-a1b2c3d4",
};

test("SkillStore creates, updates incrementally, deletes, and integrates cleanly with Pi loadSkills", async (t) => {
  const root = await tempRoot(t);
  const dataRoot = path.join(root, "data");
  const projectId = "demo-repo-12345678";
  const globalStore = new SkillStore(path.join(dataRoot, "global"), undefined, "global");
  const projectStore = new SkillStore(path.join(dataRoot, "projects", projectId), undefined, `projects/${projectId}`);

  // Empty discovery returns no paths (no missing-path warnings in Pi).
  assert.deepEqual(discoverScopedSkillPathsSync(dataRoot, projectId), []);

  // Create global progressive skill + manual-only global skill.
  const createdGlobal = await globalStore.save({
    name: "release-flow",
    description: "Run release checks and prepare a clean npm release. Use when cutting a release.",
    instructions: "# Release Flow\n\nRun [checker](scripts/check.sh) and read `references/checklist.md`.\n",
    files: [
      { path: "scripts/check.sh", content: "#!/usr/bin/env bash\necho ok\n" },
      { path: "references/checklist.md", content: "- Verify tests pass\n" },
    ],
  }, { privacyContext: PRIVACY_CTX });
  assert.equal(createdGlobal.status, "created");
  assert.deepEqual(createdGlobal.addedFiles, ["references/checklist.md", "scripts/check.sh"]);

  await globalStore.save({
    name: "wipe-cache",
    description: "Clear local caches safely. Use only when explicitly requested.",
    instructions: "# Wipe Cache\n\nConfirm before removing cache folders.\n",
    disableModelInvocation: true,
  }, { privacyContext: PRIVACY_CTX });

  // Verify Pi's native loadSkills loads both with zero diagnostics.
  const discovered1 = discoverScopedSkillPathsSync(dataRoot, projectId);
  const loaded1 = loadSkills({ cwd: root, agentDir: path.join(root, "agent"), skillPaths: discovered1, includeDefaults: false });
  assert.deepEqual(loaded1.diagnostics, []);
  assert.deepEqual(loaded1.skills.map((s) => s.name).sort(), ["release-flow", "wipe-cache"]);
  assert.equal(loaded1.skills.find((s) => s.name === "wipe-cache")?.disableModelInvocation, true);
  const promptXml = formatSkillsForPrompt(loaded1.skills);
  assert.match(promptXml, /<name>release-flow<\/name>/);
  assert.doesNotMatch(promptXml, /<name>wipe-cache<\/name>/);

  // Project skill with the same name overrides global skill with zero collision diagnostics.
  await projectStore.save({
    name: "release-flow",
    description: "Project-specific release flow. Use when releasing this repository.",
    instructions: "# Project Release Flow\n\nRun `npm run check` and `npm test`.\n",
  });
  const discovered2 = discoverScopedSkillPathsSync(dataRoot, projectId);
  const loaded2 = loadSkills({ cwd: root, agentDir: path.join(root, "agent"), skillPaths: discovered2, includeDefaults: false });
  assert.deepEqual(loaded2.diagnostics, []);
  assert.equal(loaded2.skills.length, 2);
  assert.match(loaded2.skills.find((s) => s.name === "release-flow")!.filePath, new RegExp(projectId));

  // Incremental update preserves unchanged attachments and removes only listed ones.
  const updated = await globalStore.save({
    name: "release-flow",
    description: "Run release checks and prepare a clean npm release. Use when cutting a release.",
    instructions: "# Release Flow\n\nRun [checker](scripts/check.sh) before tagging.\n",
    removeFiles: ["references/checklist.md"],
  }, { privacyContext: PRIVACY_CTX });
  assert.equal(updated.status, "updated");
  assert.deepEqual(updated.removedFiles, ["references/checklist.md"]);
  assert.deepEqual(updated.attachments, ["scripts/check.sh"]);

  // Identical re-save is a no-op.
  const noop = await globalStore.save({
    name: "release-flow",
    description: "Run release checks and prepare a clean npm release. Use when cutting a release.",
    instructions: "# Release Flow\n\nRun [checker](scripts/check.sh) before tagging.\n",
  }, { privacyContext: PRIVACY_CTX });
  assert.equal(noop.status, "unchanged");

  // Deleting project override causes global skill to reappear cleanly.
  await projectStore.delete("release-flow");
  const discovered3 = discoverScopedSkillPathsSync(dataRoot, projectId);
  const loaded3 = loadSkills({ cwd: root, agentDir: path.join(root, "agent"), skillPaths: discovered3, includeDefaults: false });
  assert.deepEqual(loaded3.diagnostics, []);
  assert.match(loaded3.skills.find((s) => s.name === "release-flow")!.filePath, /global/);
  await assert.rejects(fs.access(path.join(dataRoot, ".git")), { code: "ENOENT" });
});

test("SkillStore enforces naming, path whitelist, case-collision, budget, and no-binary guards", async (t) => {
  const root = await tempRoot(t);
  const store = new SkillStore(path.join(root, "projects", "demo-12345678"), undefined, "projects/demo-12345678");

  await assert.rejects(() => store.save({ name: "Bad_Name", description: "Desc", instructions: "Body" }), /kebab-case/);
  await assert.rejects(() => store.save({ name: "con", description: "Desc", instructions: "Body" }), /kebab-case/);
  await assert.rejects(() => store.save({ name: "ok-name", description: "Desc", instructions: "Line\n".repeat(SKILL_MAX_INSTRUCTIONS_LINES + 1) }), /exceed 500 lines/);
  await assert.rejects(() => store.save({ name: "ok-name", description: "Desc", instructions: "Body", files: [{ path: "../escape.sh", content: "x" }] }), /Invalid attachment path/);
  await assert.rejects(() => store.save({ name: "ok-name", description: "Desc", instructions: "Body", files: [{ path: "src/foo.ts", content: "x" }] }), /only scripts\/, references\/, and assets\//);
  await assert.rejects(() => store.save({ name: "ok-name", description: "Desc", instructions: "Body", files: [{ path: "scripts/.hidden.sh", content: "x" }] }), /Invalid attachment path segment/);
  await assert.rejects(() => store.save({ name: "ok-name", description: "Desc", instructions: "Body", files: [{ path: "scripts/a.sh", content: "bin\u0000data" }] }), /binary NUL/);
  await assert.rejects(() => store.save({
    name: "ok-name",
    description: "Desc",
    instructions: "Body",
    files: [
      { path: "scripts/Run.sh", content: "a" },
      { path: "scripts/run.sh", content: "b" },
    ],
  }), /case-colliding/i);

  // Exceeding max file count (SKILL.md + 8 attachments = 9 > 8).
  await assert.rejects(() => store.save({
    name: "too-many",
    description: "Desc",
    instructions: "Body",
    files: Array.from({ length: SKILL_MAX_FILES }, (_, i) => ({ path: `references/doc-${i}.md`, content: "ok" })),
  }), /file limit/);

  // Exceeding 64 KiB total size budget.
  await assert.rejects(() => store.save({
    name: "too-big",
    description: "Desc",
    instructions: "Body",
    files: [{ path: "references/huge.md", content: "x".repeat(SKILL_MAX_TOTAL_BYTES) }],
  }), /size budget/);

  // Overlap between files and removeFiles is rejected.
  await store.save({
    name: "overlap-test",
    description: "Desc",
    instructions: "Body",
    files: [{ path: "scripts/run.sh", content: "echo 1\n" }],
  });
  await assert.rejects(() => store.save({
    name: "overlap-test",
    description: "Desc",
    instructions: "Body",
    files: [{ path: "scripts/run.sh", content: "echo 2\n" }],
    removeFiles: ["scripts/run.sh"],
  }), /both files and remove_files/);

  // Case-collision against an existing attachment is rejected.
  await assert.rejects(() => store.save({
    name: "overlap-test",
    description: "Desc",
    instructions: "Body",
    files: [{ path: "scripts/RUN.sh", content: "echo 2\n" }],
  }), /Case-colliding/);

  // File-vs-directory prefix collision (even with non-adjacent sorting sibling!) is rejected before touching disk.
  await assert.rejects(() => store.save({
    name: "prefix-conflict",
    description: "Desc",
    instructions: "Body",
    files: [
      { path: "assets/sample", content: "file" },
      { path: "assets/sample-other", content: "sibling" },
      { path: "assets/Sample/example.txt", content: "nested" },
    ],
  }), /cannot be both a file and a parent directory/);
  await assert.rejects(fs.access(path.join(root, "projects", "demo-12345678", "skills", "prefix-conflict", "SKILL.md")));

  // Orphaned attachment without SKILL.md is rejected on create rather than smuggled unscanned.
  const orphanDir = path.join(root, "projects", "demo-12345678", "skills", "orphan-skill", "scripts");
  await fs.mkdir(orphanDir, { recursive: true });
  await fs.writeFile(path.join(orphanDir, "leftover.sh"), "echo secret\n", "utf8");
  await assert.rejects(() => store.save({
    name: "orphan-skill",
    description: "Desc",
    instructions: "Body",
  }), /orphaned files without SKILL\.md/);

  // Symlinked ancestor directory is rejected by both discovery and non-Git save.
  const externalDir = path.join(root, "external-project");
  await fs.mkdir(path.join(externalDir, "skills", "ext-skill"), { recursive: true });
  await fs.writeFile(path.join(externalDir, "skills", "ext-skill", "SKILL.md"), "---\nname: ext-skill\ndescription: \"External\"\n---\nBody\n");
  const symlinkProj = path.join(root, "projects", "linked-proj-12345678");
  await fs.symlink(externalDir, symlinkProj, process.platform === "win32" ? "junction" : "dir");
  assert.deepEqual(discoverScopedSkillPathsSync(root, "linked-proj-12345678"), []);
  const linkedStore = new SkillStore(symlinkProj, undefined, "projects/linked-proj-12345678");
  await assert.rejects(() => linkedStore.save({ name: "new-skill", description: "Desc", instructions: "Body" }), /Not a regular directory ancestor/);
  await assert.rejects(() => linkedStore.delete("ext-skill"), /Not a regular directory ancestor/);
  assert.ok(await fs.readFile(path.join(externalDir, "skills", "ext-skill", "SKILL.md"), "utf8"));

  // Enforces 30-skill scope limit.
  const existingCount = await store.count();
  for (let i = 0; i < SKILL_LIMIT - existingCount; i++) {
    await store.save({ name: `skill-${i}`, description: "Desc", instructions: "Body" });
  }
  await assert.rejects(() => store.save({ name: "skill-overflow", description: "Desc", instructions: "Body" }), /Skill limit reached/);
});

test("SkillStore refuses directory targets before changing files and preserves hidden user files", async (t) => {
  const root = await tempRoot(t);
  const store = new SkillStore(path.join(root, "global"));
  const source = { name: "directory-target", description: "Edit attachments." };
  const saved = await store.save({ ...source, instructions: "v1", files: [{ path: "assets/old.txt", content: "old" }] });
  const before = await fs.readFile(saved.filePath, "utf8");
  const sample = path.join(saved.dir, "assets", "sample"), keep = path.join(sample, ".gitkeep");
  await fs.mkdir(sample);
  await fs.writeFile(keep, "unmanaged");

  await assert.rejects(() => store.save({
    ...source, instructions: "v2", removeFiles: ["assets/old.txt"], files: [{ path: "assets/old.txt/new.txt", content: "new" }],
  }), /cannot be both a file and a parent directory/);
  await assert.rejects(() => store.save({
    ...source, instructions: "v2", removeFiles: ["assets/old.txt"], files: [{ path: "assets/sample", content: "new" }],
  }), /Not a regular memory source/);
  assert.equal(await fs.readFile(saved.filePath, "utf8"), before);
  assert.equal(await fs.readFile(path.join(saved.dir, "assets", "old.txt"), "utf8"), "old");
  await store.delete(source.name);
  await assert.rejects(fs.access(saved.filePath), { code: "ENOENT" });
  assert.equal(await fs.readFile(keep, "utf8"), "unmanaged");
});

test("SkillStore leaves files untouched when aborted during non-Git path preflight", async (t) => {
  const root = await tempRoot(t);
  const store = new SkillStore(path.join(root, "global"));
  const source = { name: "cancel-update", description: "Cancel a pending attachment update." };
  const created = await store.save({
    ...source,
    instructions: "v1",
    files: [{ path: "assets/old.txt", content: "old" }],
  });
  const before = await fs.readFile(created.filePath, "utf8");
  const newFile = path.join(created.dir, "assets", "new.txt");
  const controller = new AbortController();
  const lstat = fs.lstat;
  t.mock.method(fs, "lstat", (file, options) => {
    // The new path is only inspected by the locked write preflight, not by the initial attachment walk.
    if (file === newFile) controller.abort();
    return lstat(file, options);
  });

  await assert.rejects(() => store.save({
    ...source,
    instructions: "v2",
    removeFiles: ["assets/old.txt"],
    files: [{ path: "assets/new.txt", content: "new" }],
  }, { signal: controller.signal }), { name: "AbortError" });
  assert.equal(await fs.readFile(created.filePath, "utf8"), before);
  assert.equal(await fs.readFile(path.join(created.dir, "assets", "old.txt"), "utf8"), "old");
  await assert.rejects(fs.access(newFile), { code: "ENOENT" });
});

test("global skill privacy gate only exempts exact, plain SKILL.md references", async (t) => {
  const candidate = {
    name: "lint-workflow", description: "Run lint checks before committing.",
    files: [
      { path: "references/guide.md", content: "Check exit codes carefully." },
      { path: "scripts/lint.sh", content: "#!/usr/bin/env bash\necho clean\n" },
      { path: "assets/nested/sample", content: "example" },
    ],
  };
  const link = "[helper](scripts/lint.sh)";
  for (const instructions of [
    "Run [helper](scripts/lint.sh) and read `references/guide.md`.",
    'Run [helper](scripts/lint.sh "Check the exit code").',
    "Literal unmatched ``\n\nRun [helper](scripts/lint.sh).",
    "~~~\nNo pathname in this example.\n~~~\nRun [helper](scripts/lint.sh).",
    "<pre>Sample text.</pre>\nRun [helper](scripts/lint.sh).",
  ]) assert.deepEqual(checkGlobalSkillPrivacyGate({ ...candidate, instructions }, PRIVACY_CTX), { allowed: true });

  for (const [label, instructions] of [
    ["mixed repo paths", "Run [helper](scripts/lint.sh) and inspect `src/internal.ts`."],
    ["private link title", "Run [helper](scripts/lint.sh \"inspect src/internal.ts\")."],
    ["single-quoted title", "Run [helper](scripts/lint.sh 'check results')."],
    ["invalid link title", "Run [helper](scripts/lint.sh not a title)."],
    ["path in another link's title", "[news](https://example.test \"Example: [helper](scripts/lint.sh)\")"],
    ["image title with link example", "![Diagram](diagram.png \"See [helper](scripts/lint.sh)\")"],
    ["image target", "![helper](scripts/lint.sh)"],
    ["reference definition", "[example]: https://example.test \"See [helper](scripts/lint.sh)\""],
    ["partial link spanning lines", "[news](https://example.test \"Example:\n[helper](scripts/lint.sh)\n\")"],
    ["bare link suffix", "Plain text ](scripts/lint.sh)"],
    ["escaped label", "\\[helper](scripts/lint.sh)"],
    ["angle-wrapped destination", "Run [helper](<scripts/lint.sh>)."],
    ["unpaired angle bracket", "Run [helper](scripts/lint.sh>)."],
    ["link fragment", "Run [helper](scripts/lint.sh#src/internal.ts)."],
    ["simple fragment", "Run [helper](scripts/lint.sh#example)."],
    ["backtick fragment", "Inspect `scripts/lint.sh# src/internal.ts`."],
    ["unbundled path", "Run [helper](scripts/deploy-prod.sh)."],
    ["nested attachment", "Read [sample](assets/nested/sample)."],
    ["code around link", "Example: `[helper](scripts/lint.sh)`"],
    ["double backtick code", "Example: ``[helper](scripts/lint.sh)``"],
    ["triple backtick code", "Example: ```[helper](scripts/lint.sh)```"],
    ["multiline code", "``[helper](scripts/lint.sh)\n``"],
    ["CRLF in code", "``\r\n[helper](scripts/lint.sh)``"],
    ["multiline code with indented continuation", "Example: ``[helper](scripts/lint.sh)\n    as text``"],
    ["multiline path", "``\nscripts/lint.sh\n``"],
    ["nested delimiters", "`` `[helper](scripts/lint.sh)` ``"],
    ["multiple ticks around a bundle path", "``scripts/lint.sh``"],
    ["spaces around a bundle path", "` scripts/lint.sh `"],
    ["unmatched tick in same paragraph", "Example `\nRun [helper](scripts/lint.sh)."],
    ["escaped tick in same paragraph", "Literal \\`\nRun [helper](scripts/lint.sh)."],
    ["escaped tick and valid link on one line", "Literal \\` and [helper](scripts/lint.sh)."],
    ["lazy quoted code", "> Example: ``[helper](scripts/lint.sh)\nas text``"],
    ["indented code", "# Commands\n    [helper](scripts/lint.sh)"],
    ["tab-indented code", "\t[helper](scripts/lint.sh)"],
    ["mixed indentation", " \t[helper](scripts/lint.sh)"],
    ["after a thematic break", "---\n    [helper](scripts/lint.sh)"],
    ["regular fence", "```sh\n[helper](scripts/lint.sh)\n```"],
    ["quoted fence", "> ```sh\n> [helper](scripts/lint.sh)\n> ```"],
    ["unquoted fence after an open quote", "> ```\n> Example.\n```\n[helper](scripts/lint.sh)\n```"],
    ["list fence", "- item\n  ~~~sh\n  [helper](scripts/lint.sh)\n  ~~~"],
    ["HTML pre block", "<pre class=\"sample\">\n[helper](scripts/lint.sh)\n</pre>"],
    ["HTML comment block", "<!--\n\n[helper](scripts/lint.sh)\n-->"],
    ["HTML comment after a literal closer", "--> <!--\n[helper](scripts/lint.sh)\n-->"],
    ["line with HTML", "<span>Example</span> [helper](scripts/lint.sh)"],
    ["quoted HTML then indented code", "> <!-- example -->\n    [helper](scripts/lint.sh)"],
  ]) {
    await t.test(label, () => assert.equal(checkGlobalSkillPrivacyGate({ ...candidate, instructions }, PRIVACY_CTX).allowed, false));
  }
  for (const file of [
    { path: "scripts/task.sh", content: "cat src/secret-config.ts" },
    { path: "references/example.md", content: `Read ${link} (relative to this attachment).` },
  ]) assert.equal(checkGlobalSkillPrivacyGate({ ...candidate, instructions: `Run ${link}.`, files: [...candidate.files, file] }, PRIVACY_CTX).allowed, false);
});

test("global updates scan kept attachments even for manual-only skills", async (t) => {
  const root = await tempRoot(t);
  const globalStore = new SkillStore(path.join(root, "global"));
  // Preserved old attachment containing private info is caught during global update (even for manual-only!).
  await globalStore.save({
    name: "legacy-skill",
    description: "Clean initial skill.",
    instructions: "Run [helper](scripts/run.sh).\n",
    files: [{ path: "scripts/run.sh", content: "#!/usr/bin/env bash\necho ok\n" }],
  });
  // Simulate pre-existing attachment with originating repo name before a global update from that repo.
  await fs.writeFile(path.join(root, "global", "skills", "legacy-skill", "scripts", "run.sh"), "echo acme-billing-service\n", "utf8");
  await assert.rejects(() => globalStore.save({
    name: "legacy-skill",
    description: "Updated manual-only skill.",
    instructions: "Run [helper](scripts/run.sh).\n",
    disableModelInvocation: true,
  }, { privacyContext: PRIVACY_CTX }), /privacy gate blocked/i);
});
