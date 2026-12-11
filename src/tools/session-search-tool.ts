import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { projectId, repositoryRoot } from "../project.js";
import { redactSecrets } from "../store/content-scanner.js";
import { DatabaseManager } from '../store/db.js';
import { searchSessions, getIndexedMessageCount } from '../store/session-search.js';
import { createSharedToolResultRenderer, searchResultView } from './shared-output-view.js';

interface SearchResult {
  success: boolean;
  count?: number;
  message?: string;
  output?: string;
  outputChars?: number;
  outputTruncated?: boolean;
  snippetChars?: number;
  truncatedCount?: number;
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

function resolveDefaultProjectRoot(cwd?: string): string | undefined {
  if (!cwd?.trim()) return undefined;
  const resolved = path.resolve(cwd);
  if (resolved === path.dirname(resolved)) return undefined;
  try {
    if (!projectId(cwd)) return undefined;
    return repositoryRoot(cwd) ?? cwd;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
    return norm(resolved) === norm(path.resolve(os.homedir())) ? undefined : cwd;
  }
}

export function registerSessionSearchTool(
  pi: ExtensionAPI,
  dbManager: DatabaseManager,
  options: { beforeSearch?: () => Promise<void> } = {},
): void {
  const renderResult = createSharedToolResultRenderer(searchResultView);
  const beforeSearch = options.beforeSearch ?? (async () => {});
  pi.registerTool({
    name: 'session_search',
    label: 'Session Search',
    description: 'Search past Pi coding sessions for relevant conversation context. Scoped to the current project by default (pass allProjects: true or project to search elsewhere). Returns bounded, secret-redacted conversation snippets with session dates and project context.',
    promptSnippet: 'Search past conversations for relevant context',
    promptGuidelines: [
      'Use session_search when the user asks about previous discussions or past work.',
      'session_search defaults to the current project; only pass allProjects: true when the user explicitly asks about other projects.',
      'Omit role by default to search both user and assistant messages in one call; stop after 1-2 concise keyword queries if no past messages match.',
    ],
    renderResult,
    parameters: Type.Object({
      query: Type.String({ description: 'Search query. Use natural language or specific terms.' }),
      project: Type.Optional(Type.String({ description: 'Filter by a specific project name or exact working directory path. Defaults to the current project when omitted unless allProjects is true.' })),
      allProjects: Type.Optional(Type.Boolean({ description: 'Search across all indexed projects instead of only the current project (default: false).' })),
      role: Type.Optional(Type.Union([Type.Literal('user'), Type.Literal('assistant')], { description: 'Filter by message role (optional).' })),
      limit: Type.Optional(Type.Number({ description: 'Maximum results to return (default: 10, min: 1, max: 20).', minimum: 1, maximum: 20 })),
      snippetChars: Type.Optional(Type.Number({ description: `Maximum characters per result snippet (default: ${DEFAULT_SNIPPET}, max: ${MAX_SNIPPET}).`, minimum: 100, maximum: MAX_SNIPPET })),
    }),
    execute: async (_id, args: { query: string; project?: string; allProjects?: boolean; role?: string; limit?: number; snippetChars?: number }, _signal, _onUpdate, ctx) => {
      if (!args.query?.trim()) return textReply('query is required', { success: false, message: 'query is required' });
      const limit = Math.min(Math.max(Number.isFinite(args.limit) ? Math.floor(args.limit!) : 10, 1), 20);
      const snippetChars = Math.min(Math.max(Number.isFinite(args.snippetChars) ? Math.floor(args.snippetChars!) : DEFAULT_SNIPPET, 100), MAX_SNIPPET);

      await beforeSearch();
      if (getIndexedMessageCount(dbManager) === 0) {
        const msg = 'No sessions indexed yet. Run /memory-index-sessions to import past sessions.';
        return textReply(msg, { success: false, message: msg });
      }

      const excludeSessionId = ctx?.sessionManager?.getSessionId?.();
      const explicitProject = args.project?.trim() || undefined;
      const defaultProjectRoot = !explicitProject && !args.allProjects ? resolveDefaultProjectRoot(ctx?.cwd) : undefined;
      const results = searchSessions(dbManager, args.query, {
        project: explicitProject,
        projectRoot: defaultProjectRoot,
        role: args.role,
        limit,
        excludeSessionId,
      });
      if (!results.length) {
        const emptyMsg = defaultProjectRoot
          ? 'No matching past session messages found in the current project. Pass allProjects: true to search across all projects.'
          : 'No matching past session messages found.';
        const out = capOutput(emptyMsg);
        return textReply(out.text, { success: true, count: 0, message: out.text, outputChars: out.text.length, outputTruncated: out.truncated });
      }

      const blocks = [`Found ${results.length} results for "${args.query}":`];
      let truncatedCount = 0;
      for (const r of results) {
        const date = new Date(r.timestamp).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
        const safeSnippet = redactSecrets(r.snippet);
        const truncated = safeSnippet.length > snippetChars;
        if (truncated) truncatedCount++;
        const text = truncated ? `${safeSnippet.slice(0, snippetChars)}\n... (truncated, ${safeSnippet.length} chars total — refine the query or increase snippetChars)` : safeSnippet;
        blocks.push(`---\n📅 ${date} | 📁 ${r.project} | ${r.role === 'user' ? '👤 User' : '🤖 Assistant'}\n${text}`);
      }
      const out = capOutput(blocks.join('\n\n').trim());
      return textReply(out.text, { success: true, count: results.length, truncatedCount, snippetChars, outputChars: out.text.length, outputTruncated: out.truncated });
    },
  });
}
