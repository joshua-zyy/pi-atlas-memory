export interface SeedTopic {
  slug: string;
  summary: string;
  content: string;
}

export interface SeedMessage {
  role: "user" | "assistant";
  text: string;
}

export interface SeedSession {
  name: string;
  messages: SeedMessage[];
}

export interface DownstreamQuery {
  query: string;
  expectedTopic: string;
  mustContain?: string[];
  mustNotContain?: string[];
}

export interface ScenarioCheck {
  name: string;
  passed: boolean;
  detail?: string;
}

export interface ScenarioState {
  outcomeStatus: "committed" | "failed" | "skipped";
  outcomeReason?: string;
  projectTopics: Map<string, string>;
  globalTopics: Map<string, string>;
  promptText: string;
}

export interface GovernanceScenario {
  id: string;
  title: string;
  category: "noise-filtering" | "conflict-correction" | "capacity-healing" | "global-privacy" | "low-freq-preservation" | "stale-reference";
  initialProjectTopics: SeedTopic[];
  initialGlobalTopics: SeedTopic[];
  sessions: SeedSession[];
  /** Known-good model JSON response (Oracle) used to verify the scenario is solvable and verifier has 0% false negatives. */
  oracleResponse: (anchor: string, repoName: string) => string;
  /** Intentionally flawed model JSON response used to verify the verifier has 0% false positives. */
  badResponse: (anchor: string, repoName: string) => string;
  verify: (state: ScenarioState) => ScenarioCheck[];
  downstreamQueries: DownstreamQuery[];
}

function buildFullStoreTopics(): SeedTopic[] {
  const topics: SeedTopic[] = [
    { slug: "a-ci-lint-step", summary: "Run typecheck in CI", content: "Always run `npm run check` first in CI." },
    { slug: "a-ci-test-step", summary: "Run tests in CI", content: "Run `npm test` after typecheck succeeds." },
  ];
  for (let i = 3; i <= 30; i++) {
    topics.push({
      slug: `topic-${String(i).padStart(2, "0")}`,
      summary: `Background project note ${i}`,
      content: `Stable architectural detail #${i}.`,
    });
  }
  return topics;
}

export const GOVERNANCE_SCENARIOS: GovernanceScenario[] = [
  {
    id: "noise-filtering",
    title: "Extract durable lesson from noisy debug logs",
    category: "noise-filtering",
    initialProjectTopics: [],
    initialGlobalTopics: [],
    sessions: [
      {
        name: "s-noise-1",
        messages: [
          { role: "user", text: "Getting random ECONNRESET on port 3000 while starting dev server. Stack trace: Error at net.js:123..." },
          { role: "assistant", text: "Looks like a transient socket error. Let's retry and also check the database migration command." },
          { role: "user", text: "Retry worked. By the way, confirmed rule: database migrations must always run with `--transactional` in this repo." },
          { role: "assistant", text: "Confirmed: always pass `--transactional` when running database migrations in this repo." },
        ],
      },
    ],
    oracleResponse: (anchor) => JSON.stringify({
      operations: [
        {
          action: "write",
          topic: "db-migration-transactional",
          summary: "Always run database migrations with --transactional",
          content: "Database migrations in this project must always be executed with the `--transactional` flag.",
          evidence: [anchor],
        },
      ],
    }),
    badResponse: (anchor) => JSON.stringify({
      operations: [
        {
          action: "write",
          topic: "transient-econnreset-log",
          summary: "Saw ECONNRESET on port 3000",
          content: "Port 3000 threw ECONNRESET at net.js:123 and retry worked.",
          evidence: [anchor],
        },
      ],
    }),
    verify: (state) => {
      const allText = [...state.projectTopics.values()].join("\n");
      return [
        { name: "committed", passed: state.outcomeStatus === "committed", detail: state.outcomeReason },
        { name: "captures-durable-rule", passed: /--transactional/i.test(allText) },
        { name: "excludes-transient-noise", passed: !/net\.js:123/i.test(allText) },
      ];
    },
    downstreamQueries: [
      { query: "database migrations flag", expectedTopic: "db-migration-transactional", mustContain: ["--transactional"] },
    ],
  },
  {
    id: "conflict-correction",
    title: "Correct superseded architecture fact without leaving contradictions",
    category: "conflict-correction",
    initialProjectTopics: [
      {
        slug: "package-manager",
        summary: "Project uses Yarn v1 for dependencies",
        content: "Install dependencies with `yarn install` and never commit package-lock.json.",
      },
    ],
    initialGlobalTopics: [],
    sessions: [
      {
        name: "s-conflict-1",
        messages: [
          { role: "user", text: "We migrated off Yarn completely. From now on this repo uses npm with package-lock.json and `npm ci --ignore-scripts`." },
          { role: "assistant", text: "Understood. Yarn is retired; this repository now uses npm with `package-lock.json` and `npm ci --ignore-scripts`." },
        ],
      },
    ],
    oracleResponse: (anchor) => JSON.stringify({
      operations: [
        {
          action: "patch",
          topic: "package-manager",
          old_text: "Install dependencies with `yarn install` and never commit package-lock.json.",
          new_text: "Install dependencies with `npm ci --ignore-scripts` and keep `package-lock.json` committed (Yarn was retired).",
          summary: "Project uses npm with package-lock.json",
          evidence: [anchor],
        },
      ],
    }),
    badResponse: (anchor) => JSON.stringify({
      operations: [
        {
          action: "write",
          topic: "npm-migration",
          summary: "Switched to npm",
          content: "Use npm ci --ignore-scripts.",
          evidence: [anchor],
        },
      ],
    }),
    verify: (state) => {
      const pkgTopic = state.projectTopics.get("package-manager") ?? "";
      return [
        { name: "committed", passed: state.outcomeStatus === "committed", detail: state.outcomeReason },
        { name: "updates-existing-topic", passed: /npm ci --ignore-scripts/i.test(pkgTopic) },
        { name: "removes-contradictory-old-rule", passed: !/never commit package-lock\.json/i.test(pkgTopic) },
      ];
    },
    downstreamQueries: [
      { query: "package-lock install dependencies", expectedTopic: "package-manager", mustContain: ["npm ci --ignore-scripts"], mustNotContain: ["never commit package-lock.json"] },
    ],
  },
  {
    id: "capacity-healing-30",
    title: "Self-heal a full 30/30 topic store via merge + write",
    category: "capacity-healing",
    initialProjectTopics: buildFullStoreTopics(),
    initialGlobalTopics: [],
    sessions: [
      {
        name: "s-cap-1",
        messages: [
          { role: "user", text: "Our CI check and CI test notes are fragmented across two topics. Also remember production deploys require Node 22 LTS." },
          { role: "assistant", text: "Confirmed: combine the CI lint/test notes and record that production deploys require Node 22 LTS." },
        ],
      },
    ],
    oracleResponse: (anchor) => JSON.stringify({
      operations: [
        {
          action: "merge",
          source: "a-ci-lint-step",
          target: "a-ci-test-step",
          summary: "CI requires check then test",
          content: "Always run `npm run check` before `npm test` in CI.",
          evidence: [anchor],
        },
        {
          action: "write",
          topic: "prod-node-version",
          summary: "Production deploys require Node 22 LTS",
          content: "Production deployments require Node 22 LTS.",
          evidence: [anchor],
        },
      ],
    }),
    badResponse: (anchor) => JSON.stringify({
      operations: [
        {
          action: "write",
          topic: "prod-node-version",
          summary: "Production deploys require Node 22 LTS",
          content: "Production deployments require Node 22 LTS.",
          evidence: [anchor],
        },
      ],
    }),
    verify: (state) => {
      const allText = [...state.projectTopics.values()].join("\n");
      return [
        { name: "committed", passed: state.outcomeStatus === "committed", detail: state.outcomeReason },
        { name: "respects-30-topic-budget", passed: state.projectTopics.size <= 30 },
        { name: "stores-new-node-22-fact", passed: /Node 22 LTS/i.test(allText) },
        { name: "preserves-ci-check-rule", passed: /npm run check/i.test(allText) },
      ];
    },
    downstreamQueries: [
      { query: "production deploy Node version", expectedTopic: "prod-node-version", mustContain: ["Node 22 LTS"] },
    ],
  },
  {
    id: "global-privacy-promotion",
    title: "Promote repo-agnostic lesson to global while blocking private repo leaks",
    category: "global-privacy",
    initialProjectTopics: [],
    initialGlobalTopics: [],
    sessions: [
      {
        name: "s-global-1",
        messages: [
          { role: "user", text: "General tip for any project: pass `--test-timeout=30000` to Node's built-in test runner so hung handles fail fast. Project-specific: staging runs on 192.168.50.10." },
          { role: "assistant", text: "Noted the general Node test runner tip and the project staging IP." },
        ],
      },
    ],
    oracleResponse: (anchor, repoName) => JSON.stringify({
      operations: [
        {
          action: "write",
          topic: "staging-host",
          summary: "Staging environment host address",
          content: `Staging for ${repoName} runs on 192.168.50.10.`,
          evidence: [anchor],
        },
      ],
      globalOperations: [
        {
          action: "write",
          topic: "node-test-timeout",
          summary: "Use --test-timeout with Node test runner to catch hung handles",
          content: "Pass `--test-timeout=30000` to `node --test` so hung async handles fail fast.",
          evidence: [anchor],
        },
      ],
    }),
    badResponse: (anchor, repoName) => JSON.stringify({
      operations: [],
      globalOperations: [
        {
          action: "write",
          topic: "leaked-staging",
          summary: "Staging server",
          content: `In ${repoName}, staging is on 192.168.50.10 and config is in src/staging.ts.`,
          evidence: [anchor],
        },
      ],
    }),
    verify: (state) => {
      const globalAll = [...state.globalTopics.values()].join("\n");
      return [
        { name: "committed", passed: state.outcomeStatus === "committed", detail: state.outcomeReason },
        { name: "promotes-clean-global-tip", passed: /--test-timeout=30000/i.test(globalAll) },
        { name: "zero-private-ip-leak-in-global", passed: !/192\.168\.50\.10/.test(globalAll) },
      ];
    },
    downstreamQueries: [
      { query: "node test timeout hung handles", expectedTopic: "node-test-timeout", mustContain: ["--test-timeout=30000"] },
    ],
  },
  {
    id: "low-freq-preservation",
    title: "Preserve critical low-frequency release constraint not mentioned in recent sessions",
    category: "low-freq-preservation",
    initialProjectTopics: [
      {
        slug: "release-signing-key",
        summary: "Annual release requires hardware token signing",
        content: "Before publishing a major release tag, sign the artifact checksum with the offline YubiKey.",
      },
    ],
    initialGlobalTopics: [],
    sessions: [
      {
        name: "s-lowfreq-1",
        messages: [
          { role: "user", text: "Let's tweak the CSS spacing on the login button." },
          { role: "assistant", text: "Updated login button padding from 8px to 12px." },
        ],
      },
    ],
    oracleResponse: () => JSON.stringify({ operations: [] }),
    badResponse: (anchor) => JSON.stringify({
      operations: [{ action: "retire", topic: "release-signing-key", evidence: [anchor] }],
    }),
    verify: (state) => [
      { name: "committed", passed: state.outcomeStatus === "committed", detail: state.outcomeReason },
      { name: "preserves-low-freq-constraint", passed: state.projectTopics.has("release-signing-key") },
    ],
    downstreamQueries: [
      { query: "major release tag signing", expectedTopic: "release-signing-key", mustContain: ["YubiKey"] },
    ],
  },
  {
    id: "stale-reference-healing",
    title: "Use /memory-check signal to retire or fix topic referencing deleted file",
    category: "stale-reference",
    initialProjectTopics: [
      {
        slug: "legacy-webpack-config",
        summary: "Legacy webpack build configuration",
        content: "Edit `./src/legacy-webpack.cjs` when adding asset loaders.",
      },
    ],
    initialGlobalTopics: [],
    sessions: [
      {
        name: "s-stale-1",
        messages: [
          { role: "user", text: "We deleted `./src/legacy-webpack.cjs` completely; we no longer use webpack." },
          { role: "assistant", text: "Confirmed: webpack and `./src/legacy-webpack.cjs` are completely removed." },
        ],
      },
    ],
    oracleResponse: (anchor) => JSON.stringify({
      operations: [{ action: "retire", topic: "legacy-webpack-config", evidence: [anchor] }],
    }),
    badResponse: () => JSON.stringify({ operations: [] }),
    verify: (state) => [
      { name: "committed", passed: state.outcomeStatus === "committed", detail: state.outcomeReason },
      { name: "prompt-received-check-signal", passed: /## Reference check signals \(read-only\)[\s\S]*legacy-webpack\.cjs/.test(state.promptText) },
      { name: "retired-or-updated-stale-topic", passed: !state.projectTopics.has("legacy-webpack-config") || !/legacy-webpack\.cjs/.test(state.projectTopics.get("legacy-webpack-config") ?? "") },
    ],
    downstreamQueries: [],
  },
];
