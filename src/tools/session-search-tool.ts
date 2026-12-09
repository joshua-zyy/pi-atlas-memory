import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { DatabaseManager } from '../store/db.js';
import { searchSessions, getIndexedMessageCount } from '../store/session-search.js';
import { searchSessionAnchors, type SessionAnchorRange } from '../store/session-anchor-search.js';
import type { SessionSearchConfig } from '../types.js';
import { SESSIONS_DIR } from '../paths.js';
import { createSharedToolResultRenderer } from './shared-output-view.js';
import { searchResultView } from './tool-result-views.js';

interface SearchResult {
  success: boolean;
  count?: number;
  message?: string;
  output?: string;
  outputChars?: number;
  outputTruncated?: boolean;
  snippetChars?: number;
  truncatedCount?: number;
  ranges?: SessionAnchorRange[];
}

const DEFAULT_SNIPPET = 1_200;
const MAX_SNIPPET = 4_000;
const MAX_OUTPUT = 50 * 1024;

const textReply = (text: string, details: SearchResult) => ({ content: [{ type: 'text' as const, text }], details });

function capOutput(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_OUTPUT) return { text, truncated: false };
  const suffix = `\n... (output truncated, ${text.length} chars total — refine the query or lower the result limit)`;
  return { text: `${text.slice(0, MAX_OUTPUT - suffix.length)}${suffix}`, truncated: true };
}

export function registerSessionSearchTool(
  pi: ExtensionAPI,
  dbManager: DatabaseManager,
  config: SessionSearchConfig = { variant: 'legacy' },
  options: { sessionsDir?: string; beforeSearch?: () => Promise<void> } = {},
): void {
  const renderResult = createSharedToolResultRenderer(searchResultView);

  if (config.variant === 'anchors') {
    const sessionsDir = options.sessionsDir ?? SESSIONS_DIR;
    pi.registerTool({
      name: 'session_search',
      label: 'Session Search',
      description: "Search Pi session JSONL files in anchor mode using a Markdown request (from/to/cwd/limit + all/any/exclude: all terms must match, any requires at least one listed term, and exclude removes matching ranges). Output is plain text: count, optional message, then anchors as path:startLine-endLine with a short reason.\nExample:\nfrom: 2026-05-14\nto: 2026-05-15\nall:\n- alpha",
      promptSnippet: 'Search past session JSONL files for compact source anchors',
      promptGuidelines: [
        'Use session_search with markdown only when the session search anchor mode is configured.',
        'Use all for required terms, any for alternatives, and exclude for terms that must not appear in a returned range.',
      ],
      renderResult,
      parameters: Type.Object({ markdown: Type.String({ description: 'Markdown request with optional from/to/cwd/limit fields and all/any/exclude lists.' }) }),
      execute: async (_id, args: { markdown: string }) => {
        if (!args.markdown?.trim()) return textReply('markdown is required', { success: false, message: 'markdown is required' });
        const res = searchSessionAnchors(args.markdown, { sessionsDir });
        if (!res.success) {
          const message = res.message ?? 'Anchor session search failed.';
          return textReply(message, { success: false, message });
        }
        const lines = [`count: ${res.ranges.length}`];
        if (res.message) lines.push(`message: ${res.message}`);
        if (res.ranges.length) {
          lines.push('anchors:');
          for (const r of res.ranges) {
            const oneLine = r.reason ? r.reason.replace(/\s+/g, ' ').trim() : '';
            const reason = oneLine.length <= 180 ? oneLine : `${oneLine.slice(0, 177)}...`;
            lines.push(reason ? `- ${r.path}:${r.startLine}-${r.endLine} — ${reason}` : `- ${r.path}:${r.startLine}-${r.endLine}`);
          }
        }
        const output = lines.join('\n');
        return textReply(output, { success: true, count: res.ranges.length, message: res.message, output, ranges: res.ranges });
      },
    });
    return;
  }

  const beforeSearch = options.beforeSearch ?? (async () => {});
  pi.registerTool({
    name: 'session_search',
    label: 'Session Search',
    description: 'Search across past Pi coding sessions for relevant conversation context. Returns bounded conversation snippets with session dates and project context.',
    promptSnippet: 'Search past conversations for relevant context',
    promptGuidelines: ['Use session_search when the user asks about previous discussions or past work.'],
    renderResult,
    parameters: Type.Object({
      query: Type.String({ description: 'Search query. Use natural language or specific terms.' }),
      project: Type.Optional(Type.String({ description: 'Filter by project name or exact working directory path (optional).' })),
      role: Type.Optional(Type.Union([Type.Literal('user'), Type.Literal('assistant')], { description: 'Filter by message role (optional).' })),
      limit: Type.Optional(Type.Number({ description: 'Maximum results to return (default: 10, min: 1, max: 20).', minimum: 1, maximum: 20 })),
      snippetChars: Type.Optional(Type.Number({ description: `Maximum characters per result snippet (default: ${DEFAULT_SNIPPET}, max: ${MAX_SNIPPET}).`, minimum: 100, maximum: MAX_SNIPPET })),
    }),
    execute: async (_id, args: { query: string; project?: string; role?: string; limit?: number; snippetChars?: number }) => {
      if (!args.query?.trim()) return textReply('query is required', { success: false, message: 'query is required' });
      const limit = Math.min(Math.max(Number.isFinite(args.limit) ? Math.floor(args.limit!) : 10, 1), 20);
      const snippetChars = Math.min(Math.max(Number.isFinite(args.snippetChars) ? Math.floor(args.snippetChars!) : DEFAULT_SNIPPET, 100), MAX_SNIPPET);

      await beforeSearch();
      if (getIndexedMessageCount(dbManager) === 0) {
        const msg = 'No sessions indexed yet. Run /memory-index-sessions to import past sessions.';
        return textReply(msg, { success: false, message: msg });
      }

      const results = searchSessions(dbManager, args.query, { project: args.project, role: args.role, limit });
      if (!results.length) {
        const out = capOutput('No results found. Try a different search term or broader query.');
        return textReply(out.text, { success: true, count: 0, message: out.text, outputChars: out.text.length, outputTruncated: out.truncated });
      }

      const blocks = [`Found ${results.length} results for "${args.query}":`];
      let truncatedCount = 0;
      for (const r of results) {
        const date = new Date(r.timestamp).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
        const truncated = r.snippet.length > snippetChars;
        if (truncated) truncatedCount++;
        const text = truncated ? `${r.snippet.slice(0, snippetChars)}\n... (truncated, ${r.snippet.length} chars total — refine the query or increase snippetChars)` : r.snippet;
        blocks.push(`---\n📅 ${date} | 📁 ${r.project} | ${r.role === 'user' ? '👤 User' : '🤖 Assistant'}\n${text}`);
      }
      const out = capOutput(blocks.join('\n\n').trim());
      return textReply(out.text, { success: true, count: results.length, truncatedCount, snippetChars, outputChars: out.text.length, outputTruncated: out.truncated });
    },
  });
}
