import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { AtomicLockCoordinator, type AtomicLockLease } from '../../src/store/atomic-lock-coordinator.js';
import { canonicalStoragePathSync } from '../../src/store/canonical-storage-path.js';
import { DatabaseManager } from '../../src/store/db.js';
import { registerSessionSearchTool } from '../../src/tools/session-search-tool.js';
import { rmTestDirSync } from '../helpers/cleanup.js';

function seed(manager: DatabaseManager): void {
  manager.getDb().exec(`
    INSERT INTO extension_metadata VALUES ('fixture', 'cached');
    INSERT INTO sessions VALUES ('s1', 'fixture-project', '/work/fixture', '2026-05-03T00:00:00Z', NULL, 1);
    INSERT INTO messages VALUES ('m1', 's1', 'user', 'Synthetic session message', '2026-05-03T00:01:00Z', NULL);
    INSERT INTO session_files VALUES ('fixture.jsonl', 's1', 123, 456, '2026-05-03T00:02:00Z');
  `);
}

function damageBytes(dbPath: string, offset: number, length: number): void {
  const fd = fs.openSync(dbPath, 'r+');
  try { fs.writeSync(fd, Buffer.alloc(length), 0, length, offset); }
  finally { fs.closeSync(fd); }
}

function damageRootPage(manager: DatabaseManager, name: string): void {
  const db = manager.getDb();
  const { page_size } = db.prepare('PRAGMA page_size').get() as { page_size: number };
  const { rootpage } = db.prepare('SELECT rootpage FROM sqlite_schema WHERE name = ?').get(name) as { rootpage: number };
  manager.close();
  damageBytes(manager.getPath(), (rootpage - 1) * page_size, 1);
}

const indexedRead = "SELECT id FROM sessions INDEXED BY idx_sessions_project WHERE project = 'fixture-project'";

describe('SQLite corruption recovery', () => {
  let dir: string, manager: DatabaseManager;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-recovery-'));
    manager = new DatabaseManager(dir);
    seed(manager);
  });
  afterEach(() => { manager.close(); rmTestDirSync(dir); });

  it('salvages readable rows and rebuilds indexes when an index page is corrupted', () => {
    damageRootPage(manager, 'idx_sessions_project');
    const dbPath = manager.getPath();
    const damaged = fs.readFileSync(dbPath);

    const source = new Database(dbPath, { readonly: true });
    try {
      assert.deepEqual(source.prepare('SELECT id FROM sessions NOT INDEXED').all(), [{ id: 's1' }]);
      assert.throws(() => source.prepare(indexedRead).all(), DatabaseManager.isCorruptionError);
    } finally { source.close(); }

    const sessions = manager.withCorruptionRecovery(() => manager.getDb().prepare(indexedRead).all());
    const recovery = manager.getLastRecovery();
    assert.equal(recovery?.strategy, 'rebuilt');
    assert.deepEqual(sessions, [{ id: 's1' }]);
    assert.deepEqual(fs.readFileSync(recovery.backupPaths[0]), damaged);
    assert.deepEqual(manager.getDb().prepare('SELECT key, value FROM extension_metadata').all(), [{ key: 'fixture', value: 'cached' }]);
    assert.deepEqual(manager.getDb().prepare('SELECT path, session_id FROM session_files').all(), [{ path: 'fixture.jsonl', session_id: 's1' }]);
    assert.deepEqual(manager.getDb().prepare("SELECT content FROM message_fts WHERE message_fts MATCH 'synthetic'").all(), [{ content: 'Synthetic session message' }]);
    assert.deepEqual(manager.getDb().prepare('PRAGMA integrity_check').all(), [{ integrity_check: 'ok' }]);
  });

  it('repairs a corrupted FTS page on the first session_search tool call', async () => {
    damageRootPage(manager, 'message_fts_data');
    assert.deepEqual(manager.getDb().prepare('SELECT content FROM messages NOT INDEXED').all(), [{ content: 'Synthetic session message' }]);
    assert.equal(manager.getLastRecovery(), null);

    type Tool = Parameters<ExtensionAPI['registerTool']>[0];
    let tool: Tool | undefined;
    registerSessionSearchTool({ registerTool: (definition: Tool) => { tool = definition; } } as ExtensionAPI, manager);
    assert.ok(tool);
    assert.equal(tool.name, 'session_search');
    const ctx = {} as Parameters<Tool['execute']>[4];
    const result = await tool.execute('fts-recovery', { query: 'synthetic' }, undefined, undefined, ctx);
    const details = result.details as { success: boolean; count: number };
    assert.equal(details.success, true);
    assert.equal(details.count, 1);
    const [reply] = result.content;
    assert.equal(reply.type, 'text');
    assert.match(reply.text, /Synthetic session message/);
    assert.equal(manager.getLastRecovery()?.strategy, 'rebuilt');
  });

  it('quarantines an unreadable database and creates an empty, usable index', () => {
    manager.close();
    damageBytes(manager.getPath(), 0, 16); // SQLite file signature.
    const damaged = fs.readFileSync(manager.getPath());

    assert.deepEqual(manager.getStats(), { sessions: 0, messages: 0 });
    const recovery = manager.getLastRecovery();
    assert.equal(recovery?.strategy, 'recreated-empty');
    assert.deepEqual(fs.readFileSync(recovery.backupPaths[0]), damaged);
    seed(manager);
    assert.deepEqual(manager.getStats(), { sessions: 1, messages: 1 });
  });

  it('does not move or overwrite a database repaired by the next lease owner', (t) => {
    manager.close();
    const dbPath = canonicalStoragePathSync(manager.getPath());
    damageBytes(dbPath, 0, 16);
    const repaired = new DatabaseManager(path.join(dir, 'repaired'));
    seed(repaired);
    repaired.close();
    const repairedBytes = fs.readFileSync(repaired.getPath());

    const lockPath = path.join(path.dirname(dbPath), '.pi-hermes-locks.sqlite');
    const lockKey = `recovery:${dbPath}`;
    const successor = new AtomicLockCoordinator(lockPath);
    const takeover: { lease?: AtomicLockLease } = {};
    const close = Database.prototype.close;
    t.mock.method(Database.prototype, 'close', function (this: Database.Database) {
      const result = close.call(this);
      // Pause recovery after checking the old file, then age and take over its lease.
      if (this.name === dbPath && !takeover.lease) {
        const locks = new Database(lockPath, { fileMustExist: true });
        try { locks.prepare('UPDATE locks SET acquired_at = 0 WHERE lock_key = ?').run(lockKey); }
        finally { locks.close(); }
        takeover.lease = successor.tryAcquire(lockKey, { staleMs: 300_000 }) ?? undefined;
        if (takeover.lease) fs.copyFileSync(repaired.getPath(), dbPath);
      }
      return result;
    });

    assert.throws(() => manager.recoverFromCorruption(), /recovery lease lost/);
    assert.ok(takeover.lease);
    assert.ok(successor.isCurrentOwner(lockKey, takeover.lease.token));
    assert.deepEqual(fs.readFileSync(dbPath), repairedBytes);
    assert.ok(fs.readdirSync(dir).every((name) => !/^sessions\.db\.(corrupt|rebuild)-/.test(name)));
    takeover.lease.release();
  });
});
