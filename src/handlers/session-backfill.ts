import type { DatabaseManager } from '../store/db.js';
import { indexChangedSessions, needsBackfill, touchBackfillTimestamp, type BulkIndexResult } from '../store/session-indexer.js';

const SESSION_BACKFILL_MAX_FILES = 200;

type NotifyLevel = 'info' | 'warning' | 'error';
type NotifyFn = (message: string, level: NotifyLevel) => void;
export interface SessionBackfillState { promise: Promise<void> | null; }

interface ScheduleSessionBackfillOptions {
  state: SessionBackfillState;
  notify?: NotifyFn;
  setTimeoutFn?: (cb: () => void, ms: number) => unknown;
  needsBackfillFn?: typeof needsBackfill;
  indexSessionsFn?: typeof indexChangedSessions;
  maxFilesToIndex?: number;
  touchBackfillTimestampFn?: typeof touchBackfillTimestamp;
}

const notifySafe = (notify: NotifyFn | undefined, msg: string, level: NotifyLevel) => {
  try { notify?.(msg, level); }
  catch { /* UI notification errors must not interrupt the backfill. */ }
};
const formatResult = (r: BulkIndexResult) =>
  `🧠 Session backfill complete: ${r.sessionsIndexed} indexed, ${r.sessionsSkipped} skipped, ${r.messagesIndexed} messages${r.errors.length ? ` (${r.errors.length} file error${r.errors.length === 1 ? '' : 's'})` : ''}${(r.nonSessionSkipped ?? 0) > 0 ? ` (${r.nonSessionSkipped} non-session files skipped)` : ''}${r.reachedLimit ? ' (startup limit reached)' : ''}.`;

export function scheduleSessionBackfill(dbManager: DatabaseManager, sessionsDir: string, options: ScheduleSessionBackfillOptions): boolean {
  const { state } = options;
  if (state.promise) return false;
  try {
    if (!(options.needsBackfillFn ?? needsBackfill)(dbManager, sessionsDir)) return false;
  } catch (err) {
    notifySafe(options.notify, `⚠️ Session backfill check failed: ${err instanceof Error ? err.message : String(err)}`, 'warning');
    return false;
  }
  state.promise = new Promise<void>((resolve) => {
    (options.setTimeoutFn ?? setTimeout)(() => {
      try {
        const res = (options.indexSessionsFn ?? indexChangedSessions)(dbManager, sessionsDir, { maxFilesToIndex: options.maxFilesToIndex ?? SESSION_BACKFILL_MAX_FILES });
        if (!res.reachedLimit) (options.touchBackfillTimestampFn ?? touchBackfillTimestamp)(dbManager);
        notifySafe(options.notify, formatResult(res), res.errors.length > 0 || res.reachedLimit ? 'warning' : 'info');
      } catch (err) {
        notifySafe(options.notify, `⚠️ Session backfill failed: ${err instanceof Error ? err.message : String(err)}`, 'warning');
      } finally { state.promise = null; resolve(); }
    }, 0);
  });
  return true;
}

export async function joinSessionBackfill(state: SessionBackfillState): Promise<void> { await state.promise; }
