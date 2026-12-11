import fs from 'node:fs';
import { DEFAULT_MAX_MESSAGE_CONTENT_LENGTH } from '../constants.js';
import { DatabaseManager } from './db.js';
import { extractTextContent, extractToolCalls, getSessionFiles, isSessionFile, parseSessionFile, projectNameFromCwd, type ParsedSession } from './session-parser.js';

export const LAST_SESSION_BACKFILL_KEY = 'last_session_backfill';
export const SESSION_BACKFILL_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface IndexResult { sessionId: string; messagesIndexed: number; skipped: boolean; }
export interface BulkIndexResult {
  sessionsProcessed: number; sessionsIndexed: number; sessionsSkipped: number; messagesIndexed: number;
  errors: string[]; reachedLimit?: boolean; expiredSkipped?: number; nonSessionSkipped?: number;
}
export interface IncrementalIndexOptions { projectDir?: string; maxFilesToIndex?: number; retentionCutoffMs?: number; excludeDirs?: string[]; }

interface SessionFileMetadata { path: string; size: number; mtimeMs: number; }
type SessionManagerSnapshot = { getHeader: () => { id: string; timestamp: string; cwd: string } | null; getEntries: () => unknown[]; getSessionFile?: () => string | undefined };

const isWithinRetention = (mtimeMs: number, cutoff?: number) => !cutoff || mtimeMs >= cutoff;
const fileMeta = (filePath: string): SessionFileMetadata => { const st = fs.statSync(filePath); return { path: filePath, size: st.size, mtimeMs: Math.trunc(st.mtimeMs) }; };
const matchesStored = (dbManager: DatabaseManager, meta: SessionFileMetadata): boolean => {
  const row = dbManager.getDb().prepare('SELECT size, mtime_ms FROM session_files WHERE path = ?').get(meta.path) as { size: number; mtime_ms: number } | undefined;
  return Boolean(row && row.size === meta.size && row.mtime_ms === meta.mtimeMs);
};
const emptyResult = (): BulkIndexResult => ({ sessionsProcessed: 0, sessionsIndexed: 0, sessionsSkipped: 0, messagesIndexed: 0, errors: [] });

export function truncateMessageContent(content: string, maxLength = DEFAULT_MAX_MESSAGE_CONTENT_LENGTH): string {
  if (content.length <= maxLength) return content;
  const notice = `\n... (truncated, ${content.length} chars total)\n`, keep = Math.max(0, maxLength - notice.length);
  const pre = Math.ceil(keep / 2), suf = Math.floor(keep / 2);
  return `${content.slice(0, pre)}${notice}${suf > 0 ? content.slice(-suf) : ''}`;
}

function writeSessionRows(db: ReturnType<DatabaseManager['getDb']>, session: ParsedSession): IndexResult {
  const existing = db.prepare('SELECT id FROM sessions WHERE id = ?').get(session.id);
  const countMsgs = () => (db.prepare('SELECT COUNT(*) as count FROM messages WHERE session_id = ?').get(session.id) as { count: number }).count;
  const before = countMsgs();
  db.prepare('INSERT OR IGNORE INTO sessions (id, project, cwd, started_at, ended_at, message_count) VALUES (?, ?, ?, ?, ?, ?)')
    .run(session.id, session.project, session.cwd, session.startedAt, session.endedAt, session.messages.length);
  const insertMsg = db.prepare('INSERT OR IGNORE INTO messages (id, session_id, role, content, timestamp, tool_calls) VALUES (?, ?, ?, ?, ?, ?)');
  for (const m of session.messages) insertMsg.run(m.id, session.id, m.role, truncateMessageContent(m.content), m.timestamp, m.toolCalls ? JSON.stringify(m.toolCalls) : null);
  db.prepare('UPDATE sessions SET project = ?, cwd = ?, ended_at = COALESCE(?, ended_at), message_count = (SELECT COUNT(*) FROM messages WHERE session_id = ?) WHERE id = ?')
    .run(session.project, session.cwd, session.endedAt, session.id, session.id);
  const messagesIndexed = countMsgs() - before;
  return { sessionId: session.id, messagesIndexed, skipped: Boolean(existing) && messagesIndexed === 0 };
}

export function indexSession(dbManager: DatabaseManager, session: ParsedSession): IndexResult {
  return dbManager.withCorruptionRecovery(() => {
    const db = dbManager.getDb();
    return db.transaction ? db.transaction(() => writeSessionRows(db, session))() : writeSessionRows(db, session);
  });
}

export function parseSessionManagerSnapshot(sm: SessionManagerSnapshot): ParsedSession | null {
  const header = sm.getHeader();
  if (!header?.id || !header.cwd || !header.timestamp) return null;
  const messages: ParsedSession['messages'] = [];
  for (const raw of sm.getEntries()) {
    const e = raw as Record<string, any>;
    if (e?.type !== 'message' || typeof e.id !== 'string' || typeof e.timestamp !== 'string' || !e.message) continue;
    const role = e.message.role;
    if (role !== 'user' && role !== 'assistant' && role !== 'system') continue;
    const content = extractTextContent(e.message.content);
    if (content) messages.push({ id: e.id, role, content, timestamp: e.timestamp, toolCalls: role === 'assistant' ? extractToolCalls(e.message.content) : undefined });
  }
  return { id: header.id, project: projectNameFromCwd(header.cwd), cwd: header.cwd, startedAt: header.timestamp, endedAt: null, messages };
}

export const indexCurrentSession = (dbManager: DatabaseManager, sm: SessionManagerSnapshot): IndexResult | null => {
  const session = parseSessionManagerSnapshot(sm);
  return session ? indexSession(dbManager, session) : null;
};

export function indexLiveSession(dbManager: DatabaseManager, sm: SessionManagerSnapshot): IndexResult | null {
  return dbManager.withCorruptionRecovery(() => {
    const sessionFile = sm.getSessionFile?.();
    if (sm.getSessionFile && !sessionFile) return null;
    if (sessionFile && fs.existsSync(sessionFile)) {
      const session = parseSessionFile(sessionFile);
      if (session) { const res = indexSession(dbManager, session); upsertSessionFileMetadata(dbManager, sessionFile, session.id); return res; }
    }
    return indexCurrentSession(dbManager, sm);
  });
}

export function upsertSessionFileMetadata(dbManager: DatabaseManager, filePath: string, sessionId: string, meta = fileMeta(filePath), indexedAt = new Date()): void {
  dbManager.getDb().prepare(`INSERT INTO session_files (path, session_id, size, mtime_ms, indexed_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET session_id = excluded.session_id, size = excluded.size, mtime_ms = excluded.mtime_ms, indexed_at = excluded.indexed_at`)
    .run(meta.path, sessionId, meta.size, meta.mtimeMs, indexedAt.toISOString());
}

function indexOneFile(dbManager: DatabaseManager, file: string, result: BulkIndexResult, sniffed = false): void {
  if (!sniffed && !isSessionFile(file)) { result.nonSessionSkipped = (result.nonSessionSkipped ?? 0) + 1; return; }
  result.sessionsProcessed++;
  const session = parseSessionFile(file);
  if (!session) { result.errors.push(`Failed to parse: ${file}`); return; }
  const res = indexSession(dbManager, session);
  upsertSessionFileMetadata(dbManager, file, session.id);
  if (res.skipped) result.sessionsSkipped++; else { result.sessionsIndexed++; result.messagesIndexed += res.messagesIndexed; }
}

export function indexAllSessions(dbManager: DatabaseManager, sessionsDir: string, projectDir?: string, retentionCutoffMs = 0, excludeDirs: string[] = []): BulkIndexResult {
  const result = emptyResult();
  let expiredSkipped = 0;
  for (const file of getSessionFiles(sessionsDir, projectDir, excludeDirs)) {
    if (retentionCutoffMs > 0) { try { if (!isWithinRetention(fileMeta(file).mtimeMs, retentionCutoffMs)) { expiredSkipped++; continue; } } catch {} }
    try { indexOneFile(dbManager, file, result); } catch (err) { result.errors.push(`Error indexing ${file}: ${err instanceof Error ? err.message : String(err)}`); }
  }
  if (expiredSkipped > 0) result.expiredSkipped = expiredSkipped;
  return result;
}

export function indexChangedSessions(dbManager: DatabaseManager, sessionsDir: string, options: IncrementalIndexOptions = {}): BulkIndexResult {
  const maxFiles = options.maxFilesToIndex ?? 50, result = emptyResult(), changed: SessionFileMetadata[] = [];
  for (const file of getSessionFiles(sessionsDir, options.projectDir, options.excludeDirs)) {
    try {
      const meta = fileMeta(file);
      if (!isWithinRetention(meta.mtimeMs, options.retentionCutoffMs)) continue;
      if (matchesStored(dbManager, meta)) { result.sessionsSkipped++; continue; }
      if (!isSessionFile(file)) { result.nonSessionSkipped = (result.nonSessionSkipped ?? 0) + 1; continue; }
      changed.push(meta);
    } catch (err) { result.errors.push(`Error indexing ${file}: ${err instanceof Error ? err.message : String(err)}`); }
  }
  changed.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const toIndex = changed.slice(0, maxFiles);
  if (changed.length > maxFiles) result.reachedLimit = true;
  if (!toIndex.length) return result;

  const parsedBatch: Array<{ meta: SessionFileMetadata; session: ParsedSession }> = [];
  for (const meta of toIndex) {
    result.sessionsProcessed++;
    try {
      const session = parseSessionFile(meta.path);
      if (!session) { result.errors.push(`Failed to parse: ${meta.path}`); continue; }
      parsedBatch.push({ meta, session });
    } catch (err) {
      result.errors.push(`Error indexing ${meta.path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (!parsedBatch.length) return result;

  const indexedAt = new Date().toISOString();
  const batchCounts = dbManager.withCorruptionRecovery(() => {
    const db = dbManager.getDb();
    const upsertMeta = db.prepare(`INSERT INTO session_files (path, session_id, size, mtime_ms, indexed_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET session_id = excluded.session_id, size = excluded.size, mtime_ms = excluded.mtime_ms, indexed_at = excluded.indexed_at`);
    const writeBatch = () => {
      let skipped = 0, indexed = 0, messages = 0;
      for (const { meta, session } of parsedBatch) {
        const res = writeSessionRows(db, session);
        upsertMeta.run(meta.path, session.id, meta.size, meta.mtimeMs, indexedAt);
        if (res.skipped) skipped++;
        else { indexed++; messages += res.messagesIndexed; }
      }
      return { skipped, indexed, messages };
    };
    return db.transaction ? db.transaction(writeBatch)() : writeBatch();
  });
  result.sessionsSkipped += batchCounts.skipped;
  result.sessionsIndexed += batchCounts.indexed;
  result.messagesIndexed += batchCounts.messages;
  return result;
}

export function needsBackfill(dbManager: DatabaseManager, sessionsDir: string, now = new Date(), retentionCutoffMs = 0, excludeDirs: string[] = []): boolean {
  let hasRetained = false;
  for (const file of getSessionFiles(sessionsDir, undefined, excludeDirs, false)) {
    try {
      const meta = fileMeta(file);
      if (retentionCutoffMs > 0 && !isWithinRetention(meta.mtimeMs, retentionCutoffMs)) continue;
      hasRetained = true;
      if (!matchesStored(dbManager, meta) && isSessionFile(file)) return true;
    } catch { return true; }
  }
  if (retentionCutoffMs > 0 && !hasRetained) return false;
  const row = dbManager.getDb().prepare('SELECT value FROM extension_metadata WHERE key = ?').get(LAST_SESSION_BACKFILL_KEY) as { value: string } | undefined;
  const parsed = row?.value ? Date.parse(row.value) : NaN;
  return !(Number.isFinite(parsed) && now.getTime() - parsed < SESSION_BACKFILL_INTERVAL_MS);
}

export function touchBackfillTimestamp(dbManager: DatabaseManager, timestamp = new Date()): void {
  dbManager.getDb().prepare('INSERT INTO extension_metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(LAST_SESSION_BACKFILL_KEY, timestamp.toISOString());
}
