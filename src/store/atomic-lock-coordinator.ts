import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { getSqliteDatabaseCtor } from './sqlite-native.js';

type DatabaseLike = {
  prepare: (sql: string) => { run: (...args: unknown[]) => { changes: number }; get: (...args: unknown[]) => unknown; all: (...args: unknown[]) => unknown[] };
  exec: (sql: string) => void;
  close: () => void;
};

export interface AtomicLockOptions { staleMs: number; }
export interface AtomicLockLease { token: string; release: () => void; renew: () => boolean; }
export interface AtomicLockCoordinatorOptions { pid?: number; incarnation?: string; probeIncarnation?: (pid: number) => string | null; }

type LockOwner = { token: string; pid: number; incarnation: string | null; acquired_at: number };

function processIsAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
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

const WINDOWS_PROBE_TTL_MS = 3_000;
const windowsProbes = new Map<number, { incarnation: string | null; expiresAt: number }>();

function observeLiveIncarnation(pid: number, expected: string): string | null {
  if (pid === process.pid) return selfIncarnation();
  if (process.platform !== 'win32') return probeProcessIncarnation(pid);

  const cached = windowsProbes.get(pid);
  if (cached && cached.expiresAt > Date.now()) {
    // Cached evidence cannot fence out a new process that just reused this PID.
    return cached.incarnation === expected ? cached.incarnation : null;
  }
  const incarnation = probeProcessIncarnation(pid);
  windowsProbes.set(pid, { incarnation, expiresAt: Date.now() + WINDOWS_PROBE_TTL_MS });
  return incarnation;
}

const DEAD_LOCK_SWEEP_MS = 60_000;
const RELEASE_BACKOFF_MS = [15, 50, 100];
const releaseSleepSignal = new Int32Array(new SharedArrayBuffer(4));
const isSqliteBusy = (code: unknown): boolean => typeof code === 'string' && (code === 'SQLITE_BUSY' || code.startsWith('SQLITE_BUSY_'));
const pendingReleases = new Map<string, Set<string>>();
const sharedCoordinators = new Map<string, AtomicLockCoordinator>();
const openCoordinators = new Set<AtomicLockCoordinator>();

export class AtomicLockCoordinator {
  private readonly pid: number;
  private readonly incarnation: string | null;
  private readonly probeIncarnation: AtomicLockCoordinatorOptions['probeIncarnation'];
  private cachedDb: DatabaseLike | null = null;
  private lastSweepMs = 0;

  constructor(private readonly dbPath: string, options: AtomicLockCoordinatorOptions = {}) {
    this.pid = options.pid ?? process.pid;
    this.probeIncarnation = options.probeIncarnation;
    const probe = this.probeIncarnation ?? (this.pid === process.pid ? selfIncarnation : probeProcessIncarnation);
    this.incarnation = options.incarnation ?? probe(this.pid);
  }

  private ownerIsLive(owner: LockOwner): boolean {
    const alive = processIsAlive(owner.pid);
    if (!alive) windowsProbes.delete(owner.pid);
    const observed = this.probeIncarnation
      ? this.probeIncarnation(owner.pid)
      : alive && owner.incarnation !== null ? observeLiveIncarnation(owner.pid, owner.incarnation) : null;
    return (alive || observed !== null)
      && (owner.incarnation === null || observed === null || owner.incarnation === observed);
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
    this.retryPendingReleases(key);
    const db = this.open();
    this.sweepDeadLocks(db, Date.now());
    const owner = db.prepare('SELECT token, pid, incarnation, acquired_at FROM locks WHERE lock_key = ?').get(key) as LockOwner | undefined;
    if (owner) {
      const stale = options.staleMs > 0 && Date.now() - owner.acquired_at >= options.staleMs;
      if (!stale && this.ownerIsLive(owner)) return null;
    }

    const token = randomUUID();
    const acquired = this.withTx((db) => {
      const now = Date.now();
      // Comparing the timestamp also protects a lease renewed during preflight.
      const result = owner
        ? db.prepare('UPDATE locks SET token = ?, pid = ?, incarnation = ?, acquired_at = ? WHERE lock_key = ? AND token = ? AND acquired_at = ?')
          .run(token, this.pid, this.incarnation, now, key, owner.token, owner.acquired_at)
        : db.prepare('INSERT INTO locks (lock_key, token, pid, incarnation, acquired_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(lock_key) DO NOTHING')
          .run(key, token, this.pid, this.incarnation, now);
      return result.changes === 1;
    });

    return acquired ? { token, release: () => this.release(key, token), renew: () => this.renew(key, token) } : null;
  }

  isCurrentOwner(key: string, token: string): boolean {
    const row = this.open().prepare('SELECT token FROM locks WHERE lock_key = ?').get(key) as { token: string } | undefined;
    return row?.token === token;
  }

  renew(key: string, token: string): boolean {
    return this.open().prepare('UPDATE locks SET acquired_at = ? WHERE lock_key = ? AND token = ?')
      .run(Date.now(), key, token).changes === 1;
  }

  release(key: string, token: string): void {
    for (let attempt = 0; ; attempt++) {
      try {
        this.deleteOwnedLock(key, token);
        return;
      } catch (err) {
        const waitMs = RELEASE_BACKOFF_MS[attempt];
        const code = (err as NodeJS.ErrnoException)?.code;
        if (waitMs === undefined || (code && !isSqliteBusy(code))) {
          const queueKey = this.releaseQueueKey(key);
          const tokens = pendingReleases.get(queueKey) ?? new Set<string>();
          tokens.add(token);
          pendingReleases.set(queueKey, tokens);
          console.warn(`[pi-claude-memory] Could not release lock ${key}; will retry before the next acquisition.`, err);
          return;
        }
        Atomics.wait(releaseSleepSignal, 0, 0, waitMs);
      }
    }
  }

  private releaseQueueKey(key: string): string {
    return `${path.resolve(this.dbPath)}\0${key}`;
  }

  private retryPendingReleases(key: string): void {
    const tokens = pendingReleases.get(this.releaseQueueKey(key));
    if (!tokens) return;
    for (const token of tokens) {
      try {
        this.deleteOwnedLock(key, token);
      } catch {
        // Already warned on release. Keep it queued without another backoff on this poll.
        break;
      }
    }
  }

  private deleteOwnedLock(key: string, token: string): void {
    this.open().prepare('DELETE FROM locks WHERE lock_key = ? AND token = ?').run(key, token);
    const queueKey = this.releaseQueueKey(key);
    const tokens = pendingReleases.get(queueKey);
    tokens?.delete(token);
    if (tokens?.size === 0) pendingReleases.delete(queueKey);
  }

  private sweepDeadLocks(db: DatabaseLike, now: number): void {
    if (now - this.lastSweepMs < DEAD_LOCK_SWEEP_MS) return;
    this.lastSweepMs = now;
    for (const [pid, probe] of windowsProbes) if (probe.expiresAt <= now) windowsProbes.delete(pid);
    try {
      const rows = db.prepare('SELECT lock_key, token, pid, acquired_at FROM locks WHERE acquired_at <= ?')
        .all(now - DEAD_LOCK_SWEEP_MS) as Array<{ lock_key: string; token: string; pid: number; acquired_at: number }>;
      const remove = db.prepare('DELETE FROM locks WHERE lock_key = ? AND token = ? AND acquired_at = ?');
      for (const r of rows) {
        if (r.pid !== this.pid && !processIsAlive(r.pid) && (this.probeIncarnation?.(r.pid) ?? null) === null) {
          remove.run(r.lock_key, r.token, r.acquired_at);
        }
      }
    } catch (err) {
      if (!isSqliteBusy((err as NodeJS.ErrnoException)?.code)) throw err;
    }
  }

  private discardCachedDb(): void {
    const db = this.cachedDb;
    this.cachedDb = null;
    openCoordinators.delete(this);
    db?.close();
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
