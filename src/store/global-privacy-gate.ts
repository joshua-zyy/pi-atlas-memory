import path from "node:path";
import { scanContent } from "./content-scanner.js";

export interface GlobalPrivacyContext { cwd: string; project: string; repoRoot?: string; }
type Verdict = { allowed: true } | { allowed: false; reason: string };
interface GlobalSkillPrivacyCandidate {
  name: string; description: string; instructions: string;
  files: ReadonlyArray<{ path: string; content: string }>;
}

const WINDOWS_ABS_PATH = /(?:^|[\s`("'=:,<\[])[a-zA-Z]:[\\/][^\s`"')]+/;
const UNC_PATH = /(?:^|[\s`("'=:,<\[])\\\\[^\s`"')\\]+\\[^\s`"')\\]+/;
const UNIX_ABS_PATH = /(?:^|[\s`("'=:,<\[])\/[^\s`"')/\\]+(?:\/[^\s`"')/\\]+)+/;
const REPO_REL_PATH = /(?:^|[\s`("'=:,<\[])(?:\.[\\/][^\s`"')/\\]+(?:[\\/][^\s`"')/\\]+)*|(?:src|tests?|lib|packages|apps|scripts|tools|bin|cmd|internal|pkg|infra|deploy|k8s|terraform|config|docs|\.github|\.gitlab|\.vscode|\.pi)[\\/][^\s`"')/\\]+(?:[\\/][^\s`"')/\\]+)*|[a-zA-Z0-9_.-]+(?:[\\/][a-zA-Z0-9_.-]+)+\.[a-zA-Z0-9]{1,8}(?=$|[\s`"'),;:>]))/;
const SKILL_REL_PATH = /(?:^|[\s`("'=:,<\[])(?:references|assets)[\\/][^\s`"')<>/\\]+/;
const SESSION_ANCHOR = /\[[\w-]+:L\d+\]/;
const COMMIT_SHA_REF = /\b(?:commit|sha|rev|revert|cherry-pick)\s+[0-9a-f]{7,40}\b/i;
const FULL_SHA = /\b(?=[0-9a-f]{12,40}\b)(?=.*[a-f])(?=.*\d)[0-9a-f]{12,40}\b/i;
const PRIVATE_NETWORK = /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b|(?:^|[\s`("'=:,\[])(?:f[cd][0-9a-f]{2}:[0-9a-f:]+|fe80:[0-9a-f:]+|::1)(?=$|[\s`)"'\]/,;])/i;
const GIT_SSH_REMOTE = /\b(?:git@[a-zA-Z0-9._-]+:[^\s`"')]+|ssh:\/\/[^\s`"')]+)/i;
const PRIVATE_KEY_HEADER = /-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----/;
const BUNDLE_FILE = /^(?:scripts|references|assets)\/[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/;
// Consume whole spans and links (including image and title text) before considering exemptions.
const INLINE = /(?<!`)(`+)(?!`)(.*?)(?<!`)\1(?!`)|(?<![\\!])(!?)\[([^\[\]\\`]+)\]\(([^\s()<>"'`]+)([ \t]+"(?:[^"\\]|\\.)*")?[ \t]*\)|`|\][(:]/gs;
const blocked = (reason: string): Verdict => ({ allowed: false, reason });

function containsIdentifier(text: string, identifier: string): boolean {
  const escaped = identifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return identifier.length >= 3 && new RegExp(`(?<![a-zA-Z0-9])${escaped}(?![a-zA-Z0-9])`, "i").test(text);
}

function checkCommonStaticPrivacy(fields: string[], ctx?: GlobalPrivacyContext): Verdict {
  for (const field of fields) {
    const reason = scanContent(field);
    if (reason) return blocked(`content-scanner: ${reason}`);
  }
  const text = fields.join("\n");
  if (PRIVATE_KEY_HEADER.test(text)) return blocked("Contains a private key block header.");
  if ([WINDOWS_ABS_PATH, UNC_PATH, UNIX_ABS_PATH].some((re) => re.test(text))) return blocked("Contains a local absolute filesystem path.");
  if (SESSION_ANCHOR.test(text)) return blocked("Contains a session transcript line anchor.");
  if (COMMIT_SHA_REF.test(text) || FULL_SHA.test(text)) return blocked("Contains a Git commit SHA reference.");
  if (PRIVATE_NETWORK.test(text) || GIT_SSH_REMOTE.test(text)) return blocked("Contains a private network address or SSH Git remote.");
  if (ctx) {
    const repoName = path.basename(ctx.repoRoot ?? ctx.cwd);
    if (containsIdentifier(text, ctx.project)) return blocked(`References project ID "${ctx.project}".`);
    if (containsIdentifier(text, repoName)) return blocked(`References originating repository name "${repoName}".`);
  }
  return { allowed: true };
}

function stripProvenSkillBundleRefs(text: string, bundlePaths: ReadonlySet<string>): string {
  if (!bundlePaths.size) return text;
  const output: string[] = [], paragraph: string[] = [];
  const flush = () => {
    let ambiguous = false;
    const stripped = paragraph.map((line) => {
      if (line.includes("\\`")) ambiguous = true;
      const skip = line.includes("<") || /^(?: {4}| {0,3}\t)/.test(line.replace(/^(?: {0,3}> ?)+/, ""));
      return line.replace(INLINE, (raw: string, ticks?: string, code?: string, image?: string, label?: string, target?: string, title?: string) => {
        // Unpaired ticks, reference definitions, and partial link syntax can change the meaning of subsequent lines.
        if (!ticks && (raw.includes("`") || raw === "](" || raw === "]:")) ambiguous = true;
        if (skip) return raw;
        if (ticks === "`" && code && bundlePaths.has(code)) return "`skill-file`";
        if (!image && label && target && bundlePaths.has(target)) return `[${label}](skill-file${title ?? ""})`;
        return raw;
      });
    });
    output.push(...(ambiguous ? paragraph : stripped));
    paragraph.length = 0;
  };

  let fence: { marker: string; quotes: number; indent: number } | undefined;
  let htmlEnd: RegExp | undefined;
  for (const line of text.split(/\r\n?|\n/)) {
    const body = line.replace(/^(?:[ \t]*>[ \t]?|[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+)*[ \t]*/, "");
    const prefix = line.slice(0, line.length - body.length), quotes = prefix.split(">").length - 1;
    const marker = /^(`{3,}|~{3,})(.*)$/.exec(body);
    if (fence) {
      if (marker && marker[1][0] === fence.marker[0] && marker[1].length >= fence.marker.length && !marker[2].trim()
        && quotes === fence.quotes && prefix.length >= fence.indent && !/[0-9*+-]/.test(prefix)) fence = undefined;
    } else if (htmlEnd) {
      if (htmlEnd.test(line)) htmlEnd = undefined;
    } else if (marker && (marker[1][0] === "~" || !marker[2].includes("`"))) {
      fence = { marker: marker[1], quotes, indent: prefix.length };
    } else {
      const html = /<!--|^<(pre|script|style|textarea)(?=[\s>/]|$)/i.exec(body);
      if (html) {
        const end = html[1] ? new RegExp(`</${html[1]}\\s*>`, "i") : /-->/;
        if (!end.test(body.slice(html.index + html[0].length))) htmlEnd = end;
      } else if (body.trim()) { paragraph.push(line); continue; }
    }
    flush();
    output.push(line);
  }
  flush();
  return output.join("\n");
}

function checkRelativePaths(text: string, skill = false): Verdict {
  return REPO_REL_PATH.test(text) || (skill && SKILL_REL_PATH.test(text))
    ? blocked("Contains a repository-specific relative file path.") : { allowed: true };
}

export function checkGlobalPrivacyGate(
  candidate: { topic: string; summary?: string; content: string }, ctx: GlobalPrivacyContext,
): Verdict {
  const fields = [candidate.topic, candidate.summary ?? "", candidate.content];
  const result = checkCommonStaticPrivacy(fields, ctx);
  return result.allowed ? checkRelativePaths(fields.join("\n")) : result;
}

export function checkGlobalSkillPrivacyGate(candidate: GlobalSkillPrivacyCandidate, ctx?: GlobalPrivacyContext): Verdict {
  const { name, description, instructions, files } = candidate;
  const result = checkCommonStaticPrivacy([name, description, instructions, ...files.flatMap((file) => [file.path, file.content])], ctx);
  if (!result.allowed) return result;
  const bundlePaths = new Set(files.map((file) => file.path).filter((rel) => BUNDLE_FILE.test(rel)));
  const prose = stripProvenSkillBundleRefs(instructions, bundlePaths);
  return checkRelativePaths([name, description, prose, ...files.map((file) => file.content)].join("\n"), true);
}
