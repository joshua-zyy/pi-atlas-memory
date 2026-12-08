const FTS5_OPERATOR_RE = /\b(OR|AND|NOT|NEAR)\b/;
const FTS5_TOKEN_RE = /"([^"]*)"|(\S+)/g;
const CONNECTORS = new Set(['and', 'or', 'not', 'near']);
const QUOTABLE_BAREWORD = /^[\p{L}\p{N}\p{M}_][\p{L}\p{N}\p{M}_.-]*$/u;
const STOP_WORDS = new Set(
  'a an the is are was were be been being have has had do does did will would could should may might shall dare ought used i me my mine we our ours you your yours he him his she her hers it its they them their theirs that this these those what which who whom whose when where why how all each every both few more most other some such no nor not only own same so than too very s t just don now about above after again against am at before behind below between by during from further into over per through throughout till to under until up upon via with within without as if or but and out of for in on any got here there'.split(' '),
);

export const hasExplicitFts5Operator = (query: string): boolean => FTS5_OPERATOR_RE.test(query.trim());

function quoteHyphenatedBarewords(query: string): string {
  let out = '', bare = '', inQuote = false;
  const flush = () => {
    if (!bare) return;
    out += bare.includes('-') && QUOTABLE_BAREWORD.test(bare) ? `"${bare}"` : bare;
    bare = '';
  };
  for (const ch of query) {
    if (ch === '"') { flush(); inQuote = !inQuote; out += ch; }
    else if (inQuote || /\s/.test(ch)) { flush(); out += ch; }
    else bare += ch;
  }
  flush();
  return out;
}

function collectTerms(query: string, dropStopWords: boolean): string[] {
  const terms: string[] = [];
  for (const [, phrase, term] of query.matchAll(FTS5_TOKEN_RE)) {
    if (phrase === undefined && term) {
      const lower = term.toLowerCase();
      if (CONNECTORS.has(lower) || (dropStopWords && STOP_WORDS.has(lower))) continue;
    }
    const val = phrase ?? term ?? '';
    if (val) terms.push(val);
  }
  return terms;
}

const quoteTerms = (terms: string[], sep: string) => terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(sep);

export function normalizeFts5Query(query: string): string {
  const trimmed = query.trim();
  if (!trimmed) return '';
  return hasExplicitFts5Operator(trimmed) ? quoteHyphenatedBarewords(trimmed) : quoteTerms(collectTerms(trimmed, true), ' ');
}

export function buildFallbackFts5Query(query: string): string | null {
  const trimmed = query.trim();
  if (!trimmed || hasExplicitFts5Operator(trimmed)) return null;
  const terms = collectTerms(trimmed, true);
  return terms.length > 1 ? quoteTerms(terms, ' OR ') : null;
}

export const collectLikeTerms = (query: string): string[] => collectTerms(query, false);

export function normalizeNaturalLanguageFts5Query(query: string): string {
  const trimmed = query.trim();
  return trimmed ? quoteTerms(collectTerms(trimmed, true), ' ') : '';
}

export function buildNaturalLanguageFallbackQuery(query: string): string | null {
  const trimmed = query.trim();
  if (!trimmed) return null;
  const terms = collectTerms(trimmed, true);
  return terms.length > 1 ? quoteTerms(terms, ' OR ') : null;
}

export function isFts5QueryError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  return msg.includes('fts5') || msg.includes('unterminated string');
}
