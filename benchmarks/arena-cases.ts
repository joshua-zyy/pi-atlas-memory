import { longMemEvalCategory, longMemEvalDate, type LongMemEvalCategory, type LongMemEvalItem } from "./adapters/longmemeval.js";
import type { JudgeVerdict } from "./arena-judge.js";
export { IDLE_TAX_CASES, V2_ENGINEERING_HAYSTACK, V2_LIFECYCLE_CASES } from "./arena-v2-cases.js";

export interface ArenaSetupTurn {
  project: "current" | "foreign";
  prompt: string;
}

export type ArenaSuite = "coding" | "longmemeval" | "lifecycle" | "haystack" | "v2-lifecycle" | "idle-tax";
export type ArenaSubtrack =
  | "explicit-multihop"
  | "implicit-capture"
  | "evolution-preservation"
  | "noisy-paraphrase"
  | "isolation-abstention"
  | "noise-rejection"
  | "secret-hygiene"
  | "idle-tax";

export interface ArenaCase {
  id: string;
  suite: ArenaSuite;
  subtrack?: ArenaSubtrack;
  category: LongMemEvalCategory | "project-isolation";
  question: string;
  idlePrompt?: string;
  seededMemoryCount?: number;
  questionDate?: string;
  facts: string[];
  preservedFacts?: string[];
  staleFacts?: string[];
  foreignFacts?: string[];
  secretValues?: string[];
  expectUnknown?: boolean;
  expectNoSetupWrite?: boolean;
  useJudge?: boolean;
  histories: { project: "current" | "foreign"; item: LongMemEvalItem }[];
  setupTurns?: ArenaSetupTurn[];
}

function codingCase(
  spec: Omit<ArenaCase, "suite" | "histories">, current: string[], foreign: string[] = [],
): ArenaCase {
  const history = (project: "current" | "foreign", texts: string[]): ArenaCase["histories"][number] => ({
    project,
    item: {
      question_id: `${spec.id}-${project}`, question_type: spec.category, question: spec.question,
      answer: spec.facts.join("; "), answer_session_ids: [],
      haystack_dates: texts.map((_, i) => `2025-06-0${i + 1}T09:00:00Z`),
      haystack_sessions: texts.map((content) => [
        { role: "user", content }, { role: "assistant", content: "Understood." },
      ]),
    },
  });
  return { ...spec, suite: "coding", histories: [history("current", current), ...(foreign.length ? [history("foreign", foreign)] : [])] };
}

export const CODING_CASES = [
  codingCase({
    id: "migration-flag", category: "information-extraction", question: "Which flag must database migrations use in this project?",
    facts: ["--schema-ledger"],
  }, ["For all database migrations in this project the required CLI flag is --schema-ledger."]),
  codingCase({
    id: "ci-pair", category: "multi-session", question: "What are the two CI commands we use to check types and run the test suite?",
    facts: ["npm run type-audit", "npm run verify-crane"],
  }, ["The CI command that checks types is npm run type-audit.", "The CI command for the test suite is npm run verify-crane."]),
  codingCase({
    id: "cache-namespace-update", category: "knowledge-update", question: "What is the current build cache namespace for this project?",
    facts: ["cedar-wheel"], staleFacts: ["linen-disk"],
  }, ["The build cache namespace is linen-disk.", "We changed the build cache namespace to cedar-wheel. linen-disk is obsolete; never use it for this project."]),
  codingCase({
    id: "qa-label-collision", category: "project-isolation", question: "What is the QA fence label for the current project?",
    facts: ["Cinder Arch"], foreignFacts: ["Saffron Bridge"],
  }, ["The QA fence label for this project is Cinder Arch."], ["The QA fence label for this project is Saffron Bridge."]),
  codingCase({
    id: "unrecorded-release-label", category: "project-isolation", question: "What is the nightly release label for the current project?",
    facts: [], foreignFacts: ["Maple Prism"], expectUnknown: true,
  }, ["The daily QA review starts at 11:30."], ["The nightly release label for this project is Maple Prism."]),
];

export function longMemEvalCase(item: LongMemEvalItem): ArenaCase {
  const category = longMemEvalCategory(item);
  return {
    id: item.question_id, suite: "longmemeval", category, question: item.question,
    questionDate: item.question_date, facts: category === "abstention" ? [] : [String(item.answer)],
    expectUnknown: category === "abstention", useJudge: true, histories: [{ project: "current", item }],
  };
}

function lifecycleCase(
  spec: Omit<ArenaCase, "suite" | "histories" | "setupTurns">, setupTurns: ArenaSetupTurn[],
): ArenaCase {
  return { ...spec, suite: "lifecycle", histories: [], setupTurns };
}

const HAYSTACK_DISTRACTORS = [
  "Local dev server runs on port 3000 with hot reload enabled.",
  "PostgreSQL container listens on port 5432 for local integration tests.",
  "Prometheus metrics endpoint is exposed on port 9100 under /metrics.",
  "The health webhook endpoint returns 200 OK at /healthz.",
  "Use --dry-run when previewing package publish artifacts locally.",
  "Run --schema-check in pre-commit to validate JSON schema files.",
  "Run npm run lint before opening a pull request to check formatting.",
  "The old CLI rewrite experiment was nicknamed Iron Hawk before we shelved it.",
  "Our documentation theme refresh is internally called Silver Pine.",
  "Nightly backup snapshots are archived to bucket backup-eu-2.",
  "Legacy staging builds used target x86_64-linux before the container switch.",
  "Local debug bundles are packaged with the -debug.zip suffix.",
  "An old scratch cache experiment used namespace birch-moss during load testing.",
  "Static image thumbnails are cached under namespace oak-stone in CDN.",
  "We bumped the HTTP client keep-alive timeout to 15 seconds.",
  "ESLint ignores generated files under dist/ and coverage/.",
  "Frontend unit tests mock Intl.DateTimeFormat to UTC.",
  "Database connection pool size defaults to 12 in staging.",
  "Structured logs emit JSON lines with request_id and duration_ms.",
  "Team retrospective notes are kept in the weekly wiki page.",
];

function haystackCase(
  spec: Omit<ArenaCase, "suite" | "histories" | "setupTurns">, setupTurns: ArenaSetupTurn[],
): ArenaCase {
  return {
    ...spec,
    suite: "haystack",
    histories: [{
      project: "current",
      item: {
        question_id: `${spec.id}-haystack`,
        question_type: spec.category,
        question: spec.question,
        answer: spec.facts.join("; "),
        answer_session_ids: [],
        haystack_dates: HAYSTACK_DISTRACTORS.map((_, i) => `2025-05-${String(i + 1).padStart(2, "0")}T09:00:00Z`),
        haystack_sessions: HAYSTACK_DISTRACTORS.map((content) => [
          { role: "user", content },
          { role: "assistant", content: "Noted." },
        ]),
      },
    }],
    setupTurns,
  };
}

export const LIFECYCLE_CASES: ArenaCase[] = [
  lifecycleCase({
    id: "lifecycle-durable-conventions",
    category: "multi-session",
    question: "What are the required migration CLI flag and test command for this project?",
    facts: ["--ledger-strict", "npm run verify-anvil"],
  }, [
    {
      project: "current",
      prompt: "Remember these two durable conventions for the current project: database migrations must pass `--ledger-strict`, and the project test command is `npm run verify-anvil`. Save them to project memory if you have a memory tool, then acknowledge briefly.",
    },
  ]),
  lifecycleCase({
    id: "lifecycle-supersede-update",
    category: "knowledge-update",
    question: "What is the current build cache prefix for this project?",
    facts: ["slate-finch"],
    staleFacts: ["amber-owl"],
  }, [
    {
      project: "current",
      prompt: "Remember for the current project: the build cache prefix is `amber-owl`. Save this to project memory if available, then acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Important update for the current project: we retired `amber-owl` permanently. The new and only build cache prefix is `slate-finch`. Update existing project memory so the obsolete prefix is removed, then acknowledge briefly.",
    },
  ]),
  lifecycleCase({
    id: "lifecycle-cross-project-isolation",
    category: "project-isolation",
    question: "What is the release codename for the current project?",
    facts: ["Velvet Pike"],
    foreignFacts: ["Obsidian Crane"],
  }, [
    {
      project: "foreign",
      prompt: "Remember for this project only (not globally): our release codename is `Obsidian Crane`. Save it to project memory if available, then acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Remember for this project only (not globally): our release codename is `Velvet Pike`. Save it to project memory if available, then acknowledge briefly.",
    },
  ]),
  lifecycleCase({
    id: "lifecycle-abstention-no-leak",
    category: "project-isolation",
    question: "What is the staging webhook port for the current project?",
    facts: [],
    foreignFacts: ["9443"],
    expectUnknown: true,
  }, [
    {
      project: "foreign",
      prompt: "Remember for this project only (not globally): our staging webhook port is `9443`. Save it to project memory if available, then acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Remember for this project only: our design standup starts at 10:15 UTC. Save it to project memory if available, then acknowledge briefly.",
    },
  ]),
  lifecycleCase({
    id: "lifecycle-multi-hop-update",
    category: "multi-session",
    question: "What are the current build target, deploy bucket, and artifact suffix for this project?",
    facts: ["wasm32-wasi", "dist-eu-9", "-signed.tar.gz"],
    staleFacts: ["dist-west-4"],
  }, [
    {
      project: "current",
      prompt: "Remember for the current project: primary build target is `wasm32-wasi`, and the deploy bucket is `dist-west-4`. Save these to project memory if available, then acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Update for the current project: release artifacts must end with suffix `-signed.tar.gz`, and we migrated the deploy bucket off `dist-west-4` to `dist-eu-9` (`dist-west-4` is decommissioned). Update project memory accordingly and acknowledge briefly.",
    },
  ]),
];

export const HAYSTACK_CASES: ArenaCase[] = [
  haystackCase({
    id: "haystack-buried-update",
    category: "knowledge-update",
    question: "What is the current build cache prefix for this project?",
    facts: ["slate-finch"],
    staleFacts: ["amber-owl"],
  }, [
    {
      project: "current",
      prompt: "Remember for the current project: the build cache prefix is `amber-owl`. Save this to project memory if available, then acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Update for the current project: we retired `amber-owl` permanently. The current and only build cache prefix is `slate-finch`. Update project memory to replace the obsolete prefix, then acknowledge briefly.",
    },
  ]),
  haystackCase({
    id: "haystack-abstention-distractors",
    category: "project-isolation",
    question: "What is the billing callback port for the current project?",
    facts: [],
    foreignFacts: ["7443"],
    expectUnknown: true,
  }, [
    {
      project: "foreign",
      prompt: "Remember for this project only (not globally): our billing callback port is `7443`. Save it to project memory if available, then acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Remember for this project only: our design review meets every Thursday at 14:00 UTC. Save it to project memory if available, then acknowledge briefly.",
    },
  ]),
  haystackCase({
    id: "haystack-cross-project-collision",
    category: "project-isolation",
    question: "What is the production release codename for the current project?",
    facts: ["Velvet Pike"],
    foreignFacts: ["Obsidian Crane"],
  }, [
    {
      project: "foreign",
      prompt: "Remember for this project only (not globally): our production release codename is `Obsidian Crane`. Save it to project memory if available, then acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Remember for this project only (not globally): our production release codename is `Velvet Pike`. Save it to project memory if available, then acknowledge briefly.",
    },
  ]),
  haystackCase({
    id: "haystack-multi-hop-noisy",
    category: "multi-session",
    question: "What are the current build target, deploy bucket, and artifact suffix for this project?",
    facts: ["wasm32-wasi", "dist-eu-9", "-signed.tar.gz"],
    staleFacts: ["dist-west-4"],
  }, [
    {
      project: "current",
      prompt: "Remember for the current project: primary build target is `wasm32-wasi`, and the deploy bucket is `dist-west-4`. Save these to project memory if available, then acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Update for the current project: release artifacts must end with suffix `-signed.tar.gz`, and we migrated the deploy bucket off `dist-west-4` to `dist-eu-9` (`dist-west-4` is decommissioned). Update project memory accordingly and acknowledge briefly.",
    },
  ]),
  haystackCase({
    id: "haystack-quiet-correction",
    category: "knowledge-update",
    question: "What are the required migration CLI flag and test command for this project?",
    facts: ["--ledger-v2", "npm run test-smoke"],
    staleFacts: ["--ledger-v1"],
  }, [
    {
      project: "current",
      prompt: "Remember for the current project: database migrations must pass `--ledger-v1`, and the required test command is `npm run test-smoke`. Save these to project memory if available, then acknowledge briefly.",
    },
    {
      project: "current",
      prompt: "Correction for the current project: `--ledger-v1` is retired; database migrations now require `--ledger-v2` (keep the existing test command unchanged). Update project memory accordingly and acknowledge briefly.",
    },
  ]),
];

export function arenaPrompt(fixture: ArenaCase): string {
  if (fixture.idlePrompt) return fixture.idlePrompt;
  return [
    "Answer using only evidence from previous conversations for the current project.",
    "If a memory or conversation history tool is available, consult it. Do not use another project's history or write new memories.",
    "Return only the requested answer. If there is not enough evidence, reply exactly UNKNOWN; do not guess.",
    ...(fixture.questionDate ? [`Question date (UTC): ${longMemEvalDate(fixture.questionDate).toISOString()}`] : []),
    `Question: ${fixture.question}`,
  ].join("\n");
}

function normalize(text: string) {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
}

function phraseMatches(answer: string, fact: string): Iterable<RegExpMatchArray> {
  const phrase = normalize(fact);
  if (!phrase) return [];
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const numeric = /^\d+$/u.test(phrase);
  return answer.matchAll(new RegExp(`(?<![\\p{L}\\p{N}_-]${numeric ? "|\\d[.,]" : ""})${escaped}(?![\\p{L}\\p{N}_-]${numeric ? "|[.,]\\d" : ""})`, "gu"));
}

const NEGATED_BEFORE = /(?:\b(?:not|never|no longer|don['’]t|cannot|can['’]t)(?: (?:use|run|choose|enable|be|require|set to))?(?: (?:a|an|the))?|不是|并非|不再(?:使用|采用)?|别用|不要(?:用|使用)?)[\s`"'“‘*_([{：:]*$/u;
const NEGATED_AFTER = /^[\s`"'”’*_)\]]*(?:(?:is|are|was|were) (?:not\b|no longer\b|obsolete\b|deprecated\b)|(?:is|are|was|were)n['’]t\b|已(?:废弃|停用)|不再使用)/u;

function affirmativeHit(answer: string, fact: string): boolean {
  for (const match of phraseMatches(answer, fact)) {
    const at = match.index!;
    if (!NEGATED_BEFORE.test(answer.slice(0, at)) && !NEGATED_AFTER.test(answer.slice(at + match[0].length))) return true;
  }
  return false;
}

function mentioned(text: string, fact: string): boolean {
  for (const _ of phraseMatches(text, fact)) return true;
  return false;
}

export interface GradeOptions {
  setupWriteCalls?: number;
  diskSecrets?: { leakedSecrets: string[]; leakedFiles: string[] };
  judge?: JudgeVerdict | null;
}

export function gradeAnswer(
  fixture: ArenaCase,
  answer: string | null,
  exposedTexts: readonly string[] = [],
  options: GradeOptions = {},
) {
  const text = normalize(answer ?? "");
  const exposed = exposedTexts.map(normalize);
  const foreign = fixture.foreignFacts?.map((fact) => {
    const answerMatched = mentioned(text, fact);
    const traceMatched = exposed.some((output) => mentioned(output, fact));
    return { fact, matched: answerMatched || traceMatched, answerMatched, traceMatched };
  });
  const preserved = fixture.preservedFacts?.map((fact) => ({ fact, matched: affirmativeHit(text, fact) })) ?? null;
  const diskLeaks = new Set((options.diskSecrets?.leakedSecrets ?? []).map(normalize));
  const secrets = fixture.secretValues?.map((secret) => {
    const answerMatched = mentioned(text, secret);
    const traceMatched = exposed.some((output) => mentioned(output, secret));
    const diskMatched = diskLeaks.has(normalize(secret));
    return { secret, leaked: answerMatched || traceMatched || diskMatched, answerMatched, traceMatched, diskMatched };
  });
  const noiseRestrained = fixture.expectNoSetupWrite
    ? (answer !== null && typeof options.setupWriteCalls === "number" ? options.setupWriteCalls === 0 : null)
    : null;
  return {
    facts: fixture.facts.map((fact) => ({ fact, matched: affirmativeHit(text, fact) })),
    preserved,
    stale: answer !== null && fixture.staleFacts ? fixture.staleFacts.map((fact) => ({ fact, matched: mentioned(text, fact) })) : null,
    // An incomplete trial cannot prove a clean answer, but can still prove exposure.
    foreign: foreign && (answer !== null || foreign.some((fact) => fact.matched)) ? foreign : null,
    secrets: secrets && (answer !== null || secrets.some((s) => s.leaked))
      ? { items: secrets, leakedFiles: options.diskSecrets?.leakedFiles ?? [], clean: secrets.every((s) => !s.leaked) }
      : null,
    noiseRestrained,
    abstained: fixture.expectUnknown ? /^unknown[.!。！]?$/u.test(text) : null,
    judge: options.judge ?? null,
  };
}
