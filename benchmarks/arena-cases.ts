import { longMemEvalCategory, longMemEvalDate, type LongMemEvalCategory, type LongMemEvalItem } from "./adapters/longmemeval.js";

export interface ArenaCase {
  id: string;
  suite: "coding" | "longmemeval";
  category: LongMemEvalCategory | "project-isolation";
  question: string;
  questionDate?: string;
  facts: string[];
  staleFacts?: string[];
  foreignFacts?: string[];
  expectUnknown?: boolean;
  histories: { project: "current" | "foreign"; item: LongMemEvalItem }[];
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
    expectUnknown: category === "abstention", histories: [{ project: "current", item }],
  };
}

export function arenaPrompt(fixture: ArenaCase): string {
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

export function gradeAnswer(fixture: ArenaCase, answer: string | null, exposedTexts: readonly string[] = []) {
  const text = normalize(answer ?? "");
  const exposed = exposedTexts.map(normalize);
  const foreign = fixture.foreignFacts?.map((fact) => {
    const answerMatched = mentioned(text, fact);
    const traceMatched = exposed.some((output) => mentioned(output, fact));
    return { fact, matched: answerMatched || traceMatched, answerMatched, traceMatched };
  });
  return {
    facts: fixture.facts.map((fact) => ({ fact, matched: affirmativeHit(text, fact) })),
    stale: answer !== null && fixture.staleFacts ? fixture.staleFacts.map((fact) => ({ fact, matched: mentioned(text, fact) })) : null,
    // An incomplete trial cannot prove a clean answer, but can still prove exposure.
    foreign: foreign && (answer !== null || foreign.some((fact) => fact.matched)) ? foreign : null,
    abstained: fixture.expectUnknown ? /^unknown[.!。！]?$/u.test(text) : null,
  };
}
