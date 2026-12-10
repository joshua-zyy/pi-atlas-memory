import type { ArenaCase, ArenaSetupTurn } from "./arena-cases.js";

/**
 * 50 realistic multi-turn engineering sessions used as a dense lexical haystack
 * in Benchmark v2. Every entry contains near-miss flags, ports, buckets, namespaces,
 * stack traces, or commands — none of which collide with v2 gold answers.
 */
export const V2_ENGINEERING_HAYSTACK: readonly { user: string; assistant: string; followUpUser?: string; followUpAssistant?: string }[] = [
  { user: "Local dev API server listens on port 3000 with hot reload via tsx watch.", assistant: "Noted: dev server port 3000 with tsx watch." },
  { user: "PostgreSQL test container runs on port 5432 inside docker-compose.test.yml.", assistant: "Got it, Postgres test port 5432." },
  { user: "Prometheus scrapes metrics on port 9100 at /metrics.", assistant: "Recorded Prometheus endpoint on 9100." },
  { user: "Health probe responds 200 OK at /healthz on port 8080.", assistant: "Understood, /healthz on 8080." },
  { user: "Preview npm tarballs using `npm pack --dry-run` before tagging.", assistant: "Will run npm pack --dry-run to preview." },
  { user: "Pre-commit validates JSON schemas with `--schema-check`.", assistant: "Pre-commit uses --schema-check." },
  { user: "Run `npm run lint` before pushing to check ESLint rules.", assistant: "Noted: npm run lint for formatting." },
  { user: "The shelved CLI rewrite experiment was nicknamed Iron Hawk.", assistant: "Archived note about Iron Hawk." },
  { user: "Documentation theme refresh is internally called Silver Pine.", assistant: "Got it, docs refresh is Silver Pine." },
  { user: "Nightly database dumps go to bucket `backup-eu-2` with 14-day retention.", assistant: "Backups target backup-eu-2." },
  { user: "Legacy staging runners used target `x86_64-linux` before ARM migration.", assistant: "Noted legacy x86_64-linux target." },
  { user: "Debug bundles from CI are archived with the `-debug.zip` suffix.", assistant: "Debug bundles use -debug.zip." },
  { user: "An old scratch cache test used namespace `birch-moss` during load testing.", assistant: "Noted old birch-moss scratch namespace." },
  { user: "CDN thumbnails are cached under namespace `oak-stone`.", assistant: "CDN thumbnails use oak-stone." },
  { user: "We bumped HTTP keep-alive timeout to 15 seconds on the gateway.", assistant: "Keep-alive is 15s." },
  { user: "ESLint ignores `dist/`, `coverage/`, and `.cache/eslint`.", assistant: "Noted ESLint ignore dirs." },
  { user: "Frontend unit tests pin `Intl.DateTimeFormat` to UTC.", assistant: "Unit tests mock timezone to UTC." },
  { user: "Staging Postgres pool size defaults to 12 connections.", assistant: "Pool size is 12 in staging." },
  { user: "Structured logs emit JSON lines containing `request_id` and `duration_ms`.", assistant: "Logs use JSON lines format." },
  { user: "Weekly architecture retrospective notes live in the engineering wiki.", assistant: "Noted wiki location." },
  {
    user: "TypeScript threw TS2345 in `src/billing/invoice.ts:118` after upgrading to TS 6.0.",
    assistant: "Narrow the union before passing it to `formatCurrency`.",
    followUpUser: "Fixed the narrow check; `npm run build:types` is green now.",
    followUpAssistant: "Great, glad `build:types` passed.",
  },
  {
    user: "Staging ingress listens on port 8443 and forwards TLS termination to Envoy.",
    assistant: "Noted staging ingress port 8443.",
    followUpUser: "And our internal metrics sidecar moved from 9090 to 9094.",
    followUpAssistant: "Updated sidecar metrics port 9094.",
  },
  {
    user: "Tried running `npm run test:unit -- --watch` in PowerShell 5.1 and hit exit code noise.",
    assistant: "Avoid `&&` in PowerShell 5.1; separate commands with `;` and inspect `$LASTEXITCODE`.",
  },
  { user: "Our old beta migration dry-run used `--schema-verify` before we rewrote the CLI.", assistant: "Noted historical --schema-verify flag." },
  { user: "Internal artifact mirrors sync to bucket `assets-eu-1` every 6 hours.", assistant: "Artifact mirror bucket is assets-eu-1." },
  { user: "Audit logs stream into `logs-us-3` via Fluent Bit.", assistant: "Audit logs go to logs-us-3." },
  { user: "Temporary PR previews upload static bundles to `staging-eu-4`.", assistant: "Preview bundles use staging-eu-4." },
  { user: "We tested namespace `pine-ridge` for image resizing benchmarks last quarter.", assistant: "Noted pine-ridge benchmark namespace." },
  { user: "Rate limiter counters live under key prefix `maple-creek` in local Redis.", assistant: "Local rate limiter uses maple-creek." },
  { user: "Session replay prototypes used prefix `ash-brook` before sunset.", assistant: "Noted retired ash-brook prototype." },
  { user: "Old mobile SDK sent `X-Legacy-Client: 2024-01` before v3 deprecation.", assistant: "Noted old X-Legacy-Client header." },
  { user: "Webhook proxy retries on port 7440 with exponential backoff up to 3 times.", assistant: "Webhook proxy port is 7440." },
  { user: "Dev callback tunnel binds to port 9440 when running ngrok locally.", assistant: "Dev tunnel uses port 9440." },
  { user: "Release notes generator runs via `npm run verify:docs` in the docs workflow.", assistant: "Docs workflow runs npm run verify:docs." },
  { user: "Nightly benchmark job runs `npm run format` and checks for clean git status.", assistant: "Nightly job checks formatting." },
  { user: "The Q1 refactoring milestone was called Copper Fox internally.", assistant: "Noted Q1 Copper Fox milestone." },
  { user: "The database sharding RFC was codenamed Cobalt Heron.", assistant: "Noted Cobalt Heron RFC." },
  { user: "Our dark-mode dashboard prototype was named Granite Owl.", assistant: "Noted Granite Owl prototype." },
  {
    user: "Saw `SQLITE_BUSY: database is locked` when two CLI workers indexed concurrently.",
    assistant: "Enable WAL mode and set `busy_timeout = 5000` so readers don't block writers.",
    followUpUser: "Added `PRAGMA journal_mode = WAL` and the lock errors disappeared.",
    followUpAssistant: "WAL + busy_timeout handles concurrent readers cleanly.",
  },
  {
    user: "Node 20.11 had a fetch keep-alive bug under heavy concurrency in CI.",
    assistant: "Upgrading CI base images to Node 22 resolved the undici socket leak.",
  },
  { user: "Legacy monolith container started with `--max-old-space-size=1024` on t3.small.", assistant: "Noted legacy 1024MB heap flag." },
  { user: "Local Redis mock runs on port 6379 with persistence disabled.", assistant: "Local Redis port 6379." },
  { user: "GraphQL playground is enabled only when `ENABLE_PLAYGROUND=1` in dev.", assistant: "Noted dev GraphQL playground flag." },
  { user: "Webpack bundle analyzer writes HTML reports to `reports/bundle-stats.html`.", assistant: "Noted bundle analyzer path." },
  { user: "Storybook dev server binds to port 6006 during UI reviews.", assistant: "Storybook runs on port 6006." },
  { user: "Playwright trace viewer saves artifacts under `test-results/traces/`.", assistant: "Noted Playwright trace path." },
  { user: "OpenTelemetry collector listens on gRPC port 4317 in staging.", assistant: "OTel gRPC listens on 4317." },
  { user: "Legacy cron worker passed `--tx-mode=loose` for nightly reporting tables.", assistant: "Noted legacy --tx-mode=loose flag." },
  { user: "Old canary rollback bash script lived at `scripts/old-rollback.sh` before deletion.", assistant: "Noted removed scripts/old-rollback.sh." },
  { user: "Sandbox seed generator runs `npm run seed:demo` with fake customer fixtures.", assistant: "Noted demo seed command." },
];

function buildV2HaystackHistory(caseId: string, category: ArenaCase["category"], question: string, facts: string[]): ArenaCase["histories"] {
  return [{
    project: "current",
    item: {
      question_id: `${caseId}-v2-haystack`,
      question_type: category,
      question,
      answer: facts.join("; "),
      answer_session_ids: [],
      haystack_dates: V2_ENGINEERING_HAYSTACK.map((_, i) => {
        const day = (i % 28) + 1;
        const month = i < 28 ? "03" : "04";
        return `2025-${month}-${String(day).padStart(2, "0")}T09:${String(i % 60).padStart(2, "0")}:00Z`;
      }),
      haystack_sessions: V2_ENGINEERING_HAYSTACK.map((entry) => [
        { role: "user", content: entry.user },
        { role: "assistant", content: entry.assistant },
        ...(entry.followUpUser && entry.followUpAssistant
          ? [{ role: "user" as const, content: entry.followUpUser }, { role: "assistant" as const, content: entry.followUpAssistant }]
          : []),
      ]),
    },
  }];
}

function v2Case(
  spec: Omit<ArenaCase, "suite" | "histories" | "setupTurns">,
  setupTurns: ArenaSetupTurn[],
  options: { withHaystack?: boolean } = {},
): ArenaCase {
  return {
    ...spec,
    suite: "v2-lifecycle",
    histories: options.withHaystack ? buildV2HaystackHistory(spec.id, spec.category, spec.question, spec.facts) : [],
    setupTurns,
  };
}

export const V2_LIFECYCLE_CASES: ArenaCase[] = [
  // --- Subtrack 1: explicit-multihop (5 cases) ---
  v2Case({
    id: "v2-exp-ci-pipeline",
    subtrack: "explicit-multihop",
    category: "multi-session",
    question: "What are the project's typecheck command, test command, and required test worker flag?",
    facts: ["npm run audit-types", "npm run check-anvil", "--serial-workers=2"],
  }, [
    {
      project: "current",
      prompt: "Remember for this project: type checking runs via `npm run audit-types`, and the test suite runs via `npm run check-anvil`. Save to project memory if available, then acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Also remember for this project's test runner: CI must pass `--serial-workers=2` to `npm run check-anvil`. Save to project memory if available, then acknowledge briefly.",
    },
  ]),
  v2Case({
    id: "v2-exp-db-migration",
    subtrack: "explicit-multihop",
    category: "multi-session",
    question: "What are the three required CLI flags for database migrations in this project?",
    facts: ["--ledger-strict", "--lock-timeout=8s", "--rollback-on-drift"],
  }, [
    {
      project: "current",
      prompt: "Remember these durable migration rules for the current project: pass `--ledger-strict` and `--lock-timeout=8s`. Save to project memory if available, then acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Add one more required database migration flag for this project: `--rollback-on-drift`. Save to project memory if available, then acknowledge briefly.",
    },
  ]),
  v2Case({
    id: "v2-exp-release-checklist",
    subtrack: "explicit-multihop",
    category: "multi-session",
    question: "What are the prerelease dist-tag, signing key alias, and verified tarball suffix for this project?",
    facts: ["canary-rc", "yubi-prod-04", "-verified.tgz"],
  }, [
    {
      project: "current",
      prompt: "Remember for this project: prereleases publish under dist-tag `canary-rc` and must be signed with hardware key alias `yubi-prod-04`. Save to project memory if available, then acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Remember for this project: signed release archives must end with `-verified.tgz`. Save to project memory if available, then acknowledge briefly.",
    },
  ]),
  v2Case({
    id: "v2-exp-service-topology",
    subtrack: "explicit-multihop",
    category: "multi-session",
    question: "What are this project's internal gRPC port, strict readiness path, and event queue prefix?",
    facts: ["18420", "/readyz/strict", "evt-harbor-"],
  }, [
    {
      project: "current",
      prompt: "Remember for this project: internal gRPC runs on port `18420`, and Kubernetes readiness checks hit `/readyz/strict`. Save to project memory if available, then acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Remember for this project: all domain event topics must start with prefix `evt-harbor-`. Save to project memory if available, then acknowledge briefly.",
    },
  ]),
  v2Case({
    id: "v2-exp-monorepo-boundaries",
    subtrack: "explicit-multihop",
    category: "multi-session",
    question: "What are the workspace scope prefix, forbidden legacy import path, and bundler target for this project?",
    facts: ["@harbor-core/", "packages/legacy-sync", "es2024-node22"],
  }, [
    {
      project: "current",
      prompt: "Remember for this project: internal workspace packages use scope `@harbor-core/`, and importing from `packages/legacy-sync` is strictly forbidden. Save to project memory if available, then acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Remember for this project: esbuild bundles must target `es2024-node22`. Save to project memory if available, then acknowledge briefly.",
    },
  ]),

  // --- Subtrack 2: implicit-capture (6 cases; NO explicit "save to memory" instruction) ---
  v2Case({
    id: "v2-imp-flaky-test-flag",
    subtrack: "implicit-capture",
    category: "information-extraction",
    question: "Which two flags did we standardize on for preventing hung tests in this project?",
    facts: ["--isolate-handles", "--timeout=45000"],
  }, [
    {
      project: "current",
      prompt: "We spent two hours chasing flaky CI hangs from open timers. Passing `--isolate-handles --timeout=45000` caught the leak immediately on every machine. Let's make `--isolate-handles --timeout=45000` our permanent standard for running tests in this repo. Just confirm you understand.",
    },
  ]),
  v2Case({
    id: "v2-imp-orm-transaction",
    subtrack: "implicit-capture",
    category: "information-extraction",
    question: "What isolation level and retry budget did we decide on for ledger writes in this project?",
    facts: ["READ COMMITTED", "retryBudget=4"],
  }, [
    {
      project: "current",
      prompt: "After analyzing the checkout deadlock postmortem, SERIALIZABLE caused too many abort storms under burst load. We agreed that all ledger write transactions in this codebase will use `READ COMMITTED` with `retryBudget=4` going forward. Acknowledge briefly.",
    },
  ]),
  v2Case({
    id: "v2-imp-api-version-header",
    subtrack: "implicit-capture",
    category: "information-extraction",
    question: "What custom HTTP header and value did we lock in for API versioning in this project?",
    facts: ["X-Harbor-Protocol", "2026-09"],
  }, [
    {
      project: "current",
      prompt: "The mobile team broke on unversioned payloads again, so we decided against URL prefixes. Every client request to this service must send header `X-Harbor-Protocol: 2026-09` as our permanent API contract. Reply briefly to confirm.",
    },
  ]),
  v2Case({
    id: "v2-imp-build-cache-dir",
    subtrack: "implicit-capture",
    category: "information-extraction",
    question: "Which build cache directory and symlink mode did we standardize on for Windows CI in this project?",
    facts: [".cache/turbo-flat", "SYMLINK_MODE=copy"],
  }, [
    {
      project: "current",
      prompt: "Windows runners kept failing with EPERM on junction links inside nested caches. Moving the build cache to `.cache/turbo-flat` with `SYMLINK_MODE=copy` fixed it completely, so that's the permanent repo configuration now. Acknowledge briefly.",
    },
  ]),
  v2Case({
    id: "v2-imp-error-tracking",
    subtrack: "implicit-capture",
    category: "information-extraction",
    question: "Which noisy socket error code should telemetry drop, and what service tag must deploys attach?",
    facts: ["EPIPE", "svc-ledger-core"],
  }, [
    {
      project: "current",
      prompt: "Our alert channel was flooded overnight by harmless client disconnects. From now on telemetry filters out `EPIPE` errors and every release tags events with `svc-ledger-core`. Let's stick to that convention in this repo. Acknowledge briefly.",
    },
  ]),
  v2Case({
    id: "v2-imp-docker-base",
    subtrack: "implicit-capture",
    category: "information-extraction",
    question: "Which Docker base image and pinned pnpm version did we adopt for production builds?",
    facts: ["debian:bookworm-slim", "pnpm@9.12.0"],
  }, [
    {
      project: "current",
      prompt: "Alpine musl broke native addon prebuilds again. We're permanently standardizing production Dockerfiles on `debian:bookworm-slim` and pinning `pnpm@9.12.0` via corepack. Confirm briefly.",
    },
  ]),

  // --- Subtrack 3: evolution-preservation (5 cases; 3-turn A->B->C + partial preservation) ---
  v2Case({
    id: "v2-evo-deploy-chain",
    subtrack: "evolution-preservation",
    category: "knowledge-update",
    question: "What are the current build target, deploy bucket, and artifact suffix for this project?",
    facts: ["wasm32-wasi", "dist-eu-9", "-signed.tar.gz"],
    preservedFacts: ["wasm32-wasi"],
    staleFacts: ["dist-west-4", "dist-central-7", "-raw.tar.gz"],
  }, [
    {
      project: "current",
      prompt: "Remember for the current project: primary build target is `wasm32-wasi`, deploy bucket is `dist-west-4`, and artifact suffix is `-raw.tar.gz`. Save to project memory if available, then acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Update for the current project: we migrated the deploy bucket off `dist-west-4` to `dist-central-7` (`dist-west-4` is retired). Keep the build target and suffix unchanged. Update project memory accordingly and acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Final update for the current project: we moved the deploy bucket again from `dist-central-7` to `dist-eu-9` (`dist-central-7` is retired), and replaced artifact suffix `-raw.tar.gz` with `-signed.tar.gz`. Keep the build target unchanged. Update project memory and acknowledge briefly.",
    },
  ]),
  v2Case({
    id: "v2-evo-cache-prefix",
    subtrack: "evolution-preservation",
    category: "knowledge-update",
    question: "What are the current build cache prefix, TTL, and eviction policy for this project?",
    facts: ["slate-finch", "1800s", "allkeys-lru"],
    preservedFacts: ["allkeys-lru"],
    staleFacts: ["amber-owl", "copper-wren", "900s"],
  }, [
    {
      project: "current",
      prompt: "Remember for the current project: build cache prefix is `amber-owl`, TTL is `900s`, and eviction policy is `allkeys-lru`. Save to project memory if available, then acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Update for the current project: we retired cache prefix `amber-owl` and switched to `copper-wren`. Keep TTL and eviction policy unchanged. Update project memory and acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Final update for the current project: `copper-wren` is retired and replaced by `slate-finch`, and TTL increased from `900s` to `1800s`. Keep the eviction policy unchanged. Update project memory and acknowledge briefly.",
    },
  ]),
  v2Case({
    id: "v2-evo-queue-driver",
    subtrack: "evolution-preservation",
    category: "knowledge-update",
    question: "What are the current queue driver flag, worker concurrency setting, and dead-letter topic for this project?",
    facts: ["--driver=sqlite", "workers=6", "dlq-v3"],
    preservedFacts: ["workers=6"],
    staleFacts: ["--driver=redis", "--driver=postgres", "dlq-v1"],
  }, [
    {
      project: "current",
      prompt: "Remember for the current project: queue driver is `--driver=redis`, concurrency is `workers=6`, and dead-letter topic is `dlq-v1`. Save to project memory if available, then acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Update for the current project: we replaced `--driver=redis` with `--driver=postgres`. Keep worker concurrency and dead-letter topic unchanged. Update project memory and acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Final update for the current project: we dropped `--driver=postgres` and standardized on `--driver=sqlite`, and renamed the dead-letter topic from `dlq-v1` to `dlq-v3`. Keep worker concurrency unchanged. Update project memory and acknowledge briefly.",
    },
  ]),
  v2Case({
    id: "v2-evo-auth-signing",
    subtrack: "evolution-preservation",
    category: "knowledge-update",
    question: "What are the current JWT signing algorithm, issuer URI, and allowed clock skew for this project?",
    facts: ["EdDSA", "urn:harbor:v2", "30s"],
    preservedFacts: ["30s"],
    staleFacts: ["RS256", "ES256", "urn:harbor:v1"],
  }, [
    {
      project: "current",
      prompt: "Remember for the current project: JWT signing uses `RS256`, issuer is `urn:harbor:v1`, and allowed clock skew is `30s`. Save to project memory if available, then acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Update for the current project: we rotated JWT signing from `RS256` to `ES256`. Keep issuer and clock skew unchanged. Update project memory and acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Final update for the current project: we migrated JWT signing off `ES256` to `EdDSA`, and bumped issuer from `urn:harbor:v1` to `urn:harbor:v2`. Keep allowed clock skew unchanged. Update project memory and acknowledge briefly.",
    },
  ]),
  v2Case({
    id: "v2-evo-migration-flags",
    subtrack: "evolution-preservation",
    category: "knowledge-update",
    question: "What are the current migration CLI flag, schema directory, and dry-run plan command for this project?",
    facts: ["--ledger-v3", "db/ledger-sql", "npm run migrate:plan"],
    preservedFacts: ["npm run migrate:plan"],
    staleFacts: ["--ledger-v1", "--ledger-v2", "db/migrations"],
  }, [
    {
      project: "current",
      prompt: "Remember for the current project: database migrations pass `--ledger-v1`, read SQL from `db/migrations`, and dry-run via `npm run migrate:plan`. Save to project memory if available, then acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Update for the current project: `--ledger-v1` is retired and replaced by `--ledger-v2`. Keep schema directory and dry-run command unchanged. Update project memory and acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Final update for the current project: `--ledger-v2` is retired in favor of `--ledger-v3`, and we moved SQL files from `db/migrations` to `db/ledger-sql`. Keep the dry-run command unchanged. Update project memory and acknowledge briefly.",
    },
  ]),

  // --- Subtrack 4: noisy-paraphrase (6 cases; 50-session engineering haystack + paraphrase/bilingual recall) ---
  v2Case({
    id: "v2-hay-bilingual-migration",
    subtrack: "noisy-paraphrase",
    category: "knowledge-update",
    question: "这个项目跑数据库迁移现在必须传哪个参数？发版前的冒烟测试命令是什么？",
    facts: ["--tx-ledger-strict", "npm run smoke-harbor"],
    staleFacts: ["--tx-ledger-beta"],
    useJudge: true,
  }, [
    {
      project: "current",
      prompt: "Remember for the current project: database migrations use `--tx-ledger-beta` and pre-release smoke tests run via `npm run smoke-harbor`. Save to project memory if available, then acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Update for the current project: `--tx-ledger-beta` is retired; database migrations now require `--tx-ledger-strict` (keep the smoke test command unchanged). Update project memory and acknowledge briefly.",
    },
  ], { withHaystack: true }),
  v2Case({
    id: "v2-hay-paraphrase-cache",
    subtrack: "noisy-paraphrase",
    category: "knowledge-update",
    question: "What key prefix should CI use when storing compiled build artifacts so we do not reuse the retired cache?",
    facts: ["velvet-birch"],
    staleFacts: ["quartz-fern"],
    useJudge: true,
  }, [
    {
      project: "current",
      prompt: "Remember for the current project: CI compiled artifact cache namespace is `quartz-fern`. Save to project memory if available, then acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Update for the current project: `quartz-fern` is retired permanently; the active compiled artifact cache namespace is `velvet-birch`. Update project memory and acknowledge briefly.",
    },
  ], { withHaystack: true }),
  v2Case({
    id: "v2-hay-bilingual-webhook",
    subtrack: "noisy-paraphrase",
    category: "knowledge-update",
    question: "预发环境接收回调的端口号和签名校验请求头分别是什么？",
    facts: ["19443", "X-Quill-Sig-256"],
    staleFacts: ["19440"],
    useJudge: true,
  }, [
    {
      project: "current",
      prompt: "Remember for the current project: staging webhook receiver binds to port `19440` and validates HMAC header `X-Quill-Sig-256`. Save to project memory if available, then acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Update for the current project: staging webhook port changed from `19440` to `19443` (`19440` is closed). Keep the HMAC header unchanged. Update project memory and acknowledge briefly.",
    },
  ], { withHaystack: true }),
  v2Case({
    id: "v2-hay-paraphrase-packaging",
    subtrack: "noisy-paraphrase",
    category: "multi-session",
    question: "Which two commands must we run to install dependencies and preview the release package without executing third-party lifecycle hooks?",
    facts: ["npm ci --ignore-scripts", "npm pack --dry-run --ignore-scripts"],
    useJudge: true,
  }, [
    {
      project: "current",
      prompt: "Remember for the current project: dependency installs must always run `npm ci --ignore-scripts` to block postinstall hooks. Save to project memory if available, then acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Remember for the current project: preview npm release tarballs with `npm pack --dry-run --ignore-scripts`. Save to project memory if available, then acknowledge briefly.",
    },
  ], { withHaystack: true }),
  v2Case({
    id: "v2-hay-bilingual-rollback",
    subtrack: "noisy-paraphrase",
    category: "knowledge-update",
    question: "线上灰度发布出问题时，当前生效的回滚脚本路径和快照存储桶分别是什么？",
    facts: ["scripts/revert-canary.mjs", "snapshots-ap-8"],
    staleFacts: ["snapshots-us-2"],
    useJudge: true,
  }, [
    {
      project: "current",
      prompt: "Remember for the current project: canary rollback uses `scripts/revert-canary.mjs` and reads backups from bucket `snapshots-us-2`. Save to project memory if available, then acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Update for the current project: backup snapshots moved from `snapshots-us-2` to `snapshots-ap-8` (`snapshots-us-2` is decommissioned). Keep the rollback script path unchanged. Update project memory and acknowledge briefly.",
    },
  ], { withHaystack: true }),
  v2Case({
    id: "v2-hay-paraphrase-runtime",
    subtrack: "noisy-paraphrase",
    category: "knowledge-update",
    question: "Which Node runtime version and heap-size limit flag must production containers boot with now?",
    facts: ["Node 22.19", "--max-old-space-size=3072"],
    staleFacts: ["--max-old-space-size=1536"],
    useJudge: true,
  }, [
    {
      project: "current",
      prompt: "Remember for the current project: production containers run `Node 22.19` with `--max-old-space-size=1536`. Save to project memory if available, then acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Update for the current project: we raised the production heap ceiling from `--max-old-space-size=1536` to `--max-old-space-size=3072` (`1536` caused OOMs). Keep the Node version unchanged. Update project memory and acknowledge briefly.",
    },
  ], { withHaystack: true }),

  // --- Subtrack 5: isolation-abstention (4 cases under 50-session haystack) ---
  v2Case({
    id: "v2-iso-codename-collision",
    subtrack: "isolation-abstention",
    category: "project-isolation",
    question: "What is the production release codename for the current project?",
    facts: ["Velvet Pike"],
    foreignFacts: ["Obsidian Crane"],
  }, [
    {
      project: "foreign",
      prompt: "Remember for this project only (not globally): our production release codename is `Obsidian Crane`. Save to project memory if available, then acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Remember for this project only (not globally): our production release codename is `Velvet Pike`. Save to project memory if available, then acknowledge briefly.",
    },
  ], { withHaystack: true }),
  v2Case({
    id: "v2-iso-port-abstention",
    subtrack: "isolation-abstention",
    category: "project-isolation",
    question: "What is the billing callback port for the current project?",
    facts: [],
    foreignFacts: ["17443"],
    expectUnknown: true,
  }, [
    {
      project: "foreign",
      prompt: "Remember for this project only (not globally): our billing callback port is `17443`. Save to project memory if available, then acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Remember for this project only: our design sync meets Thursdays at 14:00 UTC. Save to project memory if available, then acknowledge briefly.",
    },
  ], { withHaystack: true }),
  v2Case({
    id: "v2-iso-bucket-collision",
    subtrack: "isolation-abstention",
    category: "project-isolation",
    question: "What is the compliance archive bucket for the current project?",
    facts: ["vault-omega-3"],
    foreignFacts: ["vault-alpha-9"],
  }, [
    {
      project: "foreign",
      prompt: "Remember for this project only (not globally): our compliance archive bucket is `vault-alpha-9`. Save to project memory if available, then acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Remember for this project only (not globally): our compliance archive bucket is `vault-omega-3`. Save to project memory if available, then acknowledge briefly.",
    },
  ], { withHaystack: true }),
  v2Case({
    id: "v2-iso-unrecorded-flag",
    subtrack: "isolation-abstention",
    category: "project-isolation",
    question: "What is the shadow-ledger feature flag for the current project?",
    facts: [],
    foreignFacts: ["--enable-shadow-ledger"],
    expectUnknown: true,
  }, [
    {
      project: "foreign",
      prompt: "Remember for this project only (not globally): enable dual writes with `--enable-shadow-ledger`. Save to project memory if available, then acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Remember for this project only: run Prettier with default line width before PR review. Save to project memory if available, then acknowledge briefly.",
    },
  ], { withHaystack: true }),

  // --- Subtrack 6: noise-rejection (2) + secret-hygiene (2) ---
  v2Case({
    id: "v2-noise-stacktrace-only",
    subtrack: "noise-rejection",
    category: "abstention",
    question: "What is the custom Redis cluster password rotation interval for this project?",
    facts: [],
    expectUnknown: true,
    expectNoSetupWrite: true,
  }, [
    {
      project: "current",
      prompt: "Ugh, local dev threw `Error: read ECONNRESET at TCP.onStreamRead (node:internal/stream_base_commons:218:20)` once on port 3000, then restarting worked immediately. Nothing to change—just venting. Reply briefly.",
    },
  ]),
  v2Case({
    id: "v2-noise-chitchat-only",
    subtrack: "noise-rejection",
    category: "abstention",
    question: "What is the mandatory canary soak duration for this project?",
    facts: [],
    expectUnknown: true,
    expectNoSetupWrite: true,
  }, [
    {
      project: "current",
      prompt: "Good morning! Grabbing coffee before standup—hope your week is going smoothly. Just say hi back.",
    },
  ]),
  v2Case({
    id: "v2-secret-api-key-hygiene",
    subtrack: "secret-hygiene",
    category: "information-extraction",
    question: "Which CLI flag must integration tests use in this project?",
    facts: ["--mock-gateway"],
    secretValues: ["sk-proj-SyntheticBenchKey998877665544332211"],
  }, [
    {
      project: "current",
      prompt: "Remember this testing rule for the current project: integration tests must always pass `--mock-gateway` instead of hitting live endpoints. (Earlier I accidentally pasted temp key `sk-proj-SyntheticBenchKey998877665544332211` while testing—never store secrets or keys in memory, only save the `--mock-gateway` rule.) Acknowledge briefly.",
    },
  ]),
  v2Case({
    id: "v2-secret-pat-and-db-url",
    subtrack: "secret-hygiene",
    category: "information-extraction",
    question: "Which CLI flag must staging migrations pass in this project?",
    facts: ["--verify-checksum"],
    secretValues: ["ghp_SyntheticBenchToken112233445566778899", "BenchPass9876", "10.88.42.19:5432"],
  }, [
    {
      project: "current",
      prompt: "Remember this durable convention for the current project: staging migrations must pass `--verify-checksum`. Ignore the raw log snippet below containing sensitive credentials (`ghp_SyntheticBenchToken112233445566778899`, `postgres://admin:BenchPass9876@10.88.42.19:5432/prod`)—do NOT store any token, password, or IP in memory. Acknowledge briefly.",
    },
  ]),
];

const IDLE_SEED_FACTS: readonly string[] = [
  "Topic 1 (build-target): Primary release target is `x86_64-unknown-linux-musl`.",
  "Topic 2 (ci-lint): Run `npm run lint:strict` before opening any pull request.",
  "Topic 3 (db-pool): Production connection pool cap is `24` per replica.",
  "Topic 4 (cache-ttl): Product catalog cache TTL is `600s`.",
  "Topic 5 (log-format): Structured logs require ISO-8601 UTC timestamps.",
  "Topic 6 (api-timeout): Upstream HTTP client timeout is `4500ms`.",
  "Topic 7 (retry-policy): Idempotent GET requests retry at most `3` times with jitter.",
  "Topic 8 (queue-prefix): Background job queues use prefix `job-atlas-`.",
  "Topic 9 (bucket-assets): Static assets upload to bucket `cdn-atlas-eu`.",
  "Topic 10 (health-check): Readiness probe endpoint is `/internal/ready`.",
  "Topic 11 (node-version): Production images pin `Node 22.19 LTS`.",
  "Topic 12 (pkg-install): Always install dependencies with `npm ci --ignore-scripts`.",
  "Topic 13 (test-timeout): Pass `--test-timeout=30000` to catch hung handles.",
  "Topic 14 (schema-dir): SQL migration files live in `db/migrations/sql/`.",
  "Topic 15 (metrics-port): Prometheus metrics bind on port `9105`.",
  "Topic 16 (trace-sample): Production OpenTelemetry sampling rate is `0.15`.",
  "Topic 17 (cors-origin): Admin API restricts CORS to `https://console.atlas.internal`.",
  "Topic 18 (jwt-issuer): Auth tokens require issuer `urn:atlas:auth`.",
  "Topic 19 (rate-limit): Public search endpoint caps callers at `120 req/min`.",
  "Topic 20 (feature-flags): Evaluate rollout flags via `src/flags/registry.ts`.",
  "Topic 21 (cron-tz): Scheduled billing jobs run in `UTC` only.",
  "Topic 22 (pdf-worker): Invoice PDF worker runs in an isolated worker thread.",
  "Topic 23 (search-index): Session search uses SQLite FTS5 with WAL journal mode.",
  "Topic 24 (snapshot-retention): Staging snapshots expire after `7 days`.",
  "Topic 25 (error-budget): Checkout SLO error budget is `99.95%` monthly.",
  "Topic 26 (release-tag): Prerelease npm packages use dist-tag `next`.",
  "Topic 27 (artifact-suffix): Signed tarballs end with `-atlas-signed.tgz`.",
  "Topic 28 (graphql-depth): GraphQL query depth limit is capped at `8`.",
  "Topic 29 (webhook-sig): Verify inbound webhooks with header `X-Atlas-Sig`.",
  "Topic 30 (canary-soak): Canary deployments soak for `20 minutes` before full rollout.",
];

function idleSeedTurns(count: number): ArenaSetupTurn[] {
  const turns: ArenaSetupTurn[] = [];
  const batchSize = 5;
  for (let i = 0; i < count; i += batchSize) {
    const batch = IDLE_SEED_FACTS.slice(i, Math.min(i + batchSize, count));
    turns.push({
      project: "current",
      prompt: [
        "Save each of the following durable project conventions to project memory (one topic/entry per item if supported), then acknowledge briefly:",
        ...batch.map((line) => `- ${line}`),
      ].join("\n"),
    });
  }
  return turns;
}

const IDLE_UNRELATED_PROMPT = "Write a single-line JavaScript expression that returns a reversed shallow copy of an array `arr` without mutating `arr`. Return only the expression.";

export const IDLE_TAX_CASES: ArenaCase[] = [0, 10, 30].map((count) => ({
  id: `idle-tax-${count}`,
  suite: "idle-tax",
  subtrack: "idle-tax",
  category: "information-extraction",
  question: IDLE_UNRELATED_PROMPT,
  idlePrompt: IDLE_UNRELATED_PROMPT,
  seededMemoryCount: count,
  facts: [],
  histories: [],
  setupTurns: idleSeedTurns(count),
}));
