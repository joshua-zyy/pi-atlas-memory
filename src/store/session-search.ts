import { DatabaseManager } from './db.js';
import {
  buildFallbackFts5Query,
  buildNaturalLanguageFallbackQuery,
  collectLikeTerms,
  hasExplicitFts5Operator,
  isFts5QueryError,
  normalizeFts5Query,
  normalizeNaturalLanguageFts5Query,
} from './fts-query.js';

export interface SessionSearchResult {
  sessionId: string;
  project: string;
  role: string;
  content: string;
  timestamp: string;
  snippet: string;
}

export interface SessionSearchOptions {
  limit?: number;
  project?: string;
  projectRoot?: string;
  role?: string;
  since?: string;
  excludeSessionId?: string;
}

type SearchMatch = { type: 'fts'; query: string } | { type: 'like'; terms: string[] };
type RankedRow = SessionSearchResult & { messageId: string };

const MAX_RESULTS_PER_SESSION = 2;
const escapeLike = (text: string) => text.replace(/[\\%_]/g, '\\$&');
const normalizePath = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');

function diversifyBySession(rows: RankedRow[], limit: number): SessionSearchResult[] {
  const seenMsg = new Set<string>();
  const unique: RankedRow[] = [];
  for (const row of rows) {
    if (seenMsg.has(row.messageId)) continue;
    seenMsg.add(row.messageId);
    unique.push(row);
  }
  const perSession = new Map<string, number>();
  const primary: RankedRow[] = [];
  const overflow: RankedRow[] = [];
  for (const row of unique) {
    const count = perSession.get(row.sessionId) ?? 0;
    if (count < MAX_RESULTS_PER_SESSION) {
      perSession.set(row.sessionId, count + 1);
      primary.push(row);
    } else {
      overflow.push(row);
    }
  }
  return [...primary, ...overflow].slice(0, limit).map(({ messageId: _id, ...result }) => result);
}

export function searchSessions(dbManager: DatabaseManager, query: string, options: SessionSearchOptions = {}): SessionSearchResult[] {
  if (!query.trim()) return [];
  const { limit = 10, project, projectRoot, role, since, excludeSessionId } = options;
  const candidateLimit = Math.max(limit * 5, 50);
  let ftsParseError = false;

  const run = (match: SearchMatch, maxRows = candidateLimit): RankedRow[] => {
    const conds: string[] = [];
    const params: unknown[] = [];
    if (match.type === 'fts') {
      conds.push('message_fts MATCH ?');
      params.push(match.query);
    } else {
      if (!match.terms.length) return [];
      conds.push(`(${match.terms.map(() => "m.content LIKE ? ESCAPE '\\'").join(' OR ')})`);
      for (const t of match.terms) params.push(`%${escapeLike(t)}%`);
    }
    const normalizedCwd = "RTRIM(LOWER(REPLACE(s.cwd, '\\', '/')), '/')";
    if (project) {
      if (/[\\/]/.test(project)) {
        conds.push(`${normalizedCwd} = LOWER(?)`);
        params.push(normalizePath(project));
      } else {
        // Older Windows indexes stored the full path in project, so also check the cwd basename.
        conds.push(`(LOWER(s.project) = LOWER(?) OR ${normalizedCwd} LIKE LOWER(?) ESCAPE '\\')`);
        params.push(project, `%/${escapeLike(project)}`);
      }
    } else if (projectRoot) {
      const normRoot = normalizePath(projectRoot);
      conds.push(`(${normalizedCwd} = LOWER(?) OR ${normalizedCwd} LIKE LOWER(?) ESCAPE '\\')`);
      params.push(normRoot, `${escapeLike(normRoot)}/%`);
    }
    if (role) { conds.push('m.role = ?'); params.push(role); }
    if (since) { conds.push('m.timestamp >= ?'); params.push(since); }
    if (excludeSessionId) { conds.push('s.id != ?'); params.push(excludeSessionId); }

    const sql = match.type === 'fts'
      ? `SELECT m.id, m.session_id, s.project, m.role, m.content, m.timestamp, m.content as snippet FROM message_fts JOIN messages m ON m.rowid = message_fts.rowid JOIN sessions s ON s.id = m.session_id WHERE ${conds.join(' AND ')} ORDER BY bm25(message_fts) ASC, m.timestamp DESC LIMIT ?`
      : `SELECT m.id, m.session_id, s.project, m.role, m.content, m.timestamp, m.content as snippet FROM messages m JOIN sessions s ON s.id = m.session_id WHERE ${conds.join(' AND ')} ORDER BY m.timestamp DESC LIMIT ?`;
    try {
      const rows = dbManager.withCorruptionRecovery(() => dbManager.getDb().prepare(sql).all(...params, maxRows)) as Array<{ id: string; session_id: string; project: string; role: string; content: string; timestamp: string; snippet: string }>;
      return rows.map((r) => ({ messageId: r.id, sessionId: r.session_id, project: r.project, role: r.role, content: r.content, timestamp: r.timestamp, snippet: r.snippet }));
    } catch (err) {
      if (match.type === 'fts' && !DatabaseManager.isCorruptionError(err) && isFts5QueryError(err)) { ftsParseError = true; return []; }
      throw err;
    }
  };

  const tryFts = (q: string | null, prev?: string) => (q && q !== prev ? run({ type: 'fts', query: q }) : []);
  const like = () => diversifyBySession(run({ type: 'like', terms: collectLikeTerms(query) }), limit);

  const normalized = normalizeFts5Query(query);
  if (!normalized) return like();

  const exact = run({ type: 'fts', query: normalized });
  if (hasExplicitFts5Operator(query)) {
    if (exact.length || !ftsParseError) return diversifyBySession(exact, limit);
    const nl = normalizeNaturalLanguageFts5Query(query);
    const nlRes = tryFts(nl, normalized);
    const nlFb = nl && nlRes.length < limit ? tryFts(buildNaturalLanguageFallbackQuery(query), nl) : [];
    const combined = [...nlRes, ...nlFb];
    return combined.length ? diversifyBySession(combined, limit) : like();
  }

  if (exact.length >= limit) return diversifyBySession(exact, limit);
  const fb = tryFts(buildFallbackFts5Query(query), normalized);
  const combined = [...exact, ...fb];
  return combined.length ? diversifyBySession(combined, limit) : like();
}

export function getIndexedMessageCount(dbManager: DatabaseManager): number {
  return dbManager.withCorruptionRecovery(() => {
    const row = dbManager.getDb().prepare('SELECT COUNT(*) as count FROM messages').get() as { count: number };
    return row.count;
  });
}
