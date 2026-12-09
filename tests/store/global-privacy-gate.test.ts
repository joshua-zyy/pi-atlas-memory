import assert from "node:assert/strict";
import { test } from "node:test";
import { checkGlobalPrivacyGate } from "../../src/store/global-privacy-gate.js";

const CTX = {
  cwd: "D:/work/acme-billing-service",
  repoRoot: "D:/work/acme-billing-service",
  project: "acme-billing-service-a1b2c3d4",
};

test("global privacy gate allows clean repo-agnostic engineering lessons", () => {
  const res = checkGlobalPrivacyGate({
    topic: "node-test-timeout-debugging",
    summary: "Pass --test-timeout when isolating slow Node test runner suites.",
    content: "Use `node --import tsx --test --test-timeout=30000` to catch hanging handles quickly without waiting for default timeouts.",
  }, CTX);
  assert.deepEqual(res, { allowed: true });
});

test("global privacy gate blocks local paths, repo identifiers, private paths, SHAs, anchors, and secrets", () => {
  const blockedCases: Array<[string, { topic: string; summary: string; content: string }]> = [
    ["windows absolute path", { topic: "win-path", summary: "Path note", content: "Check C:\\Users\\alice\\work\\file.txt before building." }],
    ["unix absolute path", { topic: "unix-path", summary: "Path note", content: "Config lives at /Users/alice/.config/tool.json." }],
    ["workspace absolute path", { topic: "workspace-path", summary: "Path note", content: "Read /workspace/team/private-config.yaml before building." }],
    ["unc path", { topic: "unc-path", summary: "Share note", content: "Artifacts are mirrored on \\\\fileserver\\builds." }],
    ["originating repo name", { topic: "repo-leak", summary: "Service note", content: "In acme-billing-service always run lint first." }],
    ["project id", { topic: "proj-leak", summary: "ID note", content: "Remember acme-billing-service-a1b2c3d4 uses strict mode." }],
    ["repo relative path", { topic: "rel-path", summary: "Code note", content: "Update src/store/topic-store.ts when changing limits." }],
    ["windows repo relative path", { topic: "win-rel-path", summary: "Code note", content: "Check src\\internal\\routes.ts before deploy." }],
    ["unicode unix absolute path", { topic: "cjk-unix-path", summary: "Path note", content: "File stored at /工作区/团队/config.yaml." }],
    ["tools relative path", { topic: "tools-path", summary: "Release note", content: "Run tools/release.sh before tagging." }],
    ["dot-slash relative path", { topic: "dot-rel", summary: "Code note", content: "Keep ./scripts/deploy.sh executable." }],
    ["session anchor", { topic: "anchor-leak", summary: "Trace note", content: "Confirmed in [ab12cd34:L42] during debugging." }],
    ["commit sha", { topic: "sha-leak", summary: "Git note", content: "Fixed in commit 56f6f1c25ef27a34 after release." }],
    ["private network ip", { topic: "ip-leak", summary: "Host note", content: "Staging proxy runs on 192.168.10.24:8080." }],
    ["ssh git remote", { topic: "ssh-leak", summary: "Remote note", content: "Push to git@github.com:private-org/secret-repo.git." }],
    ["ssh url remote", { topic: "ssh-url", summary: "Remote note", content: "Fetch from ssh://git@internal.example/org/repo.git." }],
    ["tmp unix path", { topic: "tmp-path", summary: "Temp note", content: "Cache file at /tmp/synthetic/config.json." }],
    ["github workflow path", { topic: "gh-path", summary: "CI note", content: "Edit .github/workflows/release.yml before tagging." }],
    ["ipv6 private address", { topic: "ipv6-leak", summary: "Host note", content: "Internal registry runs at [fd00::1]:5000." }],
    ["openssh private key header", { topic: "openssh-key", summary: "Key note", content: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc" }],
    ["secret credential", { topic: "secret-leak", summary: "Auth note", content: "Use token ghp_1234567890abcdef123456 for CI." }],
  ];

  for (const [label, candidate] of blockedCases) {
    const res = checkGlobalPrivacyGate(candidate, CTX);
    assert.equal(res.allowed, false, `Expected privacy gate to block: ${label}`);
  }
});
