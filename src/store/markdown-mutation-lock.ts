import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AtomicLockCoordinator, type AtomicLockLease } from "./atomic-lock-coordinator.js";
import { canonicalStoragePathSync } from "./canonical-storage-path.js";

export async function canonicalMarkdownIdentity(filePath: string): Promise<string> {
  return canonicalStoragePathSync(filePath);
}

export async function acquireMarkdownMutationLock(filePath: string): Promise<AtomicLockLease> {
  const identity = canonicalStoragePathSync(filePath);
  const coordinator = AtomicLockCoordinator.shared(path.join(path.dirname(identity), ".pi-claude-locks.sqlite"));
  const lockKey = `mutation:${identity}`;
  const deadline = Date.now() + (path.basename(identity) === ".history-mutation" ? 15_000 : 5_000);
  let waitMs = 15;
  while (true) {
    const lease = coordinator.tryAcquire(lockKey, { staleMs: 300_000 });
    if (lease) return lease;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`Memory mutation already in progress for ${identity}`);
    await delay(Math.min(waitMs, remaining));
    waitMs = waitMs === 15 ? 50 : 100;
  }
}

export async function withMarkdownMutationLock<T>(filePath: string, operation: () => Promise<T> | T): Promise<T> {
  const lease = await acquireMarkdownMutationLock(filePath);
  try { return await operation(); } finally { lease.release(); }
}
