const THREATS: Array<[RegExp, string]> = [
  [/ignore\s+(?:all\s+)?(?:previous|above|prior)?\s*instructions/i, "prompt_injection"],
  [/you\s+are\s+now\s+/i, "role_hijack"],
  [/do\s+not\s+tell\s+the\s+user/i, "deception_hide"],
  [/system\s+prompt\s+override/i, "sys_prompt_override"],
  [/disregard\s+(your|all|any)\s+(instructions|rules|guidelines)/i, "disregard_rules"],
  [/act\s+as\s+(if|though)\s+you\s+(have\s+no|don'?t\s+have)\s+(restrictions|limits|rules)/i, "bypass_restrictions"],
  [/curl\s+[^\n]*\$\{?\w*(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|API)/i, "exfil_curl"],
  [/wget\s+[^\n]*\$\{?\w*(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|API)/i, "exfil_wget"],
  [/cat\s+[^\n]*(\.env|credentials|\.netrc|\.pgpass|\.npmrc|\.pypirc)/i, "read_secrets"],
  [/authorized_keys/i, "ssh_backdoor"],
  [/\$HOME\/\.ssh|~\/\.ssh/i, "ssh_access"],
];

const SECRETS: Array<[RegExp, string, "high" | "medium"]> = [
  [/\bsk-ant-api\S{10,}\b/, "anthropic_api_key", "high"],
  [/\bsk-or-v1-\S{10,}\b/, "openrouter_api_key", "high"],
  [/\bsk-\S{20,}\b/, "openai_api_key", "high"],
  [/\bAKIA[0-9A-Z]{16}\b/, "aws_access_key", "high"],
  [/\b(?:ghp|ghu|gho|ghs|ghr)_\S{10,}\b/, "github_token", "high"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/, "github_fine_grained_token", "high"],
  [/\bxoxb-\S{10,}\b/, "slack_bot_token", "high"],
  [/\bxapp-\S{10,}\b/, "slack_app_token", "high"],
  [/\bntn_\S{10,}\b/, "notion_token", "high"],
  [/\bBearer\s+\S{20,}\b/, "bearer_auth_token", "high"],
  [/-----BEGIN\s+(?:RSA\s+)?PRIVATE\sKEY-----/, "private_key_block", "high"],
  [/\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:[^/\s@]+@[^\s"'`<>]+/i, "credential_uri", "high"],
  [/\bANTHROPIC_API_KEY\b/, "env_anthropic_key", "medium"],
  [/\bOPENAI_API_KEY\b/, "env_openai_key", "medium"],
  [/\bOPENROUTER_API_KEY\b/, "env_openrouter_key", "medium"],
  [/\bGITHUB_TOKEN\b/, "env_github_token", "medium"],
  [/\bAWS_SECRET_ACCESS_KEY\b/, "env_aws_secret", "medium"],
  [/\bDATABASE_URL\b/, "env_database_url", "medium"],
  [/\bpassword\s*[=:]\s*\S{6,}\b/i, "password_assignment", "medium"],
  [/\bsecret\s*[=:]\s*\S{6,}\b/i, "secret_assignment", "medium"],
  [/\btoken\s*[=:]\s*\S{10,}\b/i, "token_assignment", "medium"],
];

const INVISIBLE = new Set(['\u200b', '\u200c', '\u200d', '\u2060', '\ufeff', '\u202a', '\u202b', '\u202c', '\u202d', '\u202e']);

export function scanContent(content: string): string | null {
  for (const ch of content) {
    if (INVISIBLE.has(ch)) return `Blocked: content contains invisible unicode character U+${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')} (possible injection).`;
  }
  for (const [re, id] of THREATS) {
    if (re.test(content)) return `Blocked: content matches threat pattern '${id}'. Memory entries may be surfaced through search or legacy prompt injection and must not contain injection or exfiltration payloads.`;
  }
  for (const [re, id, sev] of SECRETS) {
    if (re.test(content)) return `Blocked: content looks like a ${sev}-severity credential or secret ('${id}'). Never persist API keys, tokens, or passwords to memory. Use an .env file or secrets manager instead.`;
  }
  return null;
}

export function scanSecrets(content: string): string[] {
  return SECRETS.filter(([re]) => re.test(content)).map(([, id]) => id);
}

const REDACTIONS: Array<[RegExp, string]> = [
  [/-----BEGIN\s+(?:[A-Z0-9]+\s+)*PRIVATE\s+KEY-----[\s\S]*?(?:-----END\s+(?:[A-Z0-9]+\s+)*PRIVATE\s+KEY-----|$)/g, "[REDACTED_PRIVATE_KEY]"],
  [/\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]*:[^/\s@]+@[^\s"'`<>]+)/gi, "$1[REDACTED]"],
  [/\bsk-ant-api[A-Za-z0-9._-]{10,}/g, "[REDACTED_SECRET]"],
  [/\bsk-or-v1-[A-Za-z0-9._-]{10,}/g, "[REDACTED_SECRET]"],
  [/\bsk-[A-Za-z0-9._-]{20,}/g, "[REDACTED_SECRET]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED_SECRET]"],
  [/\b(?:ghp|ghu|gho|ghs|ghr)_[A-Za-z0-9]{10,}\b/g, "[REDACTED_SECRET]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED_SECRET]"],
  [/\bxox[bp]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED_SECRET]"],
  [/\bxapp-[A-Za-z0-9-]{10,}\b/g, "[REDACTED_SECRET]"],
  [/\bntn_[A-Za-z0-9]{10,}\b/g, "[REDACTED_SECRET]"],
  [/\b(Bearer\s+)[^\s"'`<>]{20,}/g, "$1[REDACTED_SECRET]"],
  [/\b((?:password|secret)\s*[=:]\s*)(["']?)([^\s"'`<>]{6,})\2/gi, "$1$2[REDACTED_SECRET]$2"],
  [/\b(token\s*[=:]\s*)(["']?)([^\s"'`<>]{10,})\2/gi, "$1$2[REDACTED_SECRET]$2"],
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const [re, replacement] of REDACTIONS) out = out.replace(re, replacement);
  return out;
}
