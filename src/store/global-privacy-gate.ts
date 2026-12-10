import path from "node:path";
import { scanContent } from "./content-scanner.js";

export interface GlobalPrivacyContext {
  cwd: string;
  project: string;
  repoRoot?: string;
}

export type GlobalPrivacyResult =
  | { allowed: true }
  | { allowed: false; reason: string };

export interface GlobalSkillPrivacyCandidate {
  name: string;
  description: string;
  instructions: string;
  files: ReadonlyArray<{ path: string; content: string }>;
}

const WINDOWS_ABS_PATH = /(?:^|[\s`("'=:,])[a-zA-Z]:[\\/][^\s`"')]+/;
const UNC_PATH = /(?:^|[\s`("'=:,])\\\\[^\s`"')\\]+\\[^\s`"')]+/;
const UNIX_ABS_PATH = /(?:^|[\s`("'=:,])\/[^\s`"')/\\]+(?:\/[^\s`"')/\\]+)+/;
const REPO_REL_PATH = /(?:^|[\s`("'=:,])(?:\.[\\/][^\s`"')/\\]+(?:[\\/][^\s`"')/\\]+)*|(?:src|tests?|lib|packages|apps|scripts|tools|bin|cmd|internal|pkg|infra|deploy|k8s|terraform|config|docs|\.github|\.gitlab|\.vscode|\.pi)[\\/][^\s`"')/\\]+(?:[\\/][^\s`"')/\\]+)*|[a-zA-Z0-9_.-]+(?:[\\/][a-zA-Z0-9_.-]+)+\.[a-zA-Z0-9]{1,8}(?=$|[\s`"'),;:]))/;
const SESSION_ANCHOR = /\[[\w-]+:L\d+\]/;
const COMMIT_SHA_REF = /\b(?:commit|sha|rev|revert|cherry-pick)\s+[0-9a-f]{7,40}\b/i;
const FULL_SHA = /\b(?=[0-9a-f]{12,40}\b)(?=.*[a-f])(?=.*\d)[0-9a-f]{12,40}\b/i;
const PRIVATE_NETWORK = /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b|(?:^|[\s`("'=:,\[])(?:f[cd][0-9a-f]{2}:[0-9a-f:]+|fe80:[0-9a-f:]+|::1)(?=$|[\s`)"'\]/,;])/i;
const GIT_SSH_REMOTE = /\b(?:git@[a-zA-Z0-9._-]+:[^\s`"')]+|ssh:\/\/[^\s`"')]+)/i;
const PRIVATE_KEY_HEADER = /-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----/;

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function containsIdentifier(haystack: string, identifier: string): boolean {
  if (identifier.length < 3) return false;
  return new RegExp(`(?<![a-zA-Z0-9])${escapeRegex(identifier)}(?![a-zA-Z0-9])`, "i").test(haystack);
}

function checkCommonStaticPrivacy(fields: string[], ctx?: GlobalPrivacyContext): GlobalPrivacyResult {
  const combined = fields.join("\n");

  for (const field of fields) {
    const blocked = scanContent(field);
    if (blocked) return { allowed: false, reason: `content-scanner: ${blocked}` };
  }

  if (PRIVATE_KEY_HEADER.test(combined)) {
    return { allowed: false, reason: "Contains a private key block header." };
  }

  if (WINDOWS_ABS_PATH.test(combined) || UNC_PATH.test(combined) || UNIX_ABS_PATH.test(combined)) {
    return { allowed: false, reason: "Contains a local absolute filesystem path." };
  }

  if (SESSION_ANCHOR.test(combined)) {
    return { allowed: false, reason: "Contains a session transcript line anchor." };
  }

  if (COMMIT_SHA_REF.test(combined) || FULL_SHA.test(combined)) {
    return { allowed: false, reason: "Contains a Git commit SHA reference." };
  }

  if (PRIVATE_NETWORK.test(combined) || GIT_SSH_REMOTE.test(combined)) {
    return { allowed: false, reason: "Contains a private network address or SSH Git remote." };
  }

  if (ctx) {
    if (containsIdentifier(combined, ctx.project)) {
      return { allowed: false, reason: `References project ID "${ctx.project}".` };
    }

    const repoName = path.basename(ctx.repoRoot ?? ctx.cwd);
    if (repoName && containsIdentifier(combined, repoName)) {
      return { allowed: false, reason: `References originating repository name "${repoName}".` };
    }
  }

  return { allowed: true };
}

function tokenizeLineBackticks(line: string): Array<{ isCode: boolean; raw: string; delimiter?: string; body?: string }> | null {
  const tokens: Array<{ isCode: boolean; raw: string; delimiter?: string; body?: string }> = [];
  let i = 0;
  let proseStart = 0;
  while (i < line.length) {
    if (line[i] === "\\" && line[i + 1] === "`") return null;
    if (line[i] !== "`") { i++; continue; }
    let openEnd = i;
    while (openEnd < line.length && line[openEnd] === "`") openEnd++;
    const runLen = openEnd - i;
    let j = openEnd;
    let found = -1;
    while (j < line.length) {
      if (line[j] !== "`") { j++; continue; }
      let closeEnd = j;
      while (closeEnd < line.length && line[closeEnd] === "`") closeEnd++;
      if (closeEnd - j === runLen) { found = j; break; }
      j = closeEnd;
    }
    if (found === -1) return null;
    if (i > proseStart) tokens.push({ isCode: false, raw: line.slice(proseStart, i) });
    const closeEnd = found + runLen;
    tokens.push({
      isCode: true,
      raw: line.slice(i, closeEnd),
      delimiter: line.slice(i, openEnd),
      body: line.slice(openEnd, found),
    });
    i = closeEnd;
    proseStart = closeEnd;
  }
  if (proseStart < line.length) tokens.push({ isCode: false, raw: line.slice(proseStart) });
  return tokens;
}

/**
 * Fail-closed redaction of proven in-bundle Markdown link targets `](path)` (preserving link titles)
 * and exact single-line inline code spans `` `path` ``. Never exempts inside fenced code blocks
 * (including inside quotes/lists), raw HTML blocks, 4-space/tab indented lines, lines with raw HTML
 * tags, or any paragraph containing an unclosed/ambiguous backtick run.
 */
function stripProvenSkillBundleRefs(text: string, bundlePaths: ReadonlySet<string>): string {
  if (!bundlePaths.size) return text;
  const normalizeLinkTarget = (raw: string): string | undefined => {
    const trimmed = raw.trim();
    const unwrapped = trimmed.startsWith("<") && trimmed.endsWith(">") && trimmed.length >= 2
      ? trimmed.slice(1, -1)
      : trimmed;
    if (unwrapped.includes("<") || unwrapped.includes(">")) return undefined;
    const hashIdx = unwrapped.indexOf("#");
    const base = hashIdx >= 0 ? unwrapped.slice(0, hashIdx) : unwrapped;
    if (hashIdx >= 0 && !/^[a-zA-Z0-9._-]*$/.test(unwrapped.slice(hashIdx + 1))) return undefined;
    return base.startsWith("./") ? base.slice(2) : base;
  };
  const stripLinkTargets = (prose: string): string =>
    prose.replace(/(!?)\[([^[\]\r\n\\]+)\]\(([^\S\r\n]*)([^\s)]+)([ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'))?([ \t]*)\)/g, (full, bang: string, label: string, ws: string, target: string, title: string | undefined, tailWs: string, offset: number) => {
      if (bang === "!" || (offset > 0 && prose[offset - 1] === "\\")) return full;
      const normalized = normalizeLinkTarget(target);
      return normalized && bundlePaths.has(normalized) ? `[${label}](${ws}skill-file${title ?? ""}${tailWs})` : full;
    });

  const processParagraph = (lines: string[]): string[] => {
    const tokenized = lines.map((line) => tokenizeLineBackticks(line));
    // Fail-closed: if ANY line in this paragraph has an unclosed/ambiguous backtick run, exempt nothing.
    if (tokenized.some((t) => t === null)) return lines;
    return lines.map((line, idx) => {
      const strippedQuote = line.replace(/^(?: {0,3}> ?)+/, "");
      if (/^(?: {4}|\t)/.test(strippedQuote) || /<[a-zA-Z!/]/.test(strippedQuote)) return line;
      const tokens = tokenized[idx]!;
      return tokens.map((tok) => {
        if (!tok.isCode) return stripLinkTargets(tok.raw);
        const body = tok.body!;
        const code = body.startsWith(" ") && body.endsWith(" ") && body.length >= 2 ? body.slice(1, -1) : body;
        return bundlePaths.has(code) ? `${tok.delimiter!}skill-file${tok.delimiter!}` : tok.raw;
      }).join("");
    });
  };

  const output: string[] = [];
  const paragraph: string[] = [];
  const flushParagraph = () => {
    if (!paragraph.length) return;
    output.push(...processParagraph(paragraph));
    paragraph.length = 0;
  };

  let fence: string | undefined;
  let htmlEndRe: RegExp | undefined;

  for (const line of text.split(/\r\n?|\n/)) {
    const strippedQuote = line.replace(/^(?: {0,3}> ?)+/, "");
    if (htmlEndRe) {
      flushParagraph();
      output.push(line);
      if (htmlEndRe.test(line)) htmlEndRe = undefined;
      continue;
    }

    const strippedContainer = line.replace(/^(?:[ \t]*>[ \t]?|[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+)*[ \t]*/, "");
    const fenceMatch = /^(`{3,}|~{3,})(.*)$/.exec(strippedContainer);
    const isFenceLine = Boolean(fenceMatch && (fence
      ? fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length && !fenceMatch[2].trim()
      : fenceMatch[1][0] === "~" || !fenceMatch[2].includes("`")));
    if (isFenceLine) {
      flushParagraph();
      fence = fence ? undefined : fenceMatch![1];
      output.push(line);
      continue;
    }
    if (fence) {
      output.push(line);
      continue;
    }

    const htmlStart = /^ {0,3}(?:<!--|<(?<tag>pre|script|style|textarea)(?=[\s>/]|$))/i.exec(strippedQuote);
    if (htmlStart) {
      flushParagraph();
      output.push(line);
      const endRe = htmlStart.groups?.tag ? new RegExp(`</${htmlStart.groups.tag}>`, "i") : /-->/;
      if (!endRe.test(line)) htmlEndRe = endRe;
      continue;
    }

    if (!strippedQuote.trim()) {
      flushParagraph();
      output.push(line);
      continue;
    }

    paragraph.push(line);
  }
  flushParagraph();
  return output.join("\n");
}

/**
 * Deterministic hard privacy gate for background promotion into global memory.
 * Rejects secrets, prompt injections, local paths, repo-specific files, commit SHAs,
 * session anchors, and references to the originating repository or project ID.
 */
export function checkGlobalPrivacyGate(
  candidate: { topic: string; summary?: string; content: string },
  ctx: GlobalPrivacyContext,
): GlobalPrivacyResult {
  const fields = [candidate.topic, candidate.summary ?? "", candidate.content].filter(Boolean);
  const staticCheck = checkCommonStaticPrivacy(fields, ctx);
  if (!staticCheck.allowed) return staticCheck;

  if (REPO_REL_PATH.test(fields.join("\n"))) {
    return { allowed: false, reason: "Contains a repository-specific relative file path." };
  }

  return { allowed: true };
}

/**
 * Deterministic hard privacy gate for saving a skill into global scope.
 * Checks the entire skill bundle (SKILL.md + all preserved/new attachments) against all
 * static privacy rules, while allowing proven in-bundle references in SKILL.md.
 */
export function checkGlobalSkillPrivacyGate(
  candidate: GlobalSkillPrivacyCandidate,
  ctx?: GlobalPrivacyContext,
): GlobalPrivacyResult {
  const rawFields = [
    candidate.name,
    candidate.description,
    candidate.instructions,
    ...candidate.files.flatMap((file) => [file.path, file.content]),
  ].filter(Boolean);

  const staticCheck = checkCommonStaticPrivacy(rawFields, ctx);
  if (!staticCheck.allowed) return staticCheck;

  const bundlePaths = new Set(candidate.files.map((file) => file.path));
  const sanitizedInstructions = stripProvenSkillBundleRefs(candidate.instructions, bundlePaths);

  const relPathFields = [
    candidate.name,
    candidate.description,
    sanitizedInstructions,
    ...candidate.files.map((file) => file.content),
  ].filter(Boolean);

  if (REPO_REL_PATH.test(relPathFields.join("\n"))) {
    return { allowed: false, reason: "Contains a repository-specific relative file path." };
  }

  return { allowed: true };
}
