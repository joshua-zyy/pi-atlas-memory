import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerSessionSearchTool } from "../../src/tools/session-search-tool.js";
import { DatabaseManager } from "../../src/store/db.js";
import { indexSession } from "../../src/store/session-indexer.js";

let root = "";
const makeDir = () => (root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-tool-test-")));
afterEach(() => { if (root) fs.rmSync(root, { recursive: true, force: true }); root = ""; });

function register(db: DatabaseManager, config?: { variant: "legacy" | "anchors" }, sessionsDir?: string) {
  let tool: any;
  registerSessionSearchTool({ registerTool: (def: any) => { tool = def; } } as any, db, config, { sessionsDir });
  return tool;
}

describe("registerSessionSearchTool", () => {
  it("registers legacy schema, clamps limit/snippetChars, and bounds oversized/zero-result output", async () => {
    const db = new DatabaseManager(makeDir());
    try {
      const tool = register(db);
      const schema = JSON.stringify(tool.parameters);
      assert.strictEqual(tool.name, "session_search");
      assert.match(schema, /query.*"minimum":1.*"maximum":20/s);
      assert.doesNotMatch(schema, /markdown/);

      // Seed 20 large messages + 1 pre-cap 6MB row to verify snippet & 50KiB output caps.
      indexSession(db, {
        id: "s1", project: "p", cwd: "/p", startedAt: "2026-07-11T00:00:00.000Z", endedAt: null,
        messages: Array.from({ length: 20 }, (_, i) => ({
          id: `m-${i}`, role: "assistant", content: `needle ${i} ${"x".repeat(4_500)}`,
          timestamp: `2026-07-11T00:${String(i).padStart(2, "0")}:00.000Z`,
        })),
      });
      const rawDb = db.getDb();
      rawDb.prepare("INSERT INTO sessions (id, project, cwd, started_at, ended_at, message_count) VALUES (?, ?, ?, ?, ?, ?)").run("big", "p", "/p", "2026-07-11T01:00:00.000Z", null, 1);
      rawDb.prepare("INSERT INTO messages (id, session_id, role, content, timestamp, tool_calls) VALUES (?, ?, ?, ?, ?, ?)").run("big-1", "big", "assistant", `huge-needle ${"y".repeat(6_000_000)}`, "2026-07-11T01:00:00.000Z", null);

      assert.strictEqual((await tool.execute("1", { query: "needle", limit: -1 })).details.count, 1);
      assert.strictEqual((await tool.execute("2", { query: "needle", limit: 2.9 })).details.count, 2);
      assert.strictEqual((await tool.execute("3", { query: "needle", snippetChars: NaN })).details.snippetChars, 1_200);
      assert.strictEqual((await tool.execute("4", { query: "needle", snippetChars: Infinity })).details.snippetChars, 1_200);
      assert.strictEqual((await tool.execute("5", { query: "needle", snippetChars: 999_999 })).details.snippetChars, 4_000);

      const big = await tool.execute("6", { query: "huge-needle" });
      assert.strictEqual(big.details.truncatedCount, 1);
      assert.strictEqual("output" in big.details, false);
      assert.ok(big.content[0].text.length < 3_000);

      const ceiling = await tool.execute("7", { query: "needle", limit: 20, snippetChars: 4_000 });
      assert.strictEqual(ceiling.details.outputTruncated, true);
      assert.ok(ceiling.content[0].text.length <= 50 * 1024);

      const none = await tool.execute("8", { query: `missing-${"z".repeat(20_000)}` });
      assert.strictEqual(none.details.count, 0);
      assert.ok(none.content[0].text.length < 200);
    } finally { db.close(); }
  });

  it("registers and executes the anchor markdown-only schema when configured", async () => {
    const sessionsDir = makeDir();
    const file = path.join(sessionsDir, "s.jsonl");
    fs.writeFileSync(file, `${JSON.stringify({ type: "message", timestamp: "2026-05-15T10:00:00.000Z", sessionId: "s1", cwd: "/work/p", message: { role: "user", content: "needle" } })}\n`);

    const tool = register({} as any, { variant: "anchors" }, sessionsDir);
    const schema = JSON.stringify(tool.parameters);
    assert.match(schema, /markdown/);
    assert.doesNotMatch(schema, /query/);
    assert.match(tool.description, /all terms must match.*any requires at least one listed term.*exclude removes matching ranges/s);
    assert.match(tool.promptGuidelines.join("\n"), /Use all for required terms/);

    assert.strictEqual((await tool.execute("1", { markdown: "" })).details.success, false);
    const res = await tool.execute("2", { markdown: "any:\n- needle" });
    assert.strictEqual(res.details.success, true);
    assert.deepStrictEqual(res.details.ranges.map((r: any) => [r.path, r.startLine, r.endLine]), [[file, 1, 1]]);
    assert.match(res.content[0].text, /count: 1/);
  });
});
