import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { getSqliteDatabaseCtor } from './sqlite-native.js';

type DatabaseLike = {
  prepare: (sql: string) => { run: (...args: unknown[]) => unknown; get: (...args: unknown[]) => unknown; all: (...args: unknown[]) => unknown[] };
  exec: (sql: string) => void;
  close: () => void;
};

export interface AtomicLockOptions { staleMs: number; }
export interface AtomicLockLease { token: string; release: () => void; renew: () => boolean; }
export interface AtomicLockCoordinatorOptions { pid?: number; incarnation?: string; probeIncarnation?: (pid: number) => string | null; }

function processIsAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (err) { return (err as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

function probeProcessIncarnation(pid: number): string | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf-8');
      return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] || null;
    } catch { return null; }
  }
  const res = process.platform === 'win32'
    ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).StartTime.ToUniversalTime().Ticks`], { encoding: 'utf-8', timeout: 500 })
    : spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf-8', timeout: 250 });
  return res.status === 0 ? res.stdout.trim() || null : null;
}

let currentProcessIncarnation: string | null | undefined;
const selfIncarnation = () => (currentProcessIncarnation === undefined ? (currentProcessIncarnation = probeProcessIncarnation(process.pid)) : currentProcessIncarnation);

const DEAD_LOCK_SWEEP_MS = 60_000;
const pendingReleases = new Map<string, () => void>();
const sharedCoordinators = new Map<string, AtomicLockCoordinator>();
const openCoordinators = new Set<AtomicLockCoordinator>();

export class AtomicLockCoordinator {
  private readonly pid: number;
  private readonly incarnation: string | null;
  private readonly probeIncarnation: (pid: number) => string | null;
  private cachedDb: DatabaseLike | null = null;
  private lastSweepMs = 0;

  constructor(private readonly dbPath: string, options: AtomicLockCoordinatorOptions = {}) {
    this.pid = options.pid ?? process.pid;
    this.probeIncarnation = options.probeIncarnation ?? ((pid) => (pid === process.pid ? selfIncarnation() : probeProcessIncarnation(pid)));
    this.incarnation = options.incarnation ?? this.probeIncarnation(this.pid) ?? null;
  }

  private withTx<T>(fn: (db: DatabaseLike) => T): T {
    const db = this.open();
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn(db);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { this.discardCachedDb(); }
      throw error;
    }
  }

  tryAcquire(key: string, options: AtomicLockOptions): AtomicLockLease | null {
    const prefix = `${path.resolve(this.dbPath)}\0${key}\0`;
    for (const [k, release] of [...pendingReleases.entries()]) if (k.startsWith(prefix)) release();
    const token = randomUUID();
    const now = Date.now();
    this.sweepDeadLocks(this.open(), now);

    const acquired = this.withTx((db) => {
      const owner = db.prepare('SELECT token, pid, incarnation, acquired_at FROM locks WHERE lock_key = ?').get(key) as
        { token: string; pid: number; incarnation: string | null; acquired_at: number } | undefined;
      if (!owner) {
        db.prepare('INSERT INTO locks (lock_key, token, pid, incarnation, acquired_at) VALUES (?, ?, ?, ?, ?)').run(key, token, this.pid, this.incarnation, now);
        return true;
      }
      const obs = this.probeIncarnation(owner.pid);
      const alive = obs !== null || processIsAlive(owner.pid);
      const sameInc = alive && owner.incarnation !== null && obs !== null && owner.incarnation === obs;
      const unknownInc = alive && (owner.incarnation === null || obs === null);
      const stale = options.staleMs > 0 && now - owner.acquired_at >= options.staleMs;
      if (!stale && (sameInc || unknownInc)) return false;
      db.prepare('UPDATE locks SET token = ?, pid = ?, incarnation = ?, acquired_at = ? WHERE lock_key = ? AND token = ?')
        .run(token, this.pid, this.incarnation, now, key, owner.token);
      return true;
    });

    return acquired ? { token, release: () => this.release(key, token), renew: () => this.renew(key, token) } : null;
  }

  isCurrentOwner(key: string, token: string): boolean {
    const row = this.open().prepare('SELECT token FROM locks WHERE lock_key = ?').get(key) as { token: string } | undefined;
    return row?.token === token;
  }

  renew(key: string, token: string): boolean {
    return this.withTx((db) => {
      const owner = db.prepare('SELECT token FROM locks WHERE lock_key = ?').get(key) as { token: string } | undefined;
      if (owner?.token !== token) return false;
      db.prepare('UPDATE locks SET acquired_at = ? WHERE lock_key = ? AND token = ?').run(Date.now(), key, token);
      return true;
    });
  }

  release(key: string, token: string): void {
    const pendingKey = `${path.resolve(this.dbPath)}\0${key}\0${token}`;
    for (let i = 0; i < 3; i++) {
      try {
        this.deleteOwnedLock(key, token);
        pendingReleases.delete(pendingKey);
        return;
      } catch {}
    }
    pendingReleases.set(pendingKey, () => this.release(key, token));
  }

  private deleteOwnedLock(key: string, token: string): void {
    this.open().prepare('DELETE FROM locks WHERE lock_key = ? AND token = ?').run(key, token);
  }

  private sweepDeadLocks(db: DatabaseLike, now: number): void {
    if (now - this.lastSweepMs < DEAD_LOCK_SWEEP_MS) return;
    this.lastSweepMs = now;
    try {
      const rows = db.prepare('SELECT lock_key, token, pid, acquired_at FROM locks WHERE acquired_at <= ?')
        .all(now - DEAD_LOCK_SWEEP_MS) as Array<{ lock_key: string; token: string; pid: number; acquired_at: number }>;
      const remove = db.prepare('DELETE FROM locks WHERE lock_key = ? AND token = ? AND acquired_at = ?');
      for (const r of rows) {
        if (Number.isSafeInteger(r.pid) && r.pid > 0 && r.pid !== this.pid && !processIsAlive(r.pid) && this.probeIncarnation(r.pid) === null) {
          remove.run(r.lock_key, r.token, r.acquired_at);
        }
      }
    } catch {}
  }

  private discardCachedDb(): void {
    const db = this.cachedDb;
    this.cachedDb = null;
    openCoordinators.delete(this);
    if (db) try { db.close(); } catch {}
  }

  private open(): DatabaseLike {
    if (this.cachedDb) return this.cachedDb;
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    const existed = fs.existsSync(this.dbPath);
    const db = new (getSqliteDatabaseCtor())(this.dbPath) as DatabaseLike;
    try {
      db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS locks (lock_key TEXT PRIMARY KEY, token TEXT NOT NULL, pid INTEGER NOT NULL, incarnation TEXT, acquired_at INTEGER NOT NULL);');
      const cols = db.prepare('PRAGMA table_info(locks)').all() as Array<{ name: string }>;
      if (!cols.some(({ name }) => name === 'incarnation')) {
        try { db.exec('ALTER TABLE locks ADD COLUMN incarnation TEXT'); } catch (err) {
          if (!(db.prepare('PRAGMA table_info(locks)').all() as Array<{ name: string }>).some(({ name }) => name === 'incarnation')) throw err;
        }
      }
      if (!existed) fs.chmodSync(this.dbPath, 0o600);
      this.cachedDb = db;
      openCoordinators.add(this);
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  static shared(dbPath: string): AtomicLockCoordinator {
    const key = path.resolve(dbPath);
    let c = sharedCoordinators.get(key);
    if (!c) sharedCoordinators.set(key, (c = new AtomicLockCoordinator(dbPath)));
    return c;
  }

  static closeHandles(): void {
    for (const c of [...openCoordinators]) c.discardCachedDb();
    openCoordinators.clear();
    sharedCoordinators.clear();
  }
}
