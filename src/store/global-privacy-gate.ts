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

  if (REPO_REL_PATH.test(combined)) {
    return { allowed: false, reason: "Contains a repository-specific relative file path." };
  }

  if (containsIdentifier(combined, ctx.project)) {
    return { allowed: false, reason: `References project ID "${ctx.project}".` };
  }

  const repoName = path.basename(ctx.repoRoot ?? ctx.cwd);
  if (repoName && containsIdentifier(combined, repoName)) {
    return { allowed: false, reason: `References originating repository name "${repoName}".` };
  }

  return { allowed: true };
}
