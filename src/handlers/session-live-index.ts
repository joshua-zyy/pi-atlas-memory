import { measureLifecycleSync } from '../lifecycle-timing.js';
import { isDatabaseClosedError, type DatabaseManager } from '../store/db.js';
import { indexLiveSession } from '../store/session-indexer.js';

export const SESSION_LIVE_INDEX_DELAY_MS = 50;
export const SESSION_LIVE_INDEX_SHUTDOWN_TIMEOUT_MS = 5000;

export interface SessionLiveIndexState { inProgress: boolean; promise: Promise<void> | null; closed?: boolean; }
export const sessionLiveIndexState: SessionLiveIndexState = { inProgress: false, promise: null };
export function closeLiveSessionIndex(state: SessionLiveIndexState = sessionLiveIndexState): void { state.closed = true; }
export function reportLiveSessionIndexError(error: unknown, warn: (message: string) => void): void {
  if (!isDatabaseClosedError(error)) warn(`⚠️ Live session indexing failed: ${error instanceof Error ? error.message : String(error)}`);
}

export interface ScheduleLiveSessionIndexOptions {
  state?: SessionLiveIndexState; setTimeoutFn?: (cb: () => void, ms: number) => unknown;
  indexLiveSessionFn?: typeof indexLiveSession; delayMs?: number; onError?: (error: unknown) => void;
}

export function scheduleLiveSessionIndex(dbManager: DatabaseManager, sessionManager: Parameters<typeof indexLiveSession>[1], options: ScheduleLiveSessionIndexOptions = {}): boolean {
  const state = options.state ?? sessionLiveIndexState;
  if (state.closed || state.inProgress) return false;
  state.inProgress = true;
  state.promise = new Promise<void>((resolve) => {
    (options.setTimeoutFn ?? setTimeout)(() => {
      measureLifecycleSync('live-index.callback', () => {
        try { dbManager.withCorruptionRecovery(() => (options.indexLiveSessionFn ?? indexLiveSession)(dbManager, sessionManager)); }
        catch (err) { try { options.onError?.(err); } catch {} }
        finally { state.inProgress = false; state.promise = null; resolve(); }
      });
    }, options.delayMs ?? SESSION_LIVE_INDEX_DELAY_MS);
  });
  return true;
}

export async function waitForLiveSessionIndex(timeoutMs = SESSION_LIVE_INDEX_SHUTDOWN_TIMEOUT_MS, state: SessionLiveIndexState = sessionLiveIndexState): Promise<boolean> {
  if (!state.inProgress || !state.promise) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([state.promise.then(() => true), new Promise<boolean>((r) => { timer = setTimeout(() => r(false), timeoutMs); })]); }
  finally { if (timer) clearTimeout(timer); }
}
