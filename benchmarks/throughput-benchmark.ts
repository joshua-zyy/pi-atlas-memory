import assert from "node:assert/strict";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { projectId } from "../src/project.js";
import { DatabaseManager } from "../src/store/db.js";
import { collectDreamBatch } from "../src/store/dream-collector.js";
import { indexAllSessions } from "../src/store/session-indexer.js";
import { searchSessions } from "../src/store/session-search.js";
import { NOW, initFixtureRepo, writeSyntheticSession } from "./governance-run.js";

export async function runTrackAThroughput(root: string) {
  const repoDir = path.join(root, "throughput-repo");
  const sessionsDir = path.join(root, "throughput-sessions");
  const dataRoot = path.join(root, "throughput-data");
  await initFixtureRepo(repoDir);
  const project = projectId(repoDir)!;
  const count = 200;

  for (let i = 0; i < count; i++) {
    await writeSyntheticSession(sessionsDir, repoDir, `perf-sess-${String(i).padStart(3, "0")}`, [
      { role: "user", text: `Session ${i}: debugging TypeScript strict build and SQLite FTS5 ranking latency.` },
      { role: "assistant", text: `Session ${i} confirmed: cache prepared statements and batch inserts inside a single transaction.` },
    ], NOW - (count - i) * 60_000);
  }

  const db = new DatabaseManager(dataRoot);
  let indexMs: number, sessionSearchMs: number;
  let counts: { sessionCount: number; messageCount: number; fullyIndexedSessions: number };
  try {
    const t0 = performance.now();
    const indexed = indexAllSessions(db, sessionsDir);
    indexMs = performance.now() - t0;

    const t1 = performance.now();
    searchSessions(db, "FTS5 ranking transaction", { limit: 5 });
    sessionSearchMs = performance.now() - t1;

    assert.equal(indexed.errors.length, 0, indexed.errors.join("\n"));
    counts = db.getDb().prepare(`SELECT
      (SELECT COUNT(*) FROM sessions) AS sessionCount,
      (SELECT COUNT(*) FROM messages) AS messageCount,
      (SELECT COUNT(*) FROM (SELECT session_id FROM messages GROUP BY session_id HAVING COUNT(*) = 2)) AS fullyIndexedSessions`).get();
    assert.deepEqual(counts, { sessionCount: count, messageCount: count * 2, fullyIndexedSessions: count },
      "Track A3 must index both messages of every fixture session before reporting timings.");
  } finally {
    db.close();
  }

  const t2 = performance.now();
  await collectDreamBatch({
    sessionsDir,
    target: { scope: "project", cwd: repoDir, project, dir: path.join(dataRoot, "projects", project) },
    currentSessionId: "active-session", instructions: "Benchmark collector", now: NOW,
    includeStanding: false, asyncGit: true, countTarget: 5,
  });
  return {
    ...counts,
    indexMs: Number(indexMs.toFixed(1)),
    sessionSearchMs: Number(sessionSearchMs.toFixed(2)),
    dreamCollectMs: Number((performance.now() - t2).toFixed(1)),
  };
}
