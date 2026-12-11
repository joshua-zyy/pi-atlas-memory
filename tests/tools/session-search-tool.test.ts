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

function register(db: DatabaseManager) {
  let tool: any;
  registerSessionSearchTool({ registerTool: (def: any) => { tool = def; } } as any, db);
  return tool;
}

describe("registerSessionSearchTool", () => {
  it("registers schema, clamps limit/snippetChars, and bounds oversized/zero-result output", async () => {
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

      const excluded = await tool.execute("9", { query: "huge-needle" }, undefined, undefined, {
        sessionManager: { getSessionId: () => "big" },
      });
      assert.strictEqual(excluded.details.count, 0);
    } finally { db.close(); }
  });

  it("defaults to the current project, supports allProjects/project overrides, handles git subdirs, and redacts secrets", async () => {
    const dir = makeDir();
    const db = new DatabaseManager(path.join(dir, "memory"));
    const curRepo = path.join(dir, "repo-cur");
    const curSub = path.join(curRepo, "packages", "api");
    const otherRepo = path.join(dir, "repo-cur-other");
    fs.mkdirSync(path.join(curRepo, ".git"), { recursive: true });
    fs.mkdirSync(curSub, { recursive: true });
    fs.mkdirSync(otherRepo, { recursive: true });
    try {
      const tool = register(db);
      const apiKey = `sk-proj-${"SyntheticBenchKey998877665544332211"}`;
      const pat = `ghp_${"SyntheticBenchToken112233445566778899"}`;
      const dbUrl = `postgres://admin:${"BenchPass"}${"9876"}@10.88.42.19:5432/prod`;

      indexSession(db, {
        id: "cur-1", project: "repo-cur", cwd: curRepo, startedAt: "2026-07-11T00:00:00.000Z", endedAt: null,
        messages: [
          {
            id: "cur-m1", role: "user",
            content: `Deploy note for current project: OPENAI_API_KEY=${apiKey} PAT=${pat} db=${dbUrl} (use staging-cur).`,
            timestamp: "2026-07-11T00:01:00.000Z",
          },
        ],
      });
      indexSession(db, {
        id: "other-1", project: "repo-cur-other", cwd: otherRepo, startedAt: "2026-07-11T00:00:00.000Z", endedAt: null,
        messages: [
          {
            id: "other-m1", role: "user",
            content: "Foreign secret codename Obsidian Crane on port 17443 in other project.",
            timestamp: "2026-07-11T00:02:00.000Z",
          },
        ],
      });

      // Default scope from a subdirectory of curRepo isolates foreign repo-cur-other.
      const isolated = await tool.execute("s1", { query: "Obsidian Crane" }, undefined, undefined, { cwd: curSub });
      assert.strictEqual(isolated.details.count, 0);
      assert.match(isolated.content[0].text, /current project.*allProjects: true/i);

      // Default scope from curSub finds curRepo root sessions and redacts secrets.
      const own = await tool.execute("s2", { query: "Deploy note staging-cur" }, undefined, undefined, { cwd: curSub });
      assert.strictEqual(own.details.count, 1);
      const text = own.content[0].text;
      assert.ok(text.includes("staging-cur"));
      assert.ok(text.includes("OPENAI_API_KEY=[REDACTED_SECRET]"));
      assert.ok(text.includes("postgres://[REDACTED]"));
      assert.ok(!text.includes(apiKey));
      assert.ok(!text.includes(pat));
      assert.ok(!text.includes("BenchPass9876"));
      assert.ok(!text.includes("10.88.42.19:5432"));

      // Explicit allProjects: true reaches across projects.
      const all = await tool.execute("s3", { query: "Obsidian Crane", allProjects: true }, undefined, undefined, { cwd: curSub });
      assert.strictEqual(all.details.count, 1);
      assert.ok(all.content[0].text.includes("Obsidian Crane"));

      // Explicit project override targets another project directly.
      const explicit = await tool.execute("s4", { query: "Obsidian Crane", project: otherRepo }, undefined, undefined, { cwd: curSub });
      assert.strictEqual(explicit.details.count, 1);

      // Non-project cwd (homedir) searches all projects by default.
      const fromHome = await tool.execute("s5", { query: "Obsidian Crane" }, undefined, undefined, { cwd: os.homedir() });
      assert.strictEqual(fromHome.details.count, 1);
    } finally { db.close(); }
  });
});
