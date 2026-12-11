import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseManager } from '../../src/store/db.js';
import {
  indexSession, indexAllSessions, indexChangedSessions, indexCurrentSession, indexLiveSession,
  parseSessionManagerSnapshot, needsBackfill, touchBackfillTimestamp, upsertSessionFileMetadata,
  truncateMessageContent, LAST_SESSION_BACKFILL_KEY,
} from '../../src/store/session-indexer.js';
import { searchSessions } from '../../src/store/session-search.js';
import type { ParsedSession } from '../../src/store/session-parser.js';

describe('session-indexer', () => {
  let tmpDir: string;
  let dbManager: DatabaseManager;
  beforeEach(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'indexer-test-')); dbManager = new DatabaseManager(tmpDir); });
  afterEach(() => { dbManager.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

  const makeSession = (overrides: Partial<ParsedSession> = {}): ParsedSession => ({
    id: 'session-1', project: 'test-project', cwd: '/Users/test/test-project', startedAt: '2026-05-03T00:00:00Z', endedAt: null,
    messages: [
      { id: 'msg-1', role: 'user', content: 'How do I configure TypeScript?', timestamp: '2026-05-03T00:01:00Z' },
      { id: 'msg-2', role: 'assistant', content: 'Create a tsconfig.json file.', timestamp: '2026-05-03T00:01:30Z', toolCalls: ['read', 'write'] },
    ],
    ...overrides,
  });

  function writeJsonl(root: string, rel: string, id: string, texts: string[], mtimeMs?: number): string {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lines = [
      JSON.stringify({ type: 'session', id, timestamp: '2026-05-03T00:00:00Z', cwd: `/work/${id}` }),
      ...texts.map((text, i) => JSON.stringify({ type: 'message', id: `${id}-m${i}`, parentId: null, timestamp: `2026-05-03T00:0${i + 1}:00Z`, message: { role: 'user', content: [{ type: 'text', text }] } })),
    ];
    fs.writeFileSync(file, lines.join('\n') + '\n');
    if (mtimeMs !== undefined) { const t = new Date(mtimeMs); fs.utimesSync(file, t, t); }
    return file;
  }

  it('indexSession indexes idempotently, stores tool_calls, appends new messages, caps huge text, and handles empty sessions', () => {
    const res = indexSession(dbManager, makeSession());
    assert.strictEqual(res.messagesIndexed, 2);
    assert.strictEqual(res.skipped, false);
    const tc = dbManager.getDb().prepare("SELECT tool_calls FROM messages WHERE id = 'msg-2'").get() as { tool_calls: string };
    assert.deepStrictEqual(JSON.parse(tc.tool_calls), ['read', 'write']);

    assert.strictEqual(indexSession(dbManager, makeSession()).skipped, true);
    const resumed = indexSession(dbManager, makeSession({ messages: [...makeSession().messages, { id: 'msg-3', role: 'user', content: 'Follow-up', timestamp: '2026-05-03T00:02:00Z' }] }));
    assert.strictEqual(resumed.messagesIndexed, 1);
    assert.strictEqual(resumed.skipped, false);

    const long = `START-${'x'.repeat(200_000)}-END`;
    const capped = truncateMessageContent(long);
    assert.ok(capped.length <= 100 * 1024 && capped.startsWith('START-') && capped.endsWith('-END'));
    assert.strictEqual(indexSession(dbManager, makeSession({ id: 'empty', messages: [] })).messagesIndexed, 0);
  });

  it('preserves forked sessions that reuse identical message IDs across sessions and migrates legacy single-PK databases', () => {
    // Build a legacy single-column PK sessions.db first to verify automatic in-place migration.
    const legacyDir = path.join(tmpDir, 'legacy-pk');
    fs.mkdirSync(legacyDir, { recursive: true });
    const legacyMgr = new DatabaseManager(legacyDir);
    const db = legacyMgr.getDb();
    db.exec(`
      DROP TRIGGER IF EXISTS messages_ai;
      DROP TRIGGER IF EXISTS messages_ad;
      DROP TRIGGER IF EXISTS messages_au;
      DROP TABLE IF EXISTS message_fts;
      DROP TABLE IF EXISTS messages;
      CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), role TEXT NOT NULL, content TEXT NOT NULL, timestamp TEXT NOT NULL, tool_calls TEXT);
      INSERT INTO sessions (id, project, cwd, started_at, ended_at, message_count) VALUES ('orig', 'app', '/work/app', '2026-05-03T00:00:00Z', NULL, 1);
      INSERT INTO messages (id, session_id, role, content, timestamp, tool_calls) VALUES ('a1b2c3d4', 'orig', 'user', 'Deploy checklist alpha', '2026-05-03T00:01:00Z', NULL);
    `);
    legacyMgr.close();

    const upgraded = new DatabaseManager(legacyDir);
    try {
      const forkRes = indexSession(upgraded, makeSession({
        id: 'forked',
        project: 'app',
        cwd: '/work/app',
        messages: [{ id: 'a1b2c3d4', role: 'user', content: 'Deploy checklist beta', timestamp: '2026-05-03T00:02:00Z' }],
      }));
      assert.strictEqual(forkRes.messagesIndexed, 1);
      const hits = searchSessions(upgraded, 'Deploy checklist');
      assert.strictEqual(hits.length, 2);
      assert.deepStrictEqual(hits.map((h) => h.sessionId).sort(), ['forked', 'orig']);
    } finally {
      upgraded.close();
    }
  });

  it('indexAllSessions indexes JSONL, skips artifacts, and reports corrupt session files', () => {
    assert.strictEqual(indexAllSessions(dbManager, path.join(tmpDir, 'missing')).sessionsProcessed, 0);
    const dir = path.join(tmpDir, 'sessions');
    fs.mkdirSync(dir);
    assert.strictEqual(indexAllSessions(dbManager, dir).sessionsProcessed, 0);

    const now = Date.now();
    writeJsonl(dir, 'proj-a/s1.jsonl', 's1', ['hi'], now);
    fs.writeFileSync(path.join(dir, 'proj-a/artifact.jsonl'), JSON.stringify({ type: 'transcript' }) + '\n');
    fs.writeFileSync(path.join(dir, 'proj-a/corrupt.jsonl'), JSON.stringify({ type: 'session' }) + '\n');

    const res = indexAllSessions(dbManager, dir);
    assert.strictEqual(res.sessionsIndexed, 1);
    assert.strictEqual(res.nonSessionSkipped, 1);
    assert.strictEqual(res.errors.length, 1);
    assert.strictEqual(indexAllSessions(dbManager, dir).sessionsSkipped, 1);
  });

  it('indexChangedSessions skips unchanged files, prioritizes newest under cap, and ignores artifacts', () => {
    const dir = path.join(tmpDir, 'changed');
    const now = Date.now();
    const f1 = writeJsonl(dir, 'p/a.jsonl', 'a', ['one'], now - 3_000);
    writeJsonl(dir, 'p/b.jsonl', 'b', ['two'], now - 1_000);
    fs.writeFileSync(path.join(dir, 'p/art.jsonl'), JSON.stringify({ type: 'artifact' }) + '\n');

    const first = indexChangedSessions(dbManager, dir, { maxFilesToIndex: 1 });
    assert.strictEqual(first.sessionsIndexed, 1);
    assert.strictEqual(first.reachedLimit, true);
    assert.strictEqual(first.nonSessionSkipped, 1);
    assert.ok(dbManager.getDb().prepare("SELECT id FROM sessions WHERE id = 'b'").get());

    const second = indexChangedSessions(dbManager, dir, { maxFilesToIndex: 10 });
    assert.strictEqual(second.sessionsIndexed, 1);
    assert.strictEqual(second.sessionsSkipped, 1);

    const unchanged = indexChangedSessions(dbManager, dir);
    assert.strictEqual(unchanged.sessionsProcessed, 0);
    assert.strictEqual(unchanged.sessionsSkipped, 2);

    // Appending to f1 triggers incremental re-index.
    fs.appendFileSync(f1, JSON.stringify({ type: 'message', id: 'a-m9', parentId: null, timestamp: '2026-05-03T00:09:00Z', message: { role: 'user', content: [{ type: 'text', text: 'appended' }] } }) + '\n');
    const third = indexChangedSessions(dbManager, dir);
    assert.strictEqual(third.messagesIndexed, 1);
  });

  it('parseSessionManagerSnapshot, indexCurrentSession, and indexLiveSession handle live sessions and reject ephemeral ones', () => {
    const sm = {
      getHeader: () => ({ id: 'live-1', timestamp: '2026-05-03T00:00:00Z', cwd: '/work/app' }),
      getEntries: () => [
        { type: 'message', id: 'm1', timestamp: '2026-05-03T00:01:00Z', message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } },
        { type: 'message', id: 'm2', timestamp: '2026-05-03T00:02:00Z', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }, { type: 'tool_result', content: 'huge' }, { type: 'toolCall', name: 'bash' }] } },
      ],
    };
    const parsed = parseSessionManagerSnapshot(sm);
    assert.ok(parsed && parsed.messages.length === 2 && parsed.messages[1].content === 'done');
    assert.deepStrictEqual(parsed.messages[1].toolCalls, ['bash']);
    assert.strictEqual(indexCurrentSession(dbManager, sm)?.messagesIndexed, 2);
    assert.strictEqual(indexCurrentSession(dbManager, sm)?.skipped, true);

    assert.strictEqual(indexLiveSession(dbManager, { ...sm, getSessionFile: () => undefined }), null);
    const file = writeJsonl(path.join(tmpDir, 'live'), 's.jsonl', 'live-file', ['from-disk']);
    const liveRes = indexLiveSession(dbManager, { ...sm, getSessionFile: () => file });
    assert.strictEqual(liveRes?.sessionId, 'live-file');
  });

  it('needsBackfill checks metadata, artifacts, and 24h timestamp', () => {
    const dir = path.join(tmpDir, 'bf');
    const now = new Date();
    const f1 = writeJsonl(dir, 'p/s1.jsonl', 's1', ['hi'], now.getTime());
    fs.writeFileSync(path.join(dir, 'p/art.jsonl'), JSON.stringify({ type: 'artifact' }) + '\n');

    assert.strictEqual(needsBackfill(dbManager, dir, now), true);
    indexAllSessions(dbManager, dir);
    touchBackfillTimestamp(dbManager, now);
    assert.strictEqual(needsBackfill(dbManager, dir, now), false);

    // Stale >24h timestamp triggers backfill again.
    assert.strictEqual(needsBackfill(dbManager, dir, new Date(now.getTime() + 25 * 3_600_000)), true);

    // Mutating file size/mtime triggers backfill even with fresh timestamp.
    fs.appendFileSync(f1, '\n');
    assert.strictEqual(needsBackfill(dbManager, dir, now), true);
    upsertSessionFileMetadata(dbManager, f1, 's1');
    assert.strictEqual(needsBackfill(dbManager, dir, now), false);
    assert.ok(dbManager.getDb().prepare('SELECT value FROM extension_metadata WHERE key = ?').get(LAST_SESSION_BACKFILL_KEY));
  });
});
