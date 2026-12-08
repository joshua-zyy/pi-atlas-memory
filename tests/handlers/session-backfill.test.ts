import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseManager } from '../../src/store/db.js';
import { scheduleSessionBackfill, joinSessionBackfill, type SessionBackfillState } from '../../src/handlers/session-backfill.js';
import { indexAllSessions, touchBackfillTimestamp } from '../../src/store/session-indexer.js';

function writeSession(sessionsDir: string, projectDir: string, id: string): string {
  const file = path.join(sessionsDir, projectDir, `${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [
    JSON.stringify({ type: 'session', id, timestamp: '2026-05-03T00:00:00Z', cwd: `/work/${projectDir}` }),
    JSON.stringify({ type: 'message', id: `${id}-m1`, parentId: null, timestamp: '2026-05-03T00:01:00Z', message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } }),
  ].join('\n'));
  return file;
}

describe('session backfill handler', () => {
  let tmpDir: string, sessionsDir: string, dbManager: DatabaseManager;
  beforeEach(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'backfill-')); sessionsDir = path.join(tmpDir, 'sessions'); dbManager = new DatabaseManager(path.join(tmpDir, 'memory')); });
  afterEach(() => { dbManager.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

  it('defers backfill, stays idempotent with indexAllSessions, and skips when fresh', async () => {
    writeSession(sessionsDir, 'project-a', 's1');
    const cbs: (() => void)[] = [], state: SessionBackfillState = { inProgress: false, promise: null };

    assert.equal(scheduleSessionBackfill(dbManager, sessionsDir, { state, setTimeoutFn: (cb) => (cbs.push(cb), 0) }), true);
    assert.equal(dbManager.getStats().sessions, 0);
    const p = state.promise!;
    cbs[0]();
    await p;
    assert.equal(dbManager.getStats().sessions, 1);

    const manual = indexAllSessions(dbManager, sessionsDir);
    assert.equal(manual.sessionsSkipped, 1);
    assert.equal(manual.sessionsIndexed, 0);

    touchBackfillTimestamp(dbManager);
    assert.equal(scheduleSessionBackfill(dbManager, sessionsDir, { state, setTimeoutFn: () => 0 }), false);
  });

  it('warns without stamping on startup limit, swallows indexer errors, propagates retentionCutoffMs, and awaits joinSessionBackfill', async () => {
    const state: SessionBackfillState = { inProgress: false, promise: null };
    const notes: { message: string; level: string }[] = [];
    let touched = false;

    scheduleSessionBackfill(dbManager, sessionsDir, {
      state, needsBackfillFn: () => true, touchBackfillTimestampFn: () => { touched = true; },
      indexSessionsFn: () => ({ sessionsProcessed: 1, sessionsIndexed: 1, sessionsSkipped: 0, messagesIndexed: 1, errors: [], reachedLimit: true }),
      notify: (message, level) => notes.push({ message, level }), setTimeoutFn: (cb) => (queueMicrotask(cb), 0),
    });
    await joinSessionBackfill(state);
    assert.equal(touched, false);
    assert.match(notes[0].message, /startup limit reached/);

    scheduleSessionBackfill(dbManager, sessionsDir, {
      state, needsBackfillFn: () => true, indexSessionsFn: () => { throw new Error('boom'); },
      notify: (message, level) => notes.push({ message, level }), setTimeoutFn: (cb) => (queueMicrotask(cb), 0),
    });
    await joinSessionBackfill(state);
    assert.equal(state.inProgress, false);
    assert.match(notes[1].message, /Session backfill failed: boom/);

    let receivedCutoff: number | undefined;
    const cutoff = Date.now() - 30 * 86_400_000;
    assert.equal(scheduleSessionBackfill(dbManager, sessionsDir, { state, retentionCutoffMs: cutoff, needsBackfillFn: (_d, _s, _n, c) => ((receivedCutoff = c), false) }), false);
    assert.equal(receivedCutoff, cutoff);
  });
});
