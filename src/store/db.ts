import path from 'node:path';
import fs from 'node:fs';
import { SCHEMA_SQL } from './schema.js';
import { AtomicLockCoordinator } from './atomic-lock-coordinator.js';
import { canonicalStoragePathSync } from './canonical-storage-path.js';
import { getSqliteDatabaseCtor } from './sqlite-native.js';
import { measureLifecycleSync } from '../lifecycle-timing.js';

type DatabaseLike = {
  prepare: (sql: string) => {
    run: (...args: any[]) => any;
    get: (...args: any[]) => any;
    all: (...args: any[]) => any;
    iterate?: () => Iterable<Record<string, unknown>>;
  };
  exec: (sql: string) => void;
  close: () => void;
  transaction?: (fn: any) => any;
};
type DatabaseCtor = new (dbPath: string, options?: { readonly: true }) => DatabaseLike;

export interface DatabaseRecoveryResult {
  strategy: 'rebuilt' | 'recreated-empty' | 'reused';
  backupPaths: string[];
  recoveredRows?: Record<string, number>;
  error?: string;
}

const RECOVERY_TABLES = [
  ['extension_metadata', 'SELECT key, value FROM extension_metadata NOT INDEXED',
    'INSERT INTO extension_metadata (key, value) VALUES (?, ?)'],
  ['sessions', 'SELECT id, project, cwd, started_at, ended_at, message_count FROM sessions NOT INDEXED',
    'INSERT INTO sessions (id, project, cwd, started_at, ended_at, message_count) VALUES (?, ?, ?, ?, ?, ?)'],
  ['messages', 'SELECT id, session_id, role, content, timestamp, tool_calls FROM messages NOT INDEXED',
    'INSERT INTO messages (id, session_id, role, content, timestamp, tool_calls) VALUES (?, ?, ?, ?, ?, ?)'],
  ['session_files', 'SELECT path, session_id, size, mtime_ms, indexed_at FROM session_files NOT INDEXED',
    'INSERT INTO session_files (path, session_id, size, mtime_ms, indexed_at) VALUES (?, ?, ?, ?, ?)'],
] as const;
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
      const hasSource = Boolean(fs.statSync(this.dbPath, { throwIfNoEntry: false })?.size);
      if (hasSource && this.isHealthy()) return (this.lastRecovery = { strategy: 'reused', backupPaths: [] });
      const tempPath = `${this.dbPath}.rebuild-${lease.token}.tmp`;
      try {
        let recoveredRows: Record<string, number> | undefined;
        let rebuildError = cause;
        if (hasSource) {
          try { recoveredRows = this.rebuildFromReadableRows(tempPath); } catch (err) {
            if (!DatabaseManager.isCorruptionError(err)) throw err;
            rebuildError = err;
          }
        }

        const backupBase = `${this.dbPath}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}-${lease.token}`;
        // Copying may outlive the lease. Check its token and refresh the expiry
        // before touching the original files, including on the empty fallback.
        if (!lease.renew()) throw new Error(`SQLite recovery lease lost for ${this.displayDbPath}; another process took over`);
        const backupPaths = this.replaceCorruptDatabase(backupBase, recoveredRows ? tempPath : undefined);
        this.openUnchecked().close();
        return (this.lastRecovery = recoveredRows
          ? { strategy: 'rebuilt', backupPaths, recoveredRows }
          : { strategy: 'recreated-empty', backupPaths, error: rebuildError instanceof Error ? rebuildError.message : String(rebuildError ?? 'unknown corruption') });
      } finally { fs.rmSync(tempPath, { force: true }); }
    } finally { lease.release(); }
  }

  private rebuildFromReadableRows(tempPath: string): Record<string, number> {
    const Database = getSqliteDatabaseCtor() as DatabaseCtor;
    const source = new Database(this.dbPath, { readonly: true });
    try {
      const target = new Database(tempPath);
      try {
        source.exec('BEGIN');
        // The fresh schema creates secondary indexes and populates FTS via the
        // message insert trigger; never read those structures from the old file.
        target.exec(`PRAGMA foreign_keys = ON; ${SCHEMA_SQL} BEGIN;`);
        const counts: Record<string, number> = {};
        for (const [table, selectSql, insertSql] of RECOVERY_TABLES) {
          const read = source.prepare(selectSql);
          const insert = target.prepare(insertSql);
          let count = 0;
          for (const row of read.iterate?.() ?? read.all()) {
            insert.run(...Object.values(row));
            count++;
          }
          counts[table] = count;
        }
        target.exec('COMMIT');
        return counts;
      } finally { target.close(); }
    } finally { source.close(); }
  }

  private replaceCorruptDatabase(backupBase: string, tempPath?: string): string[] {
    const moved: string[] = [];
    try {
      for (const suffix of ['', '-wal', '-shm']) {
        if (!fs.existsSync(`${this.dbPath}${suffix}`)) continue;
        fs.renameSync(`${this.dbPath}${suffix}`, `${backupBase}${suffix}`);
        moved.push(suffix);
      }
      if (tempPath) fs.renameSync(tempPath, this.dbPath);
      return moved.map((suffix) => `${backupBase}${suffix}`);
    } catch (err) {
      for (const suffix of moved.reverse()) fs.renameSync(`${backupBase}${suffix}`, `${this.dbPath}${suffix}`);
      throw err;
    }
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
    const db = new (getSqliteDatabaseCtor() as DatabaseCtor)(this.dbPath);
    try {
      db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}; PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = ${SQLITE_WAL_AUTOCHECKPOINT_PAGES}; PRAGMA journal_size_limit = 5242880; PRAGMA foreign_keys = ON;`);
      db.exec(SCHEMA_SQL);
      return db;
    } catch (err) {
      db.close();
      throw err;
    }
  }

  private isHealthy(): boolean {
    let db: DatabaseLike | null = null;
    try {
      db = new (getSqliteDatabaseCtor() as DatabaseCtor)(this.dbPath, { readonly: true });
      // Unlike quick_check, integrity_check detects missing index entries too.
      const rows = db.prepare('PRAGMA integrity_check').all() as Record<string, unknown>[];
      return rows.length > 0 && rows.every((r) => String(Object.values(r)[0] ?? '').toLowerCase() === 'ok');
    } catch (err) {
      if (DatabaseManager.isCorruptionError(err)) return false;
      throw err;
    } finally { db?.close(); }
  }

  close(): void {
    const db = this.db;
    if (!db) return;
    this.db = null;
    try {
      measureLifecycleSync('database.checkpoint', () => db.exec('PRAGMA wal_checkpoint(TRUNCATE)'));
    } catch (err) {
      if (!DatabaseManager.isCorruptionError(err)) throw err;
    } finally {
      db.close();
    }
  }

  getStats(): { sessions: number; messages: number } {
    const db = this.getDb();
    return {
      sessions: (db.prepare('SELECT COUNT(*) as count FROM sessions').get() as { count: number }).count,
      messages: (db.prepare('SELECT COUNT(*) as count FROM messages').get() as { count: number }).count,
    };
  }
}
