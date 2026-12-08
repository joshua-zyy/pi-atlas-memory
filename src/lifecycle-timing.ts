export interface LifecycleTimingOptions {
  enabled?: boolean;
  now?: () => number;
  log?: (line: string) => void;
}

function record(label: string, startedAt: number, options: LifecycleTimingOptions): void {
  try {
    (options.log ?? ((l) => console.error(l)))(`[pi-hermes-memory timing] ${label}: ${Math.max(0, Math.round((options.now ?? Date.now)() - startedAt))}ms`);
  } catch {}
}

export function measureLifecycleSync<T>(label: string, op: () => T, options: LifecycleTimingOptions = {}): T {
  if (!(options.enabled ?? process.env.PI_TIMING === "1")) return op();
  const startedAt = (options.now ?? Date.now)();
  try { return op(); } finally { record(label, startedAt, options); }
}

export async function measureLifecycle<T>(label: string, op: () => Promise<T>, options: LifecycleTimingOptions = {}): Promise<T> {
  if (!(options.enabled ?? process.env.PI_TIMING === "1")) return op();
  const startedAt = (options.now ?? Date.now)();
  try { return await op(); } finally { record(label, startedAt, options); }
}
