import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseManager } from '../../src/store/db.js';
import { indexSession } from '../../src/store/session-indexer.js';
import { searchSessions, getIndexedMessageCount } from '../../src/store/session-search.js';
import type { ParsedSession } from '../../src/store/session-parser.js';

describe('session-search', () => {
  let tmpDir: string;
  let dbManager: DatabaseManager;
  beforeEach(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'search-test-')); dbManager = new DatabaseManager(tmpDir); });
  afterEach(() => { dbManager.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

  const session = (overrides: Partial<ParsedSession> = {}): ParsedSession => {
    const id = overrides.id ?? 'session-1';
    return {
      id, project: 'test-project', cwd: '/test', startedAt: '2026-05-03T00:00:00Z', endedAt: null,
      messages: [
        { id: `${id}-1`, role: 'user', content: 'How do I set up Prisma with PostgreSQL?', timestamp: '2026-05-03T00:01:00Z' },
        { id: `${id}-2`, role: 'assistant', content: 'To set up Prisma, install the package and run prisma init.', timestamp: '2026-05-03T00:01:30Z' },
        { id: `${id}-3`, role: 'user', content: 'What about database migrations?', timestamp: '2026-05-03T00:02:00Z' },
        { id: `${id}-4`, role: 'assistant', content: 'Use prisma migrate dev to create migrations.', timestamp: '2026-05-03T00:02:30Z' },
        { id: `${id}-5`, role: 'user', content: 'What about gpu timeout issue debugging?', timestamp: '2026-05-03T00:03:00Z' },
        { id: `${id}-6`, role: 'assistant', content: 'This exact phrase memory search example helps verify phrase queries.', timestamp: '2026-05-03T00:03:30Z' },
      ],
      ...overrides,
    };
  };

  it('searches FTS5, filters by project/role/limit, and reports indexed message count', () => {
    assert.strictEqual(getIndexedMessageCount(dbManager), 0);
    assert.deepStrictEqual(searchSessions(dbManager, 'anything'), []);
    assert.deepStrictEqual(searchSessions(dbManager, '   '), []);

    indexSession(dbManager, session({ id: 's1', project: 'project-a' }));
    indexSession(dbManager, session({ id: 's2', project: 'project-b', messages: [{ id: 's2-1', role: 'user', content: 'Different topic', timestamp: '2026-05-03T00:01:00Z' }] }));
    assert.strictEqual(getIndexedMessageCount(dbManager), 7);

    const hits = searchSessions(dbManager, 'Prisma', { project: 'project-a' });
    assert.ok(hits.length >= 2 && hits.every((r) => r.project === 'project-a' && r.sessionId === 's1' && r.snippet.length > 0));
    assert.strictEqual(searchSessions(dbManager, 'Prisma', { limit: 1 }).length, 1);
    assert.ok(searchSessions(dbManager, 'Prisma', { role: 'user' }).every((r) => r.role === 'user'));
    assert.ok(searchSessions(dbManager, 'Prisma', { role: 'assistant' }).every((r) => r.role === 'assistant'));
    assert.strictEqual(searchSessions(dbManager, 'Prisma', { excludeSessionId: 's1' }).length, 0);
    assert.strictEqual(searchSessions(dbManager, 'nonexistent-xyz').length, 0);
  });

  it('falls back to relaxed FTS terms when excluding the current live session', () => {
    indexSession(dbManager, session({
      id: 'past-1',
      messages: [{ id: 'p1', role: 'user', content: 'The CI command that checks types is npm run type-audit.', timestamp: '2026-05-01T00:01:00Z' }],
    }));
    indexSession(dbManager, session({
      id: 'live-now',
      messages: [{ id: 'live-1', role: 'user', content: 'What are the two CI commands we use to check types and run the test suite?', timestamp: '2026-05-03T00:01:00Z' }],
    }));
    const hits = searchSessions(dbManager, 'CI commands check types run test suite', { excludeSessionId: 'live-now' });
    assert.deepStrictEqual(hits.map((r) => r.sessionId), ['past-1']);
  });

  it('matches Windows project names and exact paths across case and slash styles', () => {
    const legacyCwd = 'C:\\work\\My-App\\';
    indexSession(dbManager, session({ id: 'legacy', project: legacyCwd, cwd: legacyCwd }));
    indexSession(dbManager, session({ id: 'other', project: 'MY-APP', cwd: 'D:/work/my-app/' }));
    indexSession(dbManager, session({ id: 'child', project: 'child', cwd: 'C:/work/my-app/child' }));
    const hits = (project: string) => searchSessions(dbManager, 'Prisma', { project, role: 'user' }).map((r) => r.sessionId).sort();

    assert.deepStrictEqual(hits('my-app'), ['legacy', 'other']);
    assert.deepStrictEqual(hits('c:/WORK/my-app'), ['legacy']);
    assert.deepStrictEqual(hits('c:\\work\\my-app\\'), ['legacy']);
    assert.deepStrictEqual(hits('D:\\WORK\\MY-APP'), ['other']);
    assert.deepStrictEqual(hits('C:/elsewhere/my-app'), []);
  });

  it('treats LIKE wildcards literally when matching legacy project names', () => {
    for (const name of ['repo%_', 'repoX_', 'repo%X']) {
      const cwd = `C:/work/${name}`;
      indexSession(dbManager, session({ id: name, project: cwd, cwd }));
    }
    const hits = searchSessions(dbManager, 'Prisma', { project: 'REPO%_', role: 'user' });
    assert.deepStrictEqual(hits.map((r) => r.sessionId), ['repo%_']);
  });

  it('handles natural language, phrases, operators, hyphenated barewords (#307), and malformed queries', () => {
    indexSession(dbManager, session());
    indexSession(dbManager, session({
      id: 'ops',
      messages: [
        { id: 'ops-1', role: 'assistant', content: 'alpha policy-only mode notes', timestamp: '2026-05-03T00:01:00Z' },
        { id: 'ops-2', role: 'assistant', content: 'Never search whole filesystem. Do not run find /.', timestamp: '2026-05-03T00:02:00Z' },
        { id: 'ops-3', role: 'assistant', content: "The user's name is Naruto", timestamp: '2026-05-03T00:03:00Z' },
      ],
    }));

    assert.ok(searchSessions(dbManager, 'gpu issue').some((r) => r.content.includes('gpu timeout issue')));
    assert.ok(searchSessions(dbManager, 'gpu and issue').some((r) => r.content.includes('gpu timeout issue')));
    assert.ok(searchSessions(dbManager, '"memory search"').every((r) => r.content.includes('memory search')));
    assert.ok(searchSessions(dbManager, 'Prisma OR gpu').length >= 2);
    assert.strictEqual(searchSessions(dbManager, 'Prisma AND nonexistent').length, 0);
    assert.ok(searchSessions(dbManager, 'alpha OR policy-only').some((r) => r.content.includes('policy-only')));
    assert.ok(searchSessions(dbManager, 'content:"alpha policy-only mode" OR beta').some((r) => r.content.includes('policy-only mode')));
    assert.ok(searchSessions(dbManager, 'DO NOT USE FIND /').some((r) => r.content.includes('find')));
    assert.ok(searchSessions(dbManager, 'name identity Naruto').some((r) => r.content.includes('Naruto')));
    assert.ok(Array.isArray(searchSessions(dbManager, 'AND OR NOT')));
    assert.ok(Array.isArray(searchSessions(dbManager, 'issue "timeout')));
  });

  it('supports CJK trigram, mixed/short CJK LIKE fallback, stop-word degradation, filters, and wildcard escaping', () => {
    indexSession(dbManager, session({
      id: 'cjk-a', project: 'project-a',
      messages: [
        { id: 'c1', role: 'assistant', content: '设备清单包含 NAS 和备份策略', timestamp: '2026-05-03T00:01:00Z' },
        { id: 'c2', role: 'assistant', content: 'codex 已经开始执行探索任务了', timestamp: '2026-05-03T00:01:30Z' },
        { id: 'c3', role: 'user', content: '早期已经开始执行探索任务了', timestamp: '2026-05-03T00:01:40Z' },
        { id: 'c4', role: 'user', content: '后续继续执行更多任务', timestamp: '2026-05-03T00:03:00Z' },
        { id: 'c5', role: 'user', content: 'Progress reached 100% today for the build', timestamp: '2026-05-03T00:04:00Z' },
      ],
    }));
    indexSession(dbManager, session({ id: 'cjk-b', project: 'project-b', messages: [{ id: 'c6', role: 'assistant', content: '另一个项目也执行任务', timestamp: '2026-05-03T00:05:00Z' }] }));

    assert.ok(searchSessions(dbManager, '设备清单').some((r) => r.content.includes('设备清单')));
    assert.ok(searchSessions(dbManager, 'NAS').some((r) => r.content.includes('NAS')));
    assert.ok(searchSessions(dbManager, 'codex 执行 任务').some((r) => r.content.includes('codex')));
    assert.ok(searchSessions(dbManager, 'the and or').some((r) => r.content.includes('the')));
    const filtered = searchSessions(dbManager, '执行', { project: 'project-a', role: 'user', since: '2026-05-03T00:02:00Z', limit: 1 });
    assert.strictEqual(filtered.length, 1);
    assert.strictEqual(filtered[0].timestamp, '2026-05-03T00:03:00Z');
    assert.ok(searchSessions(dbManager, '%').every((r) => r.content.includes('%')));
  });
});
