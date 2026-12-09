import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { parseSessionFile, getSessionFiles, isSessionFile } from '../../src/store/session-parser.js';
import { parseSessionManagerSnapshot } from '../../src/store/session-indexer.js';

const hdr = (id = 's1', cwd = '/test') => JSON.stringify({ type: 'session', id, timestamp: '2026-05-03T00:00:00Z', cwd });
const msg = (id: string, role: string, content: unknown) => JSON.stringify({ type: 'message', id, parentId: null, timestamp: '2026-05-03T00:01:00Z', message: { role, content, timestamp: 1 } });

describe('session-parser', () => {
  let tmpDir: string;
  beforeEach(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-parser-test-')); });
  afterEach(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });
  const write = (name: string, content: string | Buffer) => { const p = path.join(tmpDir, name); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content); return p; };

  it('parses valid JSONL, skips thinking/tool_result/empty/non-message/malformed lines, and extracts toolCalls', () => {
    const file = write('valid.jsonl', [
      hdr('session-123', '/Users/test/Documents/my-project'),
      JSON.stringify({ type: 'model_change', id: 'mc1', timestamp: '2026-05-03T00:00:01Z' }),
      'not valid json',
      '',
      msg('m0', 'user', []),
      msg('m1', 'user', [{ type: 'text', text: 'Hello' }]),
      msg('m2', 'assistant', [
        { type: 'thinking', thinking: 'Internal reasoning' },
        { type: 'text', text: 'Checking...' },
        { type: 'tool_use', name: 'read', input: {} },
        { type: 'toolCall', name: 'bash', input: {} },
        { type: 'tool_result', content: [{ type: 'text', text: 'huge output' }] },
      ]),
    ].join('\n'));
    const res = parseSessionFile(file);
    assert.ok(res);
    assert.strictEqual(res.id, 'session-123');
    assert.strictEqual(res.project, 'my-project');
    assert.strictEqual(res.messages.length, 2);
    assert.strictEqual(res.messages[0].content, 'Hello');
    assert.strictEqual(res.messages[1].content, 'Checking...');
    assert.deepStrictEqual(res.messages[1].toolCalls, ['read', 'bash']);
  });

  it('extracts the project from Windows file and live session headers and ignores trailing separators', () => {
    for (const cwd of ['C:\\work\\my-app', 'C:/work\\my-app\\/']) {
      const res = parseSessionFile(write('windows.jsonl', hdr('windows', cwd)));
      assert.ok(res);
      assert.strictEqual(res.project, 'my-app');
      assert.strictEqual(res.cwd, cwd);
      const live = parseSessionManagerSnapshot({
        getHeader: () => ({ id: res.id, cwd, timestamp: res.startedAt }),
        getEntries: () => [],
      });
      assert.strictEqual(live?.project, 'my-app');
    }
  });

  it('returns null for empty or headerless files and handles UTF-8 BOM', () => {
    assert.strictEqual(parseSessionFile(write('empty.jsonl', '')), null);
    assert.strictEqual(parseSessionFile(write('no-hdr.jsonl', JSON.stringify({ type: 'message', id: 'm1' }))), null);
    const bom = write('bom.jsonl', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from([hdr('bom-1', '/Users/test/bom-project'), msg('m1', 'user', [{ type: 'text', text: 'BOM' }])].join('\n'))]));
    const res = parseSessionFile(bom);
    assert.ok(res);
    assert.strictEqual(res.id, 'bom-1');
    assert.strictEqual(res.messages[0].content, 'BOM');
    assert.strictEqual(isSessionFile(bom), true);
  });

  it('isSessionFile validates session headers, rejects artifacts, and fails open on oversized first lines', () => {
    assert.strictEqual(isSessionFile(write('real.jsonl', `${hdr()}\n${msg('m1', 'user', 'hi')}`)), true);
    assert.strictEqual(isSessionFile(write('artifact.jsonl', `${JSON.stringify({ type: 'transcript' })}\n`)), false);
    assert.strictEqual(isSessionFile(write('big.jsonl', `${JSON.stringify({ type: 'session', id: 's1', meta: 'x'.repeat(8192), timestamp: '2026-05-03T00:00:00Z', cwd: '/t' })}\n`)), true);
    for (const [name, text] of [['e.jsonl', ''], ['g.jsonl', 'not json\n'], ['b.jsonl', `\n\n${hdr()}`], ['a.jsonl', '[1,2]\n'], ['n.jsonl', 'null\n']]) {
      assert.strictEqual(isSessionFile(write(name, text)), false);
    }
  });

  it('getSessionFiles enumerates projects, filters by projectDir, and honors excludeDirs globs', () => {
    assert.deepStrictEqual(getSessionFiles('/nonexistent/path'), []);
    write('sessions/project-a/s1.jsonl', `${hdr('s1')}\n`);
    write('sessions/project-a/s2.jsonl', `${hdr('s2')}\n`);
    write('sessions/project-a/ignore.txt', '{}');
    write('sessions/artifacts-x/a.jsonl', `${hdr('a')}\n`);
    write('sessions/drop/b.jsonl', `${hdr('b')}\n`);
    const root = path.join(tmpDir, 'sessions');
    assert.strictEqual(getSessionFiles(root).length, 4);
    assert.strictEqual(getSessionFiles(root, 'project-a').length, 2);
    assert.strictEqual(getSessionFiles(root, undefined, ['drop', 'artifacts-*']).length, 2);
    assert.strictEqual(getSessionFiles(root, 'drop', ['drop']).length, 1);
  });
});
