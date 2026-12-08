import path from "node:path";
import { AtomicLockCoordinator, type AtomicLockLease } from "./atomic-lock-coordinator.js";
import { canonicalStoragePathSync } from "./canonical-storage-path.js";

export async function canonicalMarkdownIdentity(filePath: string): Promise<string> {
  return canonicalStoragePathSync(filePath);
}

export async function acquireMarkdownMutationLock(filePath: string): Promise<AtomicLockLease> {
  const identity = canonicalStoragePathSync(filePath);
  const coordinator = AtomicLockCoordinator.shared(path.join(path.dirname(identity), ".pi-claude-locks.sqlite"));
  const lockKey = `mutation:${identity}`;
  const deadline = Date.now() + 5_000;
  for (let lease = coordinator.tryAcquire(lockKey, { staleMs: 300_000 }); ; lease = coordinator.tryAcquire(lockKey, { staleMs: 300_000 })) {
    if (lease) return lease;
    if (Date.now() >= deadline) throw new Error(`Memory mutation already in progress for ${identity}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export async function withMarkdownMutationLock<T>(filePath: string, operation: () => Promise<T> | T): Promise<T> {
  const lease = await acquireMarkdownMutationLock(filePath);
  try { return await operation(); } finally { lease.release(); }
}
