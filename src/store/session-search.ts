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
  role?: string;
  since?: string;
  excludeSessionId?: string;
}

type SearchMatch = { type: 'fts'; query: string } | { type: 'like'; terms: string[] };

const escapeLike = (text: string) => text.replace(/[\\%_]/g, '\\$&');

export function searchSessions(dbManager: DatabaseManager, query: string, options: SessionSearchOptions = {}): SessionSearchResult[] {
  if (!query.trim()) return [];
  const { limit = 10, project, role, since, excludeSessionId } = options;
  let ftsParseError = false;

  const run = (match: SearchMatch): SessionSearchResult[] => {
    const conds: string[] = [];
    const params: unknown[] = [];
    if (match.type === 'fts') {
      conds.push('m.rowid IN (SELECT rowid FROM message_fts WHERE message_fts MATCH ?)');
      params.push(match.query);
    } else {
      if (!match.terms.length) return [];
      conds.push(`(${match.terms.map(() => "m.content LIKE ? ESCAPE '\\'").join(' OR ')})`);
      for (const t of match.terms) params.push(`%${escapeLike(t)}%`);
    }
    if (project) {
      const normalizedCwd = "RTRIM(LOWER(REPLACE(s.cwd, '\\', '/')), '/')";
      if (/[\\/]/.test(project)) {
        conds.push(`${normalizedCwd} = LOWER(?)`);
        params.push(project.replace(/\\/g, '/').replace(/\/+$/, ''));
      } else {
        // Older Windows indexes stored the full path in project, so also check the cwd basename.
        conds.push(`(LOWER(s.project) = LOWER(?) OR ${normalizedCwd} LIKE LOWER(?) ESCAPE '\\')`);
        params.push(project, `%/${escapeLike(project)}`);
      }
    }
    if (role) { conds.push('m.role = ?'); params.push(role); }
    if (since) { conds.push('m.timestamp >= ?'); params.push(since); }
    if (excludeSessionId) { conds.push('s.id != ?'); params.push(excludeSessionId); }

    const sql = `SELECT m.session_id, s.project, m.role, m.content, m.timestamp, m.content as snippet FROM messages m JOIN sessions s ON s.id = m.session_id WHERE ${conds.join(' AND ')} ORDER BY m.timestamp DESC LIMIT ?`;
    try {
      const rows = dbManager.withCorruptionRecovery(() => dbManager.getDb().prepare(sql).all(...params, limit)) as Array<{ session_id: string; project: string; role: string; content: string; timestamp: string; snippet: string }>;
      return rows.map((r) => ({ sessionId: r.session_id, project: r.project, role: r.role, content: r.content, timestamp: r.timestamp, snippet: r.snippet }));
    } catch (err) {
      if (match.type === 'fts' && !DatabaseManager.isCorruptionError(err) && isFts5QueryError(err)) { ftsParseError = true; return []; }
      throw err;
    }
  };

  const tryFts = (q: string | null, prev?: string) => (q && q !== prev ? run({ type: 'fts', query: q }) : []);
  const like = () => run({ type: 'like', terms: collectLikeTerms(query) });

  const normalized = normalizeFts5Query(query);
  if (!normalized) return like();

  const exact = run({ type: 'fts', query: normalized });
  if (exact.length) return exact;

  if (hasExplicitFts5Operator(query)) {
    if (!ftsParseError) return exact;
    const nl = normalizeNaturalLanguageFts5Query(query);
    const nlRes = tryFts(nl, normalized);
    if (nlRes.length) return nlRes;
    const nlFb = nl ? tryFts(buildNaturalLanguageFallbackQuery(query), nl) : [];
    return nlFb.length ? nlFb : like();
  }

  const fb = tryFts(buildFallbackFts5Query(query), normalized);
  return fb.length ? fb : like();
}

export function getIndexedMessageCount(dbManager: DatabaseManager): number {
  return dbManager.withCorruptionRecovery(() => {
    const row = dbManager.getDb().prepare('SELECT COUNT(*) as count FROM messages').get() as { count: number };
    return row.count;
  });
}
