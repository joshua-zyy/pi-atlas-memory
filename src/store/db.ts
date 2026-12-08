import path from 'node:path';
import fs from 'node:fs';
import { SCHEMA_SQL } from './schema.js';
import { AtomicLockCoordinator } from './atomic-lock-coordinator.js';
import { canonicalStoragePathSync } from './canonical-storage-path.js';
import { getSqliteDatabaseCtor } from './sqlite-native.js';
import { measureLifecycleSync } from '../lifecycle-timing.js';

type DatabaseLike = {
  prepare: (sql: string) => { run: (...args: any[]) => any; get: (...args: any[]) => any; all: (...args: any[]) => any };
  exec: (sql: string) => void;
  close: () => void;
  transaction?: (fn: any) => any;
};

export interface DatabaseRecoveryResult { strategy: 'rebuilt' | 'recreated-empty' | 'reused'; backupPaths: string[]; error?: string; }
export const SQLITE_BUSY_TIMEOUT_MS = 5000;
export const SQLITE_WAL_AUTOCHECKPOINT_PAGES = 1000;
export const DATABASE_CLOSED_MESSAGE = 'Memory session has shut down';
export const isDatabaseClosedError = (error: unknown): boolean => error instanceof Error && error.message === DATABASE_CLOSED_MESSAGE;

export class DatabaseManager {
  private db: DatabaseLike | null = null;
  private readonly displayDbPath: string;
  private canonicalDbPath: string | null = null;
  private lastRecovery: DatabaseRecoveryResult | null = null;
  private openGuard: (() => void) | null = null;

  constructor(memoryDir: string) { this.displayDbPath = path.join(memoryDir, 'sessions.db'); }
  private get dbPath(): string { return (this.canonicalDbPath ??= canonicalStoragePathSync(this.displayDbPath)); }
  setOpenGuard(guard: (() => void) | null): void { this.openGuard = guard; }
  getLastRecovery(): DatabaseRecoveryResult | null { return this.lastRecovery; }
  getPath(): string { return this.displayDbPath; }
  exists(): boolean { return fs.existsSync(this.dbPath); }

  static isCorruptionError(err: unknown): boolean {
    if (!err) return false;
    const code = typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
    if (code === 'SQLITE_CORRUPT' || code === 'SQLITE_NOTADB') return true;
    return /database disk image is malformed|file is not a database|database schema is corrupt|malformed database schema|btreeinitpage|sqlite_corrupt|sqlite_notadb/.test((err instanceof Error ? err.message : String(err)).toLowerCase());
  }

  getDb(): DatabaseLike {
    if (!this.db) { this.openGuard?.(); this.db = this.open(); }
    return this.db;
  }

  withCorruptionRecovery<T>(op: () => T): T {
    try { return op(); } catch (err) {
      if (!DatabaseManager.isCorruptionError(err)) throw err;
      this.recoverFromCorruption(err);
      return op();
    }
  }

  recoverFromCorruption(cause?: unknown): DatabaseRecoveryResult {
    this.close();
    const coordinator = AtomicLockCoordinator.shared(path.join(path.dirname(this.dbPath), '.pi-hermes-locks.sqlite'));
    const lockKey = `recovery:${this.dbPath}`, deadline = Date.now() + 5000;
    let lease = coordinator.tryAcquire(lockKey, { staleMs: 300_000 });
    while (!lease) {
      if (Date.now() >= deadline) throw new Error(`SQLite recovery already in progress for ${this.displayDbPath}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(50, Math.max(1, deadline - Date.now())));
      lease = coordinator.tryAcquire(lockKey, { staleMs: 300_000 });
    }
    try {
      if (this.isHealthy()) return (this.lastRecovery = { strategy: 'reused', backupPaths: [] });
      const base = `${this.dbPath}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
      const backupPaths: string[] = [];
      for (const suffix of ['', '-wal', '-shm']) {
        const src = `${this.dbPath}${suffix}`, dst = `${base}${suffix}`;
        if (!fs.existsSync(src)) continue;
        fs.rmSync(dst, { force: true });
        fs.renameSync(src, dst);
        backupPaths.push(dst);
      }
      const verified = this.openUnchecked();
      try { verified.close(); } catch {}
      return (this.lastRecovery = { strategy: 'recreated-empty', backupPaths, error: cause instanceof Error ? cause.message : String(cause ?? 'unknown corruption') });
    } finally { lease.release(); }
  }

  private open(): DatabaseLike {
    return measureLifecycleSync('database.open', () => {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
      try { return this.openUnchecked(); } catch (err) {
        if (!DatabaseManager.isCorruptionError(err)) throw err;
        this.recoverFromCorruption(err);
        return this.openUnchecked();
      }
    });
  }

  private openUnchecked(): DatabaseLike {
    const db = new (getSqliteDatabaseCtor())(this.dbPath) as DatabaseLike;
    try {
      db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}; PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = ${SQLITE_WAL_AUTOCHECKPOINT_PAGES}; PRAGMA journal_size_limit = 5242880; PRAGMA foreign_keys = ON;`);
      db.exec(SCHEMA_SQL);
      return db;
    } catch (err) { try { db.close(); } catch {} throw err; }
  }

  private isHealthy(): boolean {
    if (!fs.existsSync(this.dbPath) || fs.statSync(this.dbPath).size === 0) return false;
    let db: DatabaseLike | null = null;
    try {
      db = new (getSqliteDatabaseCtor())(this.dbPath) as DatabaseLike;
      const rows = db.prepare('PRAGMA quick_check').all() as Record<string, unknown>[];
      return rows.length > 0 && rows.every((r) => String(Object.values(r)[0] ?? '').toLowerCase() === 'ok');
    } catch { return false; } finally { try { db?.close(); } catch {} }
  }

  close(): void {
    const db = this.db;
    if (!db) return;
    try { measureLifecycleSync('database.checkpoint', () => db.exec('PRAGMA wal_checkpoint(TRUNCATE)')); } catch {}
    try { db.close(); } catch {}
    this.db = null;
  }

  getStats(): { sessions: number; messages: number } {
    const db = this.getDb();
    return {
      sessions: (db.prepare('SELECT COUNT(*) as count FROM sessions').get() as { count: number }).count,
      messages: (db.prepare('SELECT COUNT(*) as count FROM messages').get() as { count: number }).count,
    };
  }
}
