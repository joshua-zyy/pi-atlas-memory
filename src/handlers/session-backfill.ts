import { measureLifecycleSync } from '../lifecycle-timing.js';
import type { DatabaseManager } from '../store/db.js';
import { indexChangedSessions, needsBackfill, touchBackfillTimestamp, type BulkIndexResult } from '../store/session-indexer.js';

export const SESSION_BACKFILL_SHUTDOWN_TIMEOUT_MS = 5000;
export const SESSION_BACKFILL_MAX_FILES = 50;

type NotifyLevel = 'info' | 'warning' | 'error';
type NotifyFn = (message: string, level: NotifyLevel) => void;
export interface SessionBackfillState { inProgress: boolean; promise: Promise<void> | null; }
export const sessionBackfillState: SessionBackfillState = { inProgress: false, promise: null };

export interface ScheduleSessionBackfillOptions {
  notify?: NotifyFn; state?: SessionBackfillState; setTimeoutFn?: (cb: () => void, ms: number) => unknown;
  needsBackfillFn?: typeof needsBackfill; indexSessionsFn?: typeof indexChangedSessions;
  maxFilesToIndex?: number; sessionIndexExclude?: string[]; touchBackfillTimestampFn?: typeof touchBackfillTimestamp; retentionCutoffMs?: number;
}

const notifySafe = (notify: NotifyFn | undefined, msg: string, level: NotifyLevel) => { try { notify?.(msg, level); } catch {} };
const formatResult = (r: BulkIndexResult) =>
  `🧠 Session backfill complete: ${r.sessionsIndexed} indexed, ${r.sessionsSkipped} skipped, ${r.messagesIndexed} messages${r.errors.length ? ` (${r.errors.length} file error${r.errors.length === 1 ? '' : 's'})` : ''}${(r.nonSessionSkipped ?? 0) > 0 ? ` (${r.nonSessionSkipped} non-session files skipped)` : ''}${r.reachedLimit ? ' (startup limit reached)' : ''}.`;

export function scheduleSessionBackfill(dbManager: DatabaseManager, sessionsDir: string, options: ScheduleSessionBackfillOptions = {}): boolean {
  const state = options.state ?? sessionBackfillState, retentionCutoffMs = options.retentionCutoffMs ?? 0;
  if (state.inProgress) return false;
  try {
    if (!measureLifecycleSync('session-backfill.check', () => (options.needsBackfillFn ?? needsBackfill)(dbManager, sessionsDir, undefined, retentionCutoffMs, options.sessionIndexExclude))) return false;
  } catch (err) {
    notifySafe(options.notify, `⚠️ Session backfill check failed: ${err instanceof Error ? err.message : String(err)}`, 'warning');
    return false;
  }
  state.inProgress = true;
  state.promise = new Promise<void>((resolve) => {
    (options.setTimeoutFn ?? setTimeout)(() => {
      measureLifecycleSync('session-backfill.callback', () => {
        try {
          const res = (options.indexSessionsFn ?? indexChangedSessions)(dbManager, sessionsDir, { maxFilesToIndex: options.maxFilesToIndex ?? SESSION_BACKFILL_MAX_FILES, retentionCutoffMs, excludeDirs: options.sessionIndexExclude });
          if (!res.reachedLimit) (options.touchBackfillTimestampFn ?? touchBackfillTimestamp)(dbManager);
          notifySafe(options.notify, formatResult(res), res.errors.length > 0 || res.reachedLimit ? 'warning' : 'info');
        } catch (err) {
          notifySafe(options.notify, `⚠️ Session backfill failed: ${err instanceof Error ? err.message : String(err)}`, 'warning');
        } finally { state.inProgress = false; state.promise = null; resolve(); }
      });
    }, 0);
  });
  return true;
}

export async function joinSessionBackfill(state: SessionBackfillState = sessionBackfillState): Promise<void> { await state.promise; }

export async function waitForSessionBackfill(timeoutMs = SESSION_BACKFILL_SHUTDOWN_TIMEOUT_MS, state: SessionBackfillState = sessionBackfillState): Promise<boolean> {
  if (!state.inProgress || !state.promise) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([state.promise.then(() => true), new Promise<boolean>((r) => { timer = setTimeout(() => r(false), timeoutMs); })]); }
  finally { if (timer) clearTimeout(timer); }
}
