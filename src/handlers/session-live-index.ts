import { isDatabaseClosedError, type DatabaseManager } from '../store/db.js';
import { indexLiveSession } from '../store/session-indexer.js';

const SESSION_LIVE_INDEX_DELAY_MS = 50;
const SESSION_LIVE_INDEX_SHUTDOWN_TIMEOUT_MS = 5000;

export interface SessionLiveIndexState { promise: Promise<void> | null; closed?: boolean; }
export function closeLiveSessionIndex(state: SessionLiveIndexState): void { state.closed = true; }
export function reportLiveSessionIndexError(error: unknown, warn: (message: string) => void): void {
  if (!isDatabaseClosedError(error)) warn(`⚠️ Live session indexing failed: ${error instanceof Error ? error.message : String(error)}`);
}

interface ScheduleLiveSessionIndexOptions {
  state: SessionLiveIndexState;
  setTimeoutFn?: (cb: () => void, ms: number) => unknown;
  indexLiveSessionFn?: typeof indexLiveSession;
  delayMs?: number;
  onError?: (error: unknown) => void;
}

export function scheduleLiveSessionIndex(dbManager: DatabaseManager, sessionManager: Parameters<typeof indexLiveSession>[1], options: ScheduleLiveSessionIndexOptions): boolean {
  const { state } = options;
  if (state.closed || state.promise) return false;
  state.promise = new Promise<void>((resolve) => {
    (options.setTimeoutFn ?? setTimeout)(() => {
      try { dbManager.withCorruptionRecovery(() => (options.indexLiveSessionFn ?? indexLiveSession)(dbManager, sessionManager)); }
      catch (err) { try { options.onError?.(err); } catch {} }
      finally { state.promise = null; resolve(); }
    }, options.delayMs ?? SESSION_LIVE_INDEX_DELAY_MS);
  });
  return true;
}

export async function waitForLiveSessionIndex(state: SessionLiveIndexState, timeoutMs = SESSION_LIVE_INDEX_SHUTDOWN_TIMEOUT_MS): Promise<boolean> {
  if (!state.promise) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([state.promise.then(() => true), new Promise<boolean>((r) => { timer = setTimeout(() => r(false), timeoutMs); })]); }
  finally { if (timer) clearTimeout(timer); }
}
