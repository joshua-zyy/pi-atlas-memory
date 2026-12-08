import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { AtomicLockCoordinator } from '../../src/store/atomic-lock-coordinator.js';
import { rmTestDirSync } from "../helpers/cleanup.js";

function withTmpDb(fn: (dbPath: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-lock-test-'));
  try { fn(path.join(dir, 'locks.sqlite')); } finally { rmTestDirSync(dir); }
}

function ageLock(dbPath: string, key: string, ageMs: number): void {
  const db = new Database(dbPath);
  try { db.prepare('UPDATE locks SET acquired_at = ? WHERE lock_key = ?').run(Date.now() - ageMs, key); }
  finally { db.close(); }
}

describe('AtomicLockCoordinator', () => {
  it('replaces dead owners atomically and blocks stale token releases', () => {
    withTmpDb((dbPath) => {
      const url = new URL('../../src/store/atomic-lock-coordinator.ts', import.meta.url).href;
      const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
        `import { AtomicLockCoordinator } from ${JSON.stringify(url)};
         const lease = new AtomicLockCoordinator(process.argv[1]).tryAcquire('shared', { staleMs: 60_000 });
         if (!lease) process.exit(2);
         process.stdout.write(lease.token);`, dbPath], { encoding: 'utf-8' });
      assert.strictEqual(child.status, 0, child.stderr);

      const coord = new AtomicLockCoordinator(dbPath);
      const successor = coord.tryAcquire('shared', { staleMs: 60_000 });
      assert.ok(successor);
      coord.release('shared', child.stdout);
      assert.strictEqual(coord.tryAcquire('shared', { staleMs: 0 }), null);
      successor.release();
      assert.ok(coord.tryAcquire('shared', { staleMs: 0 }));
    });
  });

  it('handles independent keys, reused PID incarnation checks, unknown incarnations, and staleMs fencing/renew', () => {
    withTmpDb((dbPath) => {
      let obs = 'inc-1';
      const owner = new AtomicLockCoordinator(dbPath, { pid: 4242, incarnation: 'inc-1', probeIncarnation: () => obs });
      assert.ok(owner.tryAcquire('k1', { staleMs: 0 }));
      assert.strictEqual(owner.tryAcquire('k1', { staleMs: 0 }), null);
      assert.ok(owner.tryAcquire('k2', { staleMs: 0 }));

      const contender = new AtomicLockCoordinator(dbPath, { pid: 4242, incarnation: 'inc-2', probeIncarnation: () => obs });
      assert.strictEqual(contender.tryAcquire('k1', { staleMs: 0 }), null);
      obs = 'inc-2';
      assert.ok(contender.tryAcquire('k1', { staleMs: 0 }));
    });

    withTmpDb((dbPath) => {
      const owner = new AtomicLockCoordinator(dbPath, { pid: process.pid, probeIncarnation: () => null });
      const lease = owner.tryAcquire('shared', { staleMs: 60_000 })!;
      const contender = new AtomicLockCoordinator(dbPath, { pid: process.pid, incarnation: 'next', probeIncarnation: () => 'next' });
      assert.strictEqual(contender.tryAcquire('shared', { staleMs: 0 }), null);

      ageLock(dbPath, 'shared', 10_000);
      assert.strictEqual(lease.renew(), true);
      assert.strictEqual(contender.tryAcquire('shared', { staleMs: 5_000 }), null);

      ageLock(dbPath, 'shared', 10_000);
      const stolen = contender.tryAcquire('shared', { staleMs: 50 })!;
      assert.ok(stolen);
      assert.strictEqual(owner.isCurrentOwner('shared', lease.token), false);
      assert.strictEqual(contender.isCurrentOwner('shared', stolen.token), true);
      assert.strictEqual(lease.renew(), false);
      assert.strictEqual(stolen.renew(), true);
      stolen.release();
    });
  });

  it('retries failed releases, recovers from poisoned COMMIT/ROLLBACK, shares coordinators, and sweeps dead rows', () => {
    withTmpDb((dbPath) => {
      const proto = AtomicLockCoordinator.prototype as any;
      const orig = proto.deleteOwnedLock;
      let attempts = 0;
      proto.deleteOwnedLock = function (k: string, t: string) { if (++attempts <= 3) throw new Error('fail'); return orig.call(this, k, t); };
      try {
        const coord = new AtomicLockCoordinator(dbPath);
        coord.tryAcquire('shared', { staleMs: 60_000 })!.release();
        const second = coord.tryAcquire('shared', { staleMs: 60_000 });
        assert.ok(second && attempts === 4);
        second.release();
      } finally { proto.deleteOwnedLock = orig; }
    });

    withTmpDb((dbPath) => {
      const coord = new AtomicLockCoordinator(dbPath);
      coord.tryAcquire('warmup', { staleMs: 60_000 })?.release();
      const db = (coord as any).cachedDb;
      const origExec = db.exec.bind(db);
      db.exec = (sql: string) => { if (sql === 'COMMIT' || sql === 'ROLLBACK') throw new Error(`forced ${sql}`); return origExec(sql); };
      assert.throws(() => coord.tryAcquire('poisoned', { staleMs: 60_000 }), /forced COMMIT/);
      coord.tryAcquire('poisoned', { staleMs: 60_000 })!.release();

      assert.strictEqual(AtomicLockCoordinator.shared(dbPath), AtomicLockCoordinator.shared(path.join(path.dirname(dbPath), '.', 'locks.sqlite')));
      assert.notStrictEqual(AtomicLockCoordinator.shared(dbPath), AtomicLockCoordinator.shared(path.join(path.dirname(dbPath), 'other.sqlite')));
    });

    withTmpDb((dbPath) => {
      new AtomicLockCoordinator(dbPath).tryAcquire('init', { staleMs: 0 })!.release();
      const db = new Database(dbPath);
      try {
        const ins = db.prepare('INSERT INTO locks (lock_key, token, pid, incarnation, acquired_at) VALUES (?, ?, ?, NULL, ?)');
        ins.run('abandoned', 't1', 999_999, Date.now() - 120_000);
        ins.run('just-taken', 't2', 999_999, Date.now());
        ins.run('ours', 't3', process.pid, Date.now() - 120_000);
      } finally { db.close(); }
      new AtomicLockCoordinator(dbPath).tryAcquire('unrelated', { staleMs: 0 })!.release();
      const verify = new Database(dbPath);
      try {
        const keys = (verify.prepare('SELECT lock_key FROM locks ORDER BY lock_key').all() as Array<{ lock_key: string }>).map((r) => r.lock_key);
        assert.deepStrictEqual(keys, ['just-taken', 'ours']);
      } finally { verify.close(); }
    });
  });
});
