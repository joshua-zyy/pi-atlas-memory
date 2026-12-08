import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseManager, DATABASE_CLOSED_MESSAGE } from '../../src/store/db.js';
import {
  scheduleLiveSessionIndex, waitForLiveSessionIndex, closeLiveSessionIndex,
  reportLiveSessionIndexError, type SessionLiveIndexState,
} from '../../src/handlers/session-live-index.js';
import { rmTestDirSync } from "../helpers/cleanup.js";

const entry = (id: string, role: string, content: unknown, ts = '2026-05-03T00:01:00Z') => ({ type: 'message', id, timestamp: ts, message: { role, content } });
const snap = (entries: unknown[]) => ({ getHeader: () => ({ id: 'live-session', timestamp: '2026-05-03T00:00:00Z', cwd: '/work/live-project' }), getEntries: () => entries });

describe('session live indexing handler', () => {
  let tmpDir: string, dbManager: DatabaseManager;
  beforeEach(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-idx-')); dbManager = new DatabaseManager(path.join(tmpDir, 'memory')); });
  afterEach(() => { dbManager.close(); rmTestDirSync(tmpDir); });

  it('defers indexing, coalesces concurrent events, and appends on resumed sessions', async () => {
    const entries = [entry('e1', 'user', 'first')];
    const cbs: (() => void)[] = [], state: SessionLiveIndexState = { inProgress: false, promise: null };
    const s = snap(entries);

    assert.equal(scheduleLiveSessionIndex(dbManager, s, { state, delayMs: 0, setTimeoutFn: (cb) => (cbs.push(cb), 0) }), true);
    assert.equal(dbManager.getStats().messages, 0);
    entries.push(entry('e2', 'assistant', [{ type: 'text', text: 'second' }], '2026-05-03T00:02:00Z'));
    assert.equal(scheduleLiveSessionIndex(dbManager, s, { state, delayMs: 0 }), false);

    const p = state.promise!;
    cbs[0]();
    await p;
    assert.equal(dbManager.getStats().messages, 2);

    entries.push(entry('e3', 'user', 'resumed', '2026-05-03T00:03:00Z'));
    scheduleLiveSessionIndex(dbManager, s, { state, delayMs: 0, setTimeoutFn: (cb) => (queueMicrotask(cb), 0) });
    await state.promise;
    assert.equal(dbManager.getStats().messages, 3);
  });

  it('handles errors best-effort, recovers from SQLite corruption once, and honors close/shutdown wait (#313)', async () => {
    const state: SessionLiveIndexState = { inProgress: false, promise: null };
    const errors: unknown[] = [];
    scheduleLiveSessionIndex(dbManager, snap([]), { state, delayMs: 0, setTimeoutFn: (cb) => (queueMicrotask(cb), 0), indexLiveSessionFn: () => { throw new Error('boom'); }, onError: (e) => errors.push(e) });
    await state.promise;
    assert.equal(state.inProgress, false);
    assert.match(String(errors[0]), /boom/);

    dbManager.getDb();
    let attempts = 0;
    const corruptErrors: unknown[] = [];
    scheduleLiveSessionIndex(dbManager, snap([]), {
      state, delayMs: 0, setTimeoutFn: (cb) => (queueMicrotask(cb), 0), onError: (e) => corruptErrors.push(e),
      indexLiveSessionFn: () => { if (++attempts === 1) throw Object.assign(new Error('SQLITE_CORRUPT: database disk image is malformed'), { code: 'SQLITE_CORRUPT' }); return null; },
    });
    await state.promise;
    assert.equal(attempts, 2);
    assert.equal(corruptErrors.length, 0);
    assert.equal(dbManager.getLastRecovery()?.strategy, 'reused');

    let done!: () => void;
    const resolving: SessionLiveIndexState = { inProgress: true, promise: new Promise<void>((r) => { done = r; }) };
    setTimeout(done, 5);
    assert.equal(await waitForLiveSessionIndex(100, resolving), true);
    assert.equal(await waitForLiveSessionIndex(5, { inProgress: true, promise: new Promise(() => {}) }), false);

    closeLiveSessionIndex(state);
    assert.equal(scheduleLiveSessionIndex(dbManager, snap([entry('e1', 'user', 'late')]), { state, delayMs: 0 }), false);

    const warns: string[] = [];
    reportLiveSessionIndexError(new Error(DATABASE_CLOSED_MESSAGE), (m) => warns.push(m));
    reportLiveSessionIndexError(new Error('database is locked'), (m) => warns.push(m));
    assert.deepEqual(warns, ['⚠️ Live session indexing failed: database is locked']);
  });
});
