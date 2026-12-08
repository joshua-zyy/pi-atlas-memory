import fs from 'node:fs';
import path from 'node:path';

export interface ParsedSession {
  id: string;
  project: string;
  cwd: string;
  startedAt: string;
  endedAt: string | null;
  messages: ParsedMessage[];
}

export interface ParsedMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp: string;
  toolCalls?: string[];
}

export function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === 'object' && (block as any).type === 'text' && typeof (block as any).text === 'string') {
      parts.push((block as any).text);
    }
  }
  return parts.join('\n').trim();
}

export function extractToolCalls(content: unknown): string[] | undefined {
  if (!Array.isArray(content)) return undefined;
  const names: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;
    if ((b.type === 'tool_use' || b.type === 'toolCall') && typeof b.name === 'string') names.push(b.name);
  }
  return names.length ? names : undefined;
}

const stripBom = (text: string) => (text.startsWith('\uFEFF') ? text.slice(1) : text);

export function parseSessionFile(filePath: string): ParsedSession | null {
  const lines = stripBom(fs.readFileSync(filePath, 'utf-8')).split('\n').filter((l) => l.trim());
  if (!lines.length) return null;

  let sessionId: string | null = null;
  let sessionCwd: string | null = null;
  let sessionTimestamp: string | null = null;
  const messages: ParsedMessage[] = [];

  for (const line of lines) {
    let entry: Record<string, any>;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry.type === 'session') {
      sessionId = entry.id ?? null;
      sessionCwd = entry.cwd ?? null;
      sessionTimestamp = entry.timestamp ?? null;
    } else if (entry.type === 'message' && entry.message && entry.id && entry.timestamp) {
      const role = entry.message.role;
      if (role !== 'user' && role !== 'assistant' && role !== 'system') continue;
      const content = extractTextContent(entry.message.content);
      if (!content) continue;
      messages.push({
        id: entry.id,
        role,
        content,
        timestamp: entry.timestamp,
        toolCalls: role === 'assistant' ? extractToolCalls(entry.message.content) : undefined,
      });
    }
  }

  if (!sessionId || !sessionCwd || !sessionTimestamp) return null;
  return {
    id: sessionId,
    project: sessionCwd.split('/').pop() ?? sessionCwd,
    cwd: sessionCwd,
    startedAt: sessionTimestamp,
    endedAt: null,
    messages,
  };
}

export function isSessionFile(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(4096);
    const bytesRead = fs.readSync(fd, buf, 0, 4096, 0);
    if (!bytesRead) return false;
    const text = stripBom(buf.subarray(0, bytesRead).toString('utf-8'));
    const nl = text.indexOf('\n');
    const first = (nl === -1 ? text : text.slice(0, nl)).trim();
    if (!first) return false;
    try {
      const entry = JSON.parse(first);
      return entry !== null && typeof entry === 'object' && (entry as { type?: unknown }).type === 'session';
    } catch {
      return nl === -1;
    }
  } catch {
    return true;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

function matchesExclude(name: string, patterns: string[]): boolean {
  return patterns.some((p) => {
    const norm = p.trim();
    if (!norm.includes('*')) return norm === name;
    return new RegExp(`^${norm.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(name);
  });
}

export function getSessionFiles(sessionsDir: string, projectDir?: string, excludeDirs: string[] = [], sessionOnly = false): string[] {
  const target = projectDir ? path.join(sessionsDir, projectDir) : sessionsDir;
  if (!fs.existsSync(target)) return [];
  const recursive = !projectDir;
  const out: string[] = [];
  for (const entry of fs.readdirSync(target)) {
    const full = path.join(target, entry);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) {
      if (recursive && !matchesExclude(entry, excludeDirs)) {
        for (const f of fs.readdirSync(full)) if (f.endsWith('.jsonl')) out.push(path.join(full, f));
      }
    } else if (stat.isFile() && entry.endsWith('.jsonl')) {
      out.push(full);
    }
  }
  return sessionOnly ? out.filter(isSessionFile) : out;
}

export function decodeProjectDir(dirName: string): string {
  const cleaned = dirName.replace(/^-+|-+$/g, '');
  return cleaned.split('-').pop() ?? cleaned;
}
