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
import type { ParsedSession } from '../../src/store/session-parser.js';

const DAY_MS = 86_400_000;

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

  it('indexAllSessions indexes JSONL, skips artifacts/expired/excluded dirs, and reports corrupt session files', () => {
    assert.strictEqual(indexAllSessions(dbManager, path.join(tmpDir, 'missing')).sessionsProcessed, 0);
    const dir = path.join(tmpDir, 'sessions');
    fs.mkdirSync(dir);
    assert.strictEqual(indexAllSessions(dbManager, dir).sessionsProcessed, 0);

    const now = Date.now();
    writeJsonl(dir, 'proj-a/s1.jsonl', 's1', ['hi'], now);
    writeJsonl(dir, 'proj-a/old.jsonl', 'old', ['expired'], now - 10 * DAY_MS);
    writeJsonl(dir, 'drop/s2.jsonl', 's2', ['excluded'], now);
    fs.writeFileSync(path.join(dir, 'proj-a/artifact.jsonl'), JSON.stringify({ type: 'transcript' }) + '\n');
    fs.writeFileSync(path.join(dir, 'proj-a/corrupt.jsonl'), JSON.stringify({ type: 'session' }) + '\n');

    const res = indexAllSessions(dbManager, dir, undefined, now - 5 * DAY_MS, ['drop']);
    assert.strictEqual(res.sessionsIndexed, 1);
    assert.strictEqual(res.expiredSkipped, 1);
    assert.strictEqual(res.nonSessionSkipped, 1);
    assert.strictEqual(res.errors.length, 1);
    assert.strictEqual(indexAllSessions(dbManager, dir, undefined, now - 5 * DAY_MS, ['drop']).sessionsSkipped, 1);
  });

  it('indexChangedSessions skips unchanged files, prioritizes newest under cap, ignores artifacts/excluded/expired', () => {
    const dir = path.join(tmpDir, 'changed');
    const now = Date.now();
    const f1 = writeJsonl(dir, 'p/a.jsonl', 'a', ['one'], now - 3_000);
    writeJsonl(dir, 'p/b.jsonl', 'b', ['two'], now - 1_000);
    writeJsonl(dir, 'p/old.jsonl', 'old', ['three'], now - 10 * DAY_MS);
    writeJsonl(dir, 'skip/c.jsonl', 'c', ['four'], now);
    fs.writeFileSync(path.join(dir, 'p/art.jsonl'), JSON.stringify({ type: 'artifact' }) + '\n');

    const first = indexChangedSessions(dbManager, dir, { maxFilesToIndex: 1, retentionCutoffMs: now - 5 * DAY_MS, excludeDirs: ['skip'] });
    assert.strictEqual(first.sessionsIndexed, 1);
    assert.strictEqual(first.reachedLimit, true);
    assert.strictEqual(first.nonSessionSkipped, 1);
    assert.ok(dbManager.getDb().prepare("SELECT id FROM sessions WHERE id = 'b'").get());

    const second = indexChangedSessions(dbManager, dir, { maxFilesToIndex: 10, retentionCutoffMs: now - 5 * DAY_MS, excludeDirs: ['skip'] });
    assert.strictEqual(second.sessionsIndexed, 1);
    assert.strictEqual(second.sessionsSkipped, 1);

    const unchanged = indexChangedSessions(dbManager, dir, { retentionCutoffMs: now - 5 * DAY_MS, excludeDirs: ['skip'] });
    assert.strictEqual(unchanged.sessionsProcessed, 0);
    assert.strictEqual(unchanged.sessionsSkipped, 2);

    // Appending to f1 triggers incremental re-index.
    fs.appendFileSync(f1, JSON.stringify({ type: 'message', id: 'a-m9', parentId: null, timestamp: '2026-05-03T00:09:00Z', message: { role: 'user', content: [{ type: 'text', text: 'appended' }] } }) + '\n');
    const third = indexChangedSessions(dbManager, dir, { retentionCutoffMs: now - 5 * DAY_MS, excludeDirs: ['skip'] });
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

  it('needsBackfill checks metadata, artifacts, retention cutoff, and 24h timestamp', () => {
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

    // All-expired store under retention returns false even with no backfill timestamp.
    dbManager.getDb().prepare('DELETE FROM extension_metadata WHERE key = ?').run(LAST_SESSION_BACKFILL_KEY);
    assert.strictEqual(needsBackfill(dbManager, dir, now, now.getTime() + 10_000), false);
  });
});
