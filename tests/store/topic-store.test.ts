import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { searchTerms, TopicStore } from "../../src/store/topic-store.js";
import { rmTestDir } from "../helpers/cleanup.js";

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-topic-patch-"));
  t.after(() => rmTestDir(root));
  return { root, store: new TopicStore(root) };
}

test("finds separated terms in compact Chinese and mixed-script queries", async t => {
  const { store } = await fixture(t);
  await store.create("ci", "构建 CI 使用 pnpm", "复现命令：pnpm test");
  await store.create("pr-workflow", "开源 issue 认领后再推 PR", "不得提前推送，详见等待规则。");
  await store.create("lint", "PR 格式检查", "检查文件");
  for (const [query, expected] of [["构建命令", "ci"], ["开源项目PR推送规则", "pr-workflow"]]) {
    const matches = await store.search(searchTerms(query));
    assert.equal(matches.sort((a, b) => b.score - a.score)[0]?.slug, expected);
  }
  assert.deepEqual(searchTerms("CI 构建 --frozen-lockfile"), ["ci", "构建", "--frozen-lockfile"]);
  assert.deepEqual(searchTerms("推"), ["推"]);
});

test("patch matches across LF and CRLF without changing other lines or accepting duplicate fragments", async t => {
  const { root, store } = await fixture(t);
  await store.create("ci", "Build rules", "setup\npnpm ci\nkeep this\n");
  const file = path.join(root, "topics", "ci.md");
  await fs.writeFile(file, (await store.read("ci")).replaceAll("\n", "\r\n"));
  await store.patch("ci", "setup\npnpm ci", "setup\npnpm test");
  assert.match(await store.read("ci"), /setup\r\npnpm test\r\nkeep this\r\n$/);
  await store.create("publish", "Publish rules", "check\nbuild\ncheck\nbuild\n");
  await assert.rejects(store.patch("publish", "check\r\nbuild", "release"), /more than once/);
});

test("deleting a missing topic explains how to list existing topics", async t => {
  const { store } = await fixture(t);
  await assert.rejects(store.delete("missing.md"), /Topic not found; use memory_read/);
});
