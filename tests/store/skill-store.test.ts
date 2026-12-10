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
  }, { isGlobal: true, privacyContext: PRIVACY_CTX });
  assert.equal(createdGlobal.status, "created");
  assert.deepEqual(createdGlobal.addedFiles, ["references/checklist.md", "scripts/check.sh"]);

  await globalStore.save({
    name: "wipe-cache",
    description: "Clear local caches safely. Use only when explicitly requested.",
    instructions: "# Wipe Cache\n\nConfirm before removing cache folders.\n",
    disableModelInvocation: true,
  }, { isGlobal: true, privacyContext: PRIVACY_CTX });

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
  }, { isGlobal: true, privacyContext: PRIVACY_CTX });
  assert.equal(updated.status, "updated");
  assert.deepEqual(updated.removedFiles, ["references/checklist.md"]);
  assert.deepEqual(updated.attachments, ["scripts/check.sh"]);

  // Identical re-save is a no-op.
  const noop = await globalStore.save({
    name: "release-flow",
    description: "Run release checks and prepare a clean npm release. Use when cutting a release.",
    instructions: "# Release Flow\n\nRun [checker](scripts/check.sh) before tagging.\n",
  }, { isGlobal: true, privacyContext: PRIVACY_CTX });
  assert.equal(noop.status, "unchanged");

  // Deleting project override causes global skill to reappear cleanly.
  await projectStore.delete("release-flow");
  const discovered3 = discoverScopedSkillPathsSync(dataRoot, projectId);
  const loaded3 = loadSkills({ cwd: root, agentDir: path.join(root, "agent"), skillPaths: discovered3, includeDefaults: false });
  assert.deepEqual(loaded3.diagnostics, []);
  assert.match(loaded3.skills.find((s) => s.name === "release-flow")!.filePath, /global/);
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
  }), /case-colliding/);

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
  await assert.rejects(() => linkedStore.save({ name: "new-skill", description: "Desc", instructions: "Body" }), /Not a regular skill directory ancestor/);
  await assert.rejects(() => linkedStore.delete("ext-skill"), /Not a regular skill directory ancestor/);
  assert.ok(await fs.readFile(path.join(externalDir, "skills", "ext-skill", "SKILL.md"), "utf8"));

  // Replacing a file attachment with a directory attachment (delete old file + add nested file) succeeds cleanly.
  await store.save({
    name: "file-to-dir",
    description: "Replace file with dir.",
    instructions: "v1\n",
    files: [{ path: "assets/sample", content: "old file" }],
  });
  const replaced = await store.save({
    name: "file-to-dir",
    description: "Replace file with dir.",
    instructions: "v2\n",
    removeFiles: ["assets/sample"],
    files: [{ path: "assets/sample/example.txt", content: "new nested" }],
  });
  assert.equal(replaced.status, "updated");
  assert.deepEqual(replaced.attachments, ["assets/sample/example.txt"]);

  // Enforces 30-skill scope limit.
  const existingCount = await store.count();
  for (let i = 0; i < SKILL_LIMIT - existingCount; i++) {
    await store.save({ name: `skill-${i}`, description: "Desc", instructions: "Body" });
  }
  await assert.rejects(() => store.save({ name: "skill-overflow", description: "Desc", instructions: "Body" }), /Skill limit reached/);
});

test("SkillStore only replaces a directory with a file if all its files are removed without history", async (t) => {
  const root = await tempRoot(t);
  const store = new SkillStore(path.join(root, "global"));
  const source = { name: "replace-directory", description: "Replace an attachment directory." };
  const created = await store.save({
    ...source,
    instructions: "v1",
    files: [{ path: "assets/sample/old.txt", content: "old" }],
  });
  const before = await fs.readFile(created.filePath, "utf8");
  const sample = path.join(created.dir, "assets", "sample");
  const keep = path.join(sample, ".gitkeep");
  await fs.writeFile(keep, "unmanaged");

  const update = {
    ...source,
    instructions: "v2",
    removeFiles: ["assets/sample/old.txt"],
    files: [{ path: "assets/sample", content: "new" }],
  };
  await assert.rejects(() => store.save(update), /unmanaged.*\.gitkeep/i);
  assert.equal(await fs.readFile(created.filePath, "utf8"), before);
  assert.equal(await fs.readFile(path.join(sample, "old.txt"), "utf8"), "old");
  assert.equal(await fs.readFile(keep, "utf8"), "unmanaged");

  await fs.unlink(keep);
  const updated = await store.save(update);
  assert.deepEqual(updated.attachments, ["assets/sample"]);
  assert.equal(await fs.readFile(sample, "utf8"), "new");
  assert.equal((await store.read(source.name))?.instructions, "v2\n");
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

test("global skill privacy gate allows proven in-bundle refs while still blocking repo paths, secrets, and legacy leaks", async (t) => {
  const root = await tempRoot(t);
  const globalStore = new SkillStore(path.join(root, "global"), undefined, "global");

  // Clean global skill with proven in-bundle markdown link and inline backtick ref -> allowed.
  const ok = checkGlobalSkillPrivacyGate({
    name: "lint-workflow",
    description: "Run structured lint checks before committing.",
    instructions: "Follow [guide](references/guide.md) and run `scripts/lint.sh`.\n",
    files: [
      { path: "references/guide.md", content: "Check exit codes carefully.\n" },
      { path: "scripts/lint.sh", content: "#!/usr/bin/env bash\necho clean\n" },
    ],
  }, PRIVACY_CTX);
  assert.deepEqual(ok, { allowed: true });

  // Same SKILL.md with BOTH a valid bundle link AND a private repo path -> MUST BE BLOCKED.
  const mixed = checkGlobalSkillPrivacyGate({
    name: "lint-workflow",
    description: "Run structured lint checks before committing.",
    instructions: "Run [helper](scripts/lint.sh) and inspect `src/internal.ts`.\n",
    files: [{ path: "scripts/lint.sh", content: "#!/usr/bin/env bash\necho clean\n" }],
  }, PRIVACY_CTX);
  assert.equal(mixed.allowed, false);

  // Shell command path inside script body referencing repo file -> MUST BE BLOCKED.
  const scriptLeak = checkGlobalSkillPrivacyGate({
    name: "lint-workflow",
    description: "Run structured lint checks before committing.",
    instructions: "Run [helper](scripts/lint.sh).\n",
    files: [{ path: "scripts/lint.sh", content: "#!/usr/bin/env bash\ncat src/secret-config.ts\n" }],
  }, PRIVACY_CTX);
  assert.equal(scriptLeak.allowed, false);

  // Link title containing private repo path must STILL BE BLOCKED even when link target is a bundled file.
  const linkTitleLeak = checkGlobalSkillPrivacyGate({
    name: "lint-workflow",
    description: "Run structured lint checks before committing.",
    instructions: 'Run [helper](scripts/lint.sh "src/internal.ts").\n',
    files: [{ path: "scripts/lint.sh", content: "#!/usr/bin/env bash\necho clean\n" }],
  }, PRIVACY_CTX);
  assert.equal(linkTitleLeak.allowed, false);

  // Fenced code block backtick ref must NOT be exempted as prose Markdown reference.
  const fencedLeak = checkGlobalSkillPrivacyGate({
    name: "lint-workflow",
    description: "Run structured lint checks before committing.",
    instructions: "```sh\n`scripts/lint.sh`\n```\n",
    files: [{ path: "scripts/lint.sh", content: "#!/usr/bin/env bash\necho clean\n" }],
  }, PRIVACY_CTX);
  assert.equal(fencedLeak.allowed, false);

  // Backtick containing `#` + private path or link fragment containing `/` must STILL BE BLOCKED.
  const backtickHashLeak = checkGlobalSkillPrivacyGate({
    name: "lint-workflow",
    description: "Run structured lint checks before committing.",
    instructions: "Inspect `scripts/lint.sh# src/internal.ts`.\n",
    files: [{ path: "scripts/lint.sh", content: "#!/usr/bin/env bash\necho clean\n" }],
  }, PRIVACY_CTX);
  assert.equal(backtickHashLeak.allowed, false);

  const linkFragLeak = checkGlobalSkillPrivacyGate({
    name: "lint-workflow",
    description: "Run structured lint checks before committing.",
    instructions: "Inspect [helper](scripts/lint.sh#src/internal.ts).\n",
    files: [{ path: "scripts/lint.sh", content: "#!/usr/bin/env bash\necho clean\n" }],
  }, PRIVACY_CTX);
  assert.equal(linkFragLeak.allowed, false);

  // Link syntax inside inline code span or blockquoted fence must NOT be exempted.
  const inlineCodeLinkLeak = checkGlobalSkillPrivacyGate({
    name: "lint-workflow",
    description: "Run structured lint checks before committing.",
    instructions: "Example: `[helper](scripts/lint.sh)`.\n",
    files: [{ path: "scripts/lint.sh", content: "#!/usr/bin/env bash\necho clean\n" }],
  }, PRIVACY_CTX);
  assert.equal(inlineCodeLinkLeak.allowed, false);

  for (const [instructions, allowed] of [
    ["Example: ``[helper](scripts/lint.sh)``.\n", false],
    ["``[helper](scripts/lint.sh)\n``\n", false],
    ["Example: ``\r\n[helper](scripts/lint.sh)``.\r\n", false],
    ["Example: ``\nscripts/lint.sh\n``.\n", false],
    ["Unmatched ``\n\nRun [helper](scripts/lint.sh).\n", true],
    ["Unmatched ``\n\nRun [helper](scripts/lint.sh). ``\n", false],
    ["    [helper](scripts/lint.sh)\n", false],
    ["Example: ```[helper](scripts/lint.sh)```.\n", false],
    ["Example: `` `[helper](scripts/lint.sh)` ``.\n", false],
    ["Run `` scripts/lint.sh ``.\n", true],
    ["```scripts/lint.sh```\n", true],
    ["Run ` scripts/lint.sh`.\n", false],
    ["Run ``  scripts/lint.sh  ``.\n", false],
    ["Unmatched `` then run [helper](scripts/lint.sh).\n", false],
  ] as const) {
    await t.test(instructions.trim(), () => {
      const result = checkGlobalSkillPrivacyGate({
        name: "lint-workflow",
        description: "Run structured lint checks before committing.",
        instructions,
        files: [{ path: "scripts/lint.sh", content: "#!/usr/bin/env bash\necho clean\n" }],
      }, PRIVACY_CTX);
      assert.equal(result.allowed, allowed);
    });
  }

  const quotedFenceLeak = checkGlobalSkillPrivacyGate({
    name: "lint-workflow",
    description: "Run structured lint checks before committing.",
    instructions: "> ```sh\n> `scripts/lint.sh`\n> ```\n",
    files: [{ path: "scripts/lint.sh", content: "#!/usr/bin/env bash\necho clean\n" }],
  }, PRIVACY_CTX);
  assert.equal(quotedFenceLeak.allowed, false);

  const indentedContinuationCodeLeak = checkGlobalSkillPrivacyGate({
    name: "lint-workflow",
    description: "Run structured lint checks before committing.",
    instructions: "Example: ``[helper](scripts/lint.sh)\n    as plain text``.\n",
    files: [{ path: "scripts/lint.sh", content: "#!/usr/bin/env bash\necho clean\n" }],
  }, PRIVACY_CTX);
  assert.equal(indentedContinuationCodeLeak.allowed, false);

  const headingThenIndentedCodeLeak = checkGlobalSkillPrivacyGate({
    name: "lint-workflow",
    description: "Run structured lint checks before committing.",
    instructions: "# Commands\n    [helper](scripts/lint.sh)\n",
    files: [{ path: "scripts/lint.sh", content: "#!/usr/bin/env bash\necho clean\n" }],
  }, PRIVACY_CTX);
  assert.equal(headingThenIndentedCodeLeak.allowed, false);

  const lazyQuoteCodeLeak = checkGlobalSkillPrivacyGate({
    name: "lint-workflow",
    description: "Run structured lint checks before committing.",
    instructions: "> Example: ``[helper](scripts/lint.sh)\nas plain text``.\n",
    files: [{ path: "scripts/lint.sh", content: "#!/usr/bin/env bash\necho clean\n" }],
  }, PRIVACY_CTX);
  assert.equal(lazyQuoteCodeLeak.allowed, false);

  const quotedHtmlThenIndentedCodeLeak = checkGlobalSkillPrivacyGate({
    name: "lint-workflow",
    description: "Run structured lint checks before committing.",
    instructions: "> <!-- example -->\n    [helper](scripts/lint.sh)\n",
    files: [{ path: "scripts/lint.sh", content: "#!/usr/bin/env bash\necho clean\n" }],
  }, PRIVACY_CTX);
  assert.equal(quotedHtmlThenIndentedCodeLeak.allowed, false);

  const unclosedHeadingBacktickLeak = checkGlobalSkillPrivacyGate({
    name: "lint-workflow",
    description: "Run structured lint checks before committing.",
    instructions: "# Example `\nThen `[helper](scripts/lint.sh)`.\n",
    files: [{ path: "scripts/lint.sh", content: "#!/usr/bin/env bash\necho clean\n" }],
  }, PRIVACY_CTX);
  assert.equal(unclosedHeadingBacktickLeak.allowed, false);

  const preBlockLeak = checkGlobalSkillPrivacyGate({
    name: "lint-workflow",
    description: "Run structured lint checks before committing.",
    instructions: "<pre>\n[helper](scripts/lint.sh)\n</pre>\n",
    files: [{ path: "scripts/lint.sh", content: "#!/usr/bin/env bash\necho clean\n" }],
  }, PRIVACY_CTX);
  assert.equal(preBlockLeak.allowed, false);

  const listFenceLeak = checkGlobalSkillPrivacyGate({
    name: "lint-workflow",
    description: "Run structured lint checks before committing.",
    instructions: "- item\n  ```sh\n  [helper](scripts/lint.sh)\n  ```\n",
    files: [{ path: "scripts/lint.sh", content: "#!/usr/bin/env bash\necho clean\n" }],
  }, PRIVACY_CTX);
  assert.equal(listFenceLeak.allowed, false);

  const bareParenLeak = checkGlobalSkillPrivacyGate({
    name: "lint-workflow",
    description: "Run structured lint checks before committing.",
    instructions: "Plain text ](scripts/lint.sh)\n",
    files: [{ path: "scripts/lint.sh", content: "#!/usr/bin/env bash\necho clean\n" }],
  }, PRIVACY_CTX);
  assert.equal(bareParenLeak.allowed, false);

  const escapedBracketLeak = checkGlobalSkillPrivacyGate({
    name: "lint-workflow",
    description: "Run structured lint checks before committing.",
    instructions: "Plain text \\[helper](scripts/lint.sh)\n",
    files: [{ path: "scripts/lint.sh", content: "#!/usr/bin/env bash\necho clean\n" }],
  }, PRIVACY_CTX);
  assert.equal(escapedBracketLeak.allowed, false);

  const invalidLinkTailLeak = checkGlobalSkillPrivacyGate({
    name: "lint-workflow",
    description: "Run structured lint checks before committing.",
    instructions: "Run [helper](scripts/lint.sh not a title).\n",
    files: [{ path: "scripts/lint.sh", content: "#!/usr/bin/env bash\necho clean\n" }],
  }, PRIVACY_CTX);
  assert.equal(invalidLinkTailLeak.allowed, false);

  const unpairedAngleLeak = checkGlobalSkillPrivacyGate({
    name: "lint-workflow",
    description: "Run structured lint checks before committing.",
    instructions: "Run [helper](scripts/lint.sh>).\n",
    files: [{ path: "scripts/lint.sh", content: "#!/usr/bin/env bash\necho clean\n" }],
  }, PRIVACY_CTX);
  assert.equal(unpairedAngleLeak.allowed, false);

  const imageTitleLinkLeak = checkGlobalSkillPrivacyGate({
    name: "lint-workflow",
    description: "Run structured lint checks before committing.",
    instructions: '![Diagram](diagram.png "See [a](scripts/lint.sh) and [b](scripts/lint.sh)")\n',
    files: [{ path: "scripts/lint.sh", content: "#!/usr/bin/env bash\necho clean\n" }],
  }, PRIVACY_CTX);
  assert.equal(imageTitleLinkLeak.allowed, false);

  const refAttachmentRootPathLeak = checkGlobalSkillPrivacyGate({
    name: "lint-workflow",
    description: "Run structured lint checks before committing.",
    instructions: "Read [guide](references/guide.md).\n",
    files: [
      { path: "references/guide.md", content: "See [helper](scripts/lint.sh) which does not exist under references/.\n" },
      { path: "scripts/lint.sh", content: "#!/usr/bin/env bash\necho clean\n" },
    ],
  }, PRIVACY_CTX);
  assert.equal(refAttachmentRootPathLeak.allowed, false);

  const thematicThenIndentedCodeLeak = checkGlobalSkillPrivacyGate({
    name: "lint-workflow",
    description: "Run structured lint checks before committing.",
    instructions: "---\n    [helper](scripts/lint.sh)\n",
    files: [{ path: "scripts/lint.sh", content: "#!/usr/bin/env bash\necho clean\n" }],
  }, PRIVACY_CTX);
  assert.equal(thematicThenIndentedCodeLeak.allowed, false);

  // Reference to a non-existent scripts/ file (not in bundle!) -> MUST BE BLOCKED.
  const unbundledRef = checkGlobalSkillPrivacyGate({
    name: "lint-workflow",
    description: "Run structured lint checks before committing.",
    instructions: "Run [repo script](scripts/deploy-prod.sh).\n",
    files: [],
  }, PRIVACY_CTX);
  assert.equal(unbundledRef.allowed, false);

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
  }, { isGlobal: true, privacyContext: PRIVACY_CTX }), /privacy gate blocked/i);
});
