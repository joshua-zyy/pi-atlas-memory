import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { searchSessionAnchors } from "../../src/store/session-anchor-search.js";

let root = "";
const makeDir = () => (root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-anchor-test-")));
const writeJsonl = (rel: string, events: unknown[]) => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  return file;
};
const msg = (ts: string, text: string, extra: Record<string, unknown> = {}) => ({
  type: "message", timestamp: ts, sessionId: "session-1", cwd: "/work/project", message: { role: "user", content: text }, ...extra,
});

afterEach(() => { if (root) fs.rmSync(root, { recursive: true, force: true }); root = ""; });

describe("searchSessionAnchors", () => {
  it("validates markdown requests and enforces file/line scan caps", () => {
    const sessionsDir = makeDir();
    assert.match(searchSessionAnchors("", { sessionsDir }).message ?? "", /markdown is required/);
    assert.match(searchSessionAnchors("since: 2026-05-15", { sessionsDir }).message ?? "", /Invalid field 'since'/);
    assert.match(searchSessionAnchors("from: 2026-05-15\nfrom: 2026-05-16", { sessionsDir }).message ?? "", /Duplicate field 'from'/);
    assert.match(searchSessionAnchors("limit: 0", { sessionsDir }).message ?? "", /Invalid limit/);
    assert.match(searchSessionAnchors("all:\n- ", { sessionsDir }).message ?? "", /Invalid markdown line|Empty term/);
    assert.match(searchSessionAnchors("limit: 10", { sessionsDir }).message ?? "", /needs at least one constraint/);

    writeJsonl("one.jsonl", [msg("2026-05-15T10:00:00.000Z", "a"), msg("2026-05-15T11:00:00.000Z", "b")]);
    writeJsonl("two.jsonl", [msg("2026-05-15T12:00:00.000Z", "a")]);
    assert.strictEqual(searchSessionAnchors("any:\n- a", { sessionsDir }).ranges.length, 2);
    assert.match(searchSessionAnchors("any:\n- a", { sessionsDir, maxFiles: 1 }).message ?? "", /2 session files exceed/);
    assert.match(searchSessionAnchors("any:\n- a", { sessionsDir, maxLines: 1 }).message ?? "", /scan cap/);
  });

  it("filters by time window (merging contiguous lines & capping limit), cwd, all/any/exclude, and ignores metadata", () => {
    const sessionsDir = makeDir();
    const events = Array.from({ length: 210 }, (_, i) => msg(i % 2 === 0 ? `2026-05-15T12:${String(i % 60).padStart(2, "0")}:00.000Z` : `2026-05-14T12:${String(i % 60).padStart(2, "0")}:00.000Z`, `ev ${i}`));
    writeJsonl("cap.jsonl", events);
    const capped = searchSessionAnchors("from: 2026-05-15\nto: 2026-05-15\nlimit: 200", { sessionsDir });
    assert.strictEqual(capped.ranges.length, 100);
    assert.strictEqual(capped.ranges[0].reason, "time window");

    fs.rmSync(path.join(sessionsDir, "cap.jsonl"));
    const f = writeJsonl("nested/s.jsonl", [
      { type: "session", version: 1, id: "session-real", timestamp: "2026-05-15T09:00:00.000Z", cwd: "/work/project" },
      { type: "message", id: "m1", timestamp: "2026-05-15T10:00:00.000Z", message: { role: "user", content: "Alpha beta keep" } },
      { type: "message", id: "m2", timestamp: "2026-05-15T11:00:00.000Z", message: { role: "user", content: "Contains GAMMA" } },
      msg("2026-05-15T12:00:00.000Z", "alpha secret drop", { cwd: "/other/project" }),
    ]);

    const merged = searchSessionAnchors("from: 2026-05-15\nto: 2026-05-15\ncwd: /work/project", { sessionsDir });
    assert.deepStrictEqual(merged.ranges.map((r) => [r.path, r.startLine, r.endLine, r.sessionId]), [[f, 1, 3, "session-real"]]);
    assert.strictEqual(searchSessionAnchors("any:\n- /work/project", { sessionsDir }).ranges.length, 0);
    assert.strictEqual(searchSessionAnchors("all:\n- alpha beta", { sessionsDir }).ranges[0].startLine, 2);
    assert.strictEqual(searchSessionAnchors("any:\n- gamma\n- delta", { sessionsDir }).ranges[0].startLine, 3);
    assert.strictEqual(searchSessionAnchors("any:\n- alpha\nexclude:\n- secret", { sessionsDir }).ranges.length, 1);
  });

  it("fails with path:line on invalid JSON", () => {
    const sessionsDir = makeDir();
    const bad = path.join(sessionsDir, "bad.jsonl");
    fs.writeFileSync(bad, `${JSON.stringify(msg("2026-05-15T10:00:00.000Z", "ok"))}\n{bad json}\n`);
    const res = searchSessionAnchors("from: 2026-05-15", { sessionsDir });
    assert.strictEqual(res.success, false);
    assert.match(res.message ?? "", new RegExp(`${bad.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:2`));
  });
});
