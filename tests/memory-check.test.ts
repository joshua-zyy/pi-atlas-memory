import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { checkMemory, registerMemoryCheckCommand } from "../src/handlers/memory-check.js";
import { projectId } from "../src/project.js";
import { git } from "../src/store/local-git.js";
import { TopicStore } from "../src/store/topic-store.js";
import { dreamFixture } from "./helpers/dream-fixtures.js";

const repoGit = (cwd: string, ...args: string[]) => git(args, { cwd, isolated: true });

test("memory-check reports only scoped literal references and leaves files untouched", async t => {
  const f = await dreamFixture(t);
  await repoGit(f.cwd, "init", "--quiet");
  await fs.mkdir(path.join(f.cwd, "src"));
  await fs.writeFile(path.join(f.cwd, "src", "present.ts"), "export {};\n");
  await fs.writeFile(path.join(f.cwd, ".gitignore"), "/docs/private.md\n");
  await fs.writeFile(path.join(f.cwd, "package.json"), JSON.stringify({ scripts: { check: "echo check" } }));
  const dir = path.join(f.dataRoot, "projects", projectId(f.cwd)!);
  const store = new TopicStore(dir);
  await store.create("build", "Build steps", [
    "`src/present.ts` `docs/missing.md` `./lost.config` `docs/private.md` `npm run check` `npm run missing`",
    "`dist/output.js` `coverage/report.html` `packages/web/node_modules/example.js` `src/generated/build/output.js`",
    "`https://example.test/notes.md` `@scope/pkg/file.js` `@/lib/file.ts` `/api/users.json` `src/file.ts:42`",
    "`src/<name>.ts` `src/$FILE.ts` `src/*.ts` `../src/outside.ts` `D:/src/local.ts` `C:\\src\\local.ts`",
    "`pnpm build` `yarn check` `npm run --workspace web build` `npm --prefix packages/web run build`",
    "`npm run build --filter web` `cd packages/web && npm run build` [not inline](src/also-missing.ts)",
    "```sh", "`src/example-only.ts` `npm run example`", "```", "    `src/indented.ts`",
  ].join("\n"));
  const global = new TopicStore(path.join(f.dataRoot, "global"));
  await global.create("hidden", "Global", "`docs/not-this-scope.md`");
  const index = path.join(dir, "MEMORY.md");
  await fs.writeFile(index, "deliberately outdated generated index\n");
  const before = await fs.readFile(index);
  const filesBefore = await fs.readdir(f.dataRoot, { recursive: true });
  let handler!: Parameters<ExtensionAPI["registerCommand"]>[1]["handler"];
  const notifications: string[] = [];
  registerMemoryCheckCommand({ registerCommand: (_name, command) => { handler = command.handler; } },
    cwd => projectId(cwd) === projectId(f.cwd) ? { store } : undefined);
  await handler("", { cwd: path.join(f.cwd, "src"), ui: { notify: (text: string) => notifications.push(text) } } as unknown as ExtensionCommandContext);
  assert.deepEqual(notifications[0].split("\n"), [
    "build.md: docs/missing.md — not found in the current checkout",
    "build.md: ./lost.config — not found in the current checkout",
    "build.md: npm run missing — not found in the current checkout",
  ]);
  assert.deepEqual(await fs.readFile(index), before);
  assert.deepEqual(await fs.readdir(f.dataRoot, { recursive: true }), filesBefore);
  await assert.rejects(fs.access(path.join(f.cwd, ".git", "index")), { code: "ENOENT" });
});

test("linked worktrees share topics but check their own files; sparse paths and submodules are skipped", async t => {
  const f = await dreamFixture(t);
  const linked = path.join(f.root, "linked");
  await repoGit(f.cwd, "init", "--quiet");
  await fs.mkdir(path.join(f.cwd, "src"));
  await fs.writeFile(path.join(f.cwd, "src", "only-in-main.ts"), "export {};\n");
  await fs.writeFile(path.join(f.cwd, "src", "sparse.ts"), "export {};\n");
  await fs.writeFile(path.join(f.cwd, ".gitmodules"), '[submodule "vendor"]\n\tpath = vendor/tool\n\turl = ../tool\n');
  await repoGit(f.cwd, "add", "--", "src", ".gitmodules");
  await repoGit(f.cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
  await repoGit(f.cwd, "worktree", "add", "--detach", linked);
  await fs.unlink(path.join(linked, "src", "only-in-main.ts"));
  await repoGit(linked, "update-index", "--skip-worktree", "src/sparse.ts");
  await fs.unlink(path.join(linked, "src", "sparse.ts"));
  assert.equal(projectId(linked), projectId(f.cwd));
  const store = new TopicStore(path.join(f.dataRoot, "projects", projectId(f.cwd)!));
  await store.create("files", "Files", "`src/only-in-main.ts` `src/sparse.ts` `./vendor/tool/src/example.ts`");
  assert.deepEqual(await checkMemory(f.cwd, store), []);
  let handler!: Parameters<ExtensionAPI["registerCommand"]>[1]["handler"];
  const result: string[] = [];
  registerMemoryCheckCommand({ registerCommand: (_name, command) => { handler = command.handler; } },
    cwd => projectId(cwd) === projectId(f.cwd) ? { store } : undefined);
  await handler("", { cwd: path.join(linked, "src"), ui: { notify: (text: string) => result.push(text) } } as unknown as ExtensionCommandContext);
  assert.deepEqual(result, ["files.md: src/only-in-main.ts — not found in the current checkout"]);
});

test("monorepo references without a clear package or root remain unknown", async t => {
  const f = await dreamFixture(t);
  await repoGit(f.cwd, "init", "--quiet");
  const store = new TopicStore(path.join(f.dataRoot, "project"));
  await fs.mkdir(path.join(f.cwd, "packages", "web"), { recursive: true });
  await fs.writeFile(path.join(f.cwd, "package.json"), JSON.stringify({ workspaces: ["packages/*"], scripts: { check: "echo check" } }));
  await fs.writeFile(path.join(f.cwd, "packages", "web", "package.json"), JSON.stringify({ scripts: { build: "echo build" } }));
  await store.create("workspace", "Workspace", "`npm run build` `src/component.ts` `packages/web/package.json` `packages/web/src/missing.ts` `./docs/explicit.md`");
  assert.deepEqual(await checkMemory(f.cwd, store), [
    "workspace.md: packages/web/src/missing.ts — not found in the current checkout",
    "workspace.md: ./docs/explicit.md — not found in the current checkout",
  ]);
});
