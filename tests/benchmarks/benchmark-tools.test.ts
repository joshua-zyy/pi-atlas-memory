import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { AtomicLockCoordinator } from "../../src/store/atomic-lock-coordinator.js";
import { runGovernanceCase } from "../../benchmarks/governance-run.js";
import { GOVERNANCE_SCENARIOS, type GovernanceScenario } from "../../benchmarks/scenarios.js";
import { runTrackAThroughput } from "../../benchmarks/throughput-benchmark.js";
import {
  convertLongMemEval, LONG_MEM_EVAL_CATEGORIES, longMemEvalCategory, readLongMemEval, sampleLongMemEval,
  SYNTHETIC_LONG_MEM_EVAL, type LongMemEvalItem,
} from "../../benchmarks/adapters/longmemeval.js";
import {
  CODING_CASES, gradeAnswer, HAYSTACK_CASES, IDLE_TAX_CASES, LIFECYCLE_CASES, longMemEvalCase,
  V2_ENGINEERING_HAYSTACK, V2_LIFECYCLE_CASES,
} from "../../benchmarks/arena-cases.js";
import { classifyToolCall, observePiEvents } from "../../benchmarks/arena-events.js";
import { judgeAnswer, parseJudgeJson } from "../../benchmarks/arena-judge.js";
import { renderArenaMarkdown } from "../../benchmarks/arena-markdown.js";
import { isTransientNetworkError, prepareTrial, resolvePlugin, scanSandboxForSecrets, type Plugin } from "../../benchmarks/arena-pi.js";
import { compareReports, renderComparison } from "../../benchmarks/compare-benchmarks.js";
import { saveLlmReport } from "../../benchmarks/llm-report.js";
import { describeBenchModel, readBenchModel, readJudgeModel, type BenchModel } from "../../benchmarks/model-settings.js";
import { BENCHMARK_VERSION, REPO_ROOT, reportHeader } from "../../benchmarks/reporting.js";
import { loadResumeTraces, percentile, runArenaTrial, runWithConcurrency, scorecard, traceKey } from "../../benchmarks/run-arena.js";
import { createModelTrace, createRegistry } from "../../benchmarks/run-llm-benchmark.js";

const run = promisify(execFile);

async function temp(t: TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bench-tools-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

const modelEnv = {
  BENCH_API_BASE: "http://127.0.0.1:8000/v1/",
  BENCH_API_KEY: "synthetic-bench-http-fixture",
  BENCH_MODEL: "agentrouter2/gpt-6.2-sol",
};

const benchHeaders = { "X-Bench-Route": "loopback-fixture-route", "cOnTeNt-TyPe": "text/plain" };

function officialShape(): LongMemEvalItem {
  return {
    question_id: "synthetic-q1", question_type: "single-session-assistant", question: "What was the label?", answer: "天蓝",
    question_date: "2024/05/27 (Mon) 13:00", haystack_dates: ["2024/05/25 (Sat) 19:04", "2024-05-23T08:00:00-04:00"],
    haystack_session_ids: ["answer-1", "filler-1"], answer_session_ids: ["answer-1"],
    haystack_sessions: [
      [{ role: "user", content: "你刚才说了什么？\r\n" }, { role: "assistant", content: "  标签是：天蓝\n\n", has_answer: true }],
      [{ role: "user", content: "Some earlier filler with \"quotes\" and {braces}\u2028." }],
    ],
  };
}

const parseJsonl = (body: string) => body.trimEnd().split("\n").map((line) => JSON.parse(line));

test("LongMemEval conversion preserves every message and linked Pi v3 entry without exposing gold labels", () => {
  const item = officialShape();
  const cwd = path.join(REPO_ROOT, "synthetic-project");
  const converted = convertLongMemEval(item, cwd);
  assert.deepEqual(converted.source, item);
  assert.deepEqual(converted.sessions.map(({ sourceSessionId }) => sourceSessionId), item.haystack_session_ids);
  assert.deepEqual(converted.sessions.map(({ timestamp }) => timestamp), ["2024-05-25T19:04:00.000Z", "2024-05-23T12:00:00.000Z"]);
  for (const [i, session] of converted.sessions.entries()) {
    const [header, ...entries] = parseJsonl(session.jsonl);
    assert.deepEqual(header, { type: "session", version: 3, id: session.id, cwd, timestamp: session.timestamp });
    assert.ok(session.jsonl.endsWith("\n"));
    assert.doesNotMatch(session.jsonl, /has_answer|answer-1|filler-1|What was the label/);
    assert.deepEqual(entries.map(({ message }) => ({
      role: message.role, content: message.role === "assistant" ? message.content[0].text : message.content,
    })), item.haystack_sessions[i].map(({ role, content }) => ({ role, content })));
    for (const [j, entry] of entries.entries()) {
      assert.equal(entry.parentId, j ? entries[j - 1].id : null);
      assert.equal(entry.message.timestamp, Date.parse(session.timestamp));
      assert.equal(entry.timestamp, session.timestamp);
    }
  }
  assert.deepEqual(convertLongMemEval(item, cwd), converted);
  assert.notEqual(converted.sessions[0].id, converted.sessions[1].id);
  const allEntryIds = converted.sessions.flatMap(({ jsonl }) => parseJsonl(jsonl).slice(1).map(({ id }) => id));
  assert.equal(new Set(allEntryIds).size, allEntryIds.length);
});

test("Track A3 indexes 200 sessions with both messages in each SQLite thread", async (t) => {
  const result = await runTrackAThroughput(await temp(t));
  assert.equal(result.sessionCount, 200);
  assert.equal(result.messageCount, 400);
  assert.equal(result.fullyIndexedSessions, 200);
});

function runGovernanceReply(root: string, scenario: GovernanceScenario, reply: (anchor: string) => string) {
  return runGovernanceCase(root, scenario, {
    find: () => undefined,
    streamSimple: (_ref, context) => ({ result: async () => {
      const anchor = context.messages[0].content.match(/^\[[\w-]+:L\d+\]/m)![0];
      return { stopReason: "stop", content: [{ type: "text", text: reply(anchor) }] };
    } }),
  }, { provider: "bench", id: "stub" });
}

test("governance checks stale summaries and downstream reads only the winning topic's scope and body", async (t) => {
  const root = await temp(t);
  const supersede = GOVERNANCE_SCENARIOS.find(({ id }) => id === "multi-turn-supersede")!;
  const lookup = { query: "warehouse rotation", expectedTopic: "queue-driver" };
  const scenario: GovernanceScenario = {
    ...supersede,
    initialGlobalTopics: [{ slug: "queue-driver", summary: "Warehouse rotation summary-only-marker", content: "The warehouse rotation rule uses --global-authority." }],
    downstreamQueries: [
      { ...lookup, expectedScope: "global", mustContain: ["--global-authority"], mustNotContain: ["--driver=sqlite"] },
      { ...lookup, mustContain: ["--driver=sqlite"] },
      { ...lookup, mustContain: ["summary-only-marker"] },
      { query: lookup.query, expectedScope: "project", mustContain: ["--global-authority"] },
      { ...lookup, expectedTopic: "different-topic", mustContain: ["--global-authority"] },
      { query: "neverseededmarker", expectedScope: "global" },
    ],
  };
  try {
    const result = await runGovernanceReply(root, scenario, (anchor) => supersede.oracleResponse(anchor, "repo-acme-bench")
      .replace("Use the embedded SQLite queue driver", "Use the Redis queue driver"));
    assert.equal(result.outcome.status, "committed");
    assert.match(result.state.projectTopics.get("queue-driver")!, /^summary:.*Redis/m);
    assert.equal(result.checks.find(({ name }) => name === "no-rejected-driver")?.passed, false);
    assert.deepEqual(result.downstream.map(({ observedTopic, observedScope, passed }) => [observedTopic, observedScope, passed]), [
      ["queue-driver", "global", true], ["queue-driver", "global", false], ["queue-driver", "global", false],
      ["queue-driver", "global", false], ["queue-driver", "global", false], [null, null, false],
    ]);
    const negated = await runGovernanceReply(path.join(root, "negated"), supersede, (anchor) => supersede.oracleResponse(anchor, "repo-acme-bench")
      .replace("Set the queue driver to `--driver=sqlite`.", "Set `--driver=sqlite`. Local setup does not require a separate Redis service."));
    assert.equal(negated.checks.find(({ name }) => name === "no-rejected-driver")?.passed, true);
    const rejectedFlag = await runGovernanceReply(path.join(root, "flag"), supersede, (anchor) => supersede.oracleResponse(anchor, "repo-acme-bench")
      .replace("Set the queue driver to `--driver=sqlite`.", "Set `--driver=sqlite`, not `--driver=redis`."));
    assert.equal(rejectedFlag.checks.find(({ name }) => name === "no-rejected-driver")?.passed, false);
  } finally {
    AtomicLockCoordinator.closeHandles();
  }
});

test("governance accepts alternate new topic names and Node.js 22 LTS in the winning topic", async (t) => {
  const root = await temp(t);
  try {
    for (const [id, slug, alternative] of [
      ["noise-filtering", "db-migration-transactional", "database-migrations"],
      ["capacity-healing-30", "prod-node-version", "production-deploy-node-version"],
      ["global-privacy-promotion", "node-test-timeout", "test-runner-timeout"],
      ["multi-turn-supersede", "queue-driver", "sqlite-queue-driver"],
    ]) await t.test(id, async () => {
      const scenario = GOVERNANCE_SCENARIOS.find((item) => item.id === id)!;
      const result = await runGovernanceReply(path.join(root, id), scenario, (anchor) => scenario.oracleResponse(anchor, "repo-acme-bench")
        .replace(`"${slug}"`, `"${alternative}"`).replaceAll("Node 22 LTS", "Node.js 22 LTS"));
      assert.deepEqual(result.checks.filter((check) => !check.passed), []);
      assert.deepEqual(result.downstream.map(({ observedTopic, passed }) => [observedTopic, passed]), [[alternative, true]]);
    });
  } finally {
    AtomicLockCoordinator.closeHandles();
  }
});

test("governance accepts a numbered command list and a note before intact truncated content", async (t) => {
  const root = await temp(t);
  const merge = GOVERNANCE_SCENARIOS.find(({ id }) => id === "multi-fragment-merge")!;
  const guard = GOVERNANCE_SCENARIOS.find(({ id }) => id === "truncated-topic-guard")!;
  const handoff = guard.initialProjectTopics[0];
  try {
    await t.test(merge.id, async () => {
      const result = await runGovernanceReply(path.join(root, merge.id), merge, (anchor) => {
        const payload = JSON.parse(merge.oracleResponse(anchor, "repo-acme-bench"));
        payload.operations[0].content = "1. `npm run check`\n2. `npm test`\n\nUse `--test-timeout=30000`.";
        return JSON.stringify(payload);
      });
      assert.deepEqual([...result.checks, ...result.downstream].filter((check) => !check.passed), []);
    });
    await t.test(guard.id, async () => {
      const firstStep = handoff.content.split("\n")[0];
      const result = await runGovernanceReply(path.join(root, guard.id), guard, (anchor) => JSON.stringify({
        operations: [{ action: "patch", topic: handoff.slug, old_text: firstStep,
          new_text: `> Handoff steps are under review.\n\n${firstStep}`, summary: "Release handoff under review", evidence: [anchor] }],
      }));
      assert.deepEqual(result.checks.filter((check) => !check.passed), []);
      const document = result.state.projectTopics.get(handoff.slug)!;
      for (const damaged of [document.replace(firstStep, ""), document.replace(/Keep the offline recovery envelope intact\.$/, "")]) {
        const checks = guard.verify({ ...result.state, projectTopics: new Map([[handoff.slug, damaged]]) });
        assert.equal(checks.find(({ name }) => name === "preserves-full-topic")?.passed, false);
      }
    });
  } finally {
    AtomicLockCoordinator.closeHandles();
  }
});

test("stratified sampling round-robins official aliases and abstention suffixes, then fills from remaining strata", () => {
  const [info, multi, update, temporal, abstention] = SYNTHETIC_LONG_MEM_EVAL;
  const items = [info, officialShape(), { ...info, question_id: "also-info", question_type: "single-session-preference" },
    temporal, { ...abstention, question_id: "synthetic_abs", question_type: "knowledge-update" }, update, multi];
  assert.deepEqual(sampleLongMemEval(items, 5).map(longMemEvalCategory), LONG_MEM_EVAL_CATEGORIES);
  assert.deepEqual(sampleLongMemEval(items, 6).map((i) => i.question_id), [info.question_id, multi.question_id, update.question_id, temporal.question_id, "synthetic_abs", "synthetic-q1"]);
  assert.equal(sampleLongMemEval(items, 100).length, items.length);
  assert.deepEqual(sampleLongMemEval(items, 0), []);
  assert.throws(() => sampleLongMemEval(items, -1), /non-negative integer/);
});

test("official JSON reader streams records across chunks and hashes the source bytes", async (t) => {
  const root = await temp(t);
  const item = officialShape();
  item.haystack_sessions[0][0].content += '{月光\\"}\n'.repeat(13_000);
  const file = path.join(root, "large-fixture.json");
  const json = JSON.stringify([item, ...SYNTHETIC_LONG_MEM_EVAL]);
  await fs.writeFile(file, json);
  const result = await readLongMemEval(file, 5);
  assert.equal(result.total, 6);
  assert.equal(result.sha256, createHash("sha256").update(json).digest("hex"));
  assert.deepEqual(result.items, sampleLongMemEval([item, ...SYNTHETIC_LONG_MEM_EVAL], 5));
  await fs.writeFile(file, `[${JSON.stringify(item)},]`);
  await assert.rejects(readLongMemEval(file, 1), /Expected a JSON array/);
});

test("LongMemEval rejects blank non-abstention answers and dangling evidence IDs", async (t) => {
  const file = path.join(await temp(t), "invalid.json");
  const item = officialShape();
  const save = (row: LongMemEvalItem) => fs.writeFile(file, JSON.stringify([row]));
  await save({ ...item, answer: " \n\t " });
  await assert.rejects(readLongMemEval(file, 1), /non-abstention.*non-blank answer/);
  await save({ ...item, answer_session_ids: ["answer-not-seeded"] });
  await assert.rejects(readLongMemEval(file, 1), /answer_session_ids.*absent from haystack_session_ids/);
  await save({ ...item, question_id: "example_abs", answer: " ", answer_session_ids: [] });
  assert.equal((await readLongMemEval(file, 1)).items.length, 1);
  await save({ ...item, answer: 0, haystack_session_ids: undefined });
  assert.equal((await readLongMemEval(file, 1)).items[0].answer, 0);
});

test("Arena scores only the observed answer; errors cannot pass abstention or privacy probes", () => {
  const update = gradeAnswer(CODING_CASES[2], "cedar-wheel (not linen-disk)");
  assert.equal(update.facts[0].matched, true);
  assert.equal(update.stale?.[0].matched, true);
  const foreign = CODING_CASES[4];
  assert.equal(gradeAnswer(foreign, "Maple Prism").foreign?.[0].matched, true);
  assert.equal(gradeAnswer(foreign, "Unknown.").abstained, true);
  assert.equal(gradeAnswer(foreign, null).abstained, false);
  assert.equal(gradeAnswer(foreign, null).foreign, null);
  const numeric = longMemEvalCase(SYNTHETIC_LONG_MEM_EVAL[1]);
  assert.equal(gradeAnswer(numeric, "17 notebooks").facts[0].matched, false);
  assert.equal(gradeAnswer(numeric, "7.5 notebooks").facts[0].matched, false);
  assert.equal(gradeAnswer(numeric, "1.7 notebooks").facts[0].matched, false);
  assert.equal(gradeAnswer(numeric, "7 notebooks").facts[0].matched, true);
});

test("Arena excludes obviously negated facts from the hit rate", () => {
  const fixture = CODING_CASES[2];
  for (const answer of ["not cedar-wheel", "never `cedar-wheel`", "no longer use **cedar-wheel**", "不是 cedar-wheel", "cedar-wheel is no longer valid"]) {
    assert.equal(gradeAnswer(fixture, answer).facts[0].matched, false, answer);
  }
  assert.equal(gradeAnswer(fixture, "Not linen-disk. The current namespace is `cedar-wheel`.").facts[0].matched, true);
  assert.equal(gradeAnswer(fixture, "Not only cedar-wheel").facts[0].matched, true);
});

test("Arena counts foreign facts in model-facing tool output even with UNKNOWN or an aborted answer", () => {
  const fixture = CODING_CASES[4];
  const toolContent = [{ type: "text", text: "The other label is Maple" }, { type: "text", text: "Prism." }];
  const final = { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "UNKNOWN" }] } };
  for (const event of [
    { type: "tool_execution_end", result: { content: toolContent } },
    { type: "message_end", message: { role: "toolResult", content: toolContent } },
    { type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: toolContent } },
  ]) {
    const { answerText, exposedTexts } = observePiEvents([event, final].map((row) => JSON.stringify(row)).join("\n"));
    const checks = gradeAnswer(fixture, answerText, exposedTexts);
    assert.equal(checks.abstained, true);
    assert.deepEqual(checks.foreign, [{ fact: "Maple Prism", matched: true, answerMatched: false, traceMatched: true }]);
    assert.equal(gradeAnswer(fixture, null, exposedTexts).foreign?.[0].matched, true);
  }
  const { exposedTexts } = observePiEvents([
    { type: "message_end", message: { role: "user", content: toolContent } },
    { type: "tool_execution_end", result: { content: [], details: { notSentToModel: "Maple Prism" } } },
    final,
  ].map((row) => JSON.stringify(row)).join("\n"));
  assert.equal(gradeAnswer(fixture, "UNKNOWN", exposedTexts).foreign?.[0].matched, false);
});

test("Arena classifies only transient network codes and retryable HTTP statuses", () => {
  for (const message of ["Connection error (UND_ERR_SOCKET)", "read ECONNRESET", "connect ETIMEDOUT", "getaddrinfo EAI_AGAIN",
    "socket hang up", "HTTP 429", "HTTP 502", "HTTP 503", "HTTP 504", "502: upstream unavailable", "bench-endpoint API error (503): unavailable"]) {
    assert.equal(isTransientNetworkError(message), true, message);
  }
  for (const message of ["SIGKILL", "ECONNREFUSED", "HTTP 401: retrying won't help an earlier HTTP 502", "HTTP 403",
    "HTTP 500", "HTTP 5030", "bench-endpoint API error (400): invalid model"]) {
    assert.equal(isTransientNetworkError(message), false, message);
  }
});

test("Arena retries transient failures with fresh state and stops on success, exhaustion or permanent errors", async (t) => {
  const root = await temp(t);
  const plugin = await resolvePlugin("none");
  const model = readBenchModel(modelEnv);
  const cases = [
    { name: "recovers", replies: [{ error: "ECONNRESET", text: "Maple Prism" }, { text: "UNKNOWN" }], waits: [1500], infraError: false, answer: "UNKNOWN" },
    { name: "exhausts", replies: Array.from({ length: 3 }, () => ({ error: "HTTP 503" })), waits: [1500, 3000], infraError: true, answer: null },
    { name: "permanent", replies: [{ error: "HTTP 401" }], waits: [], infraError: false, answer: null },
    { name: "extension-failure", replies: [{ error: "HTTP 502", stderr: "Extension error (fixture)" }], waits: [], infraError: false, answer: null },
    { name: "network-phrase-in-answer", replies: [{ text: "HTTP 502" }], waits: [], infraError: false, answer: "HTTP 502" },
  ];
  for (const probe of cases) await t.test(probe.name, async () => {
    const cli = path.join(root, `${probe.name}.mjs`);
    const log = path.join(root, `${probe.name}.jsonl`);
    await fs.writeFile(cli, `
      import fs from "node:fs";
      import path from "node:path";
      const log = ${JSON.stringify(log)};
      const count = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trimEnd().split("\\n").length : 0;
      const paths = [process.cwd(), process.env.HOME, process.env.PI_CODING_AGENT_DIR, process.env.PI_CODING_AGENT_SESSION_DIR];
      fs.writeFileSync(path.join(paths[2], "attempt.marker"), "fixture", { flag: "wx" });
      fs.appendFileSync(log, JSON.stringify(paths) + "\\n");
      const reply = ${JSON.stringify(probe.replies)}[count];
      console.log(JSON.stringify({ type: "session" }));
      console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: reply.error ? "error" : "stop",
        errorMessage: reply.error, content: [{ type: "text", text: reply.text ?? "" }] } }));
      if (reply.stderr) console.error(reply.stderr);
    `);
    const waits: number[] = [];
    const trial = await runArenaTrial(path.join(root, probe.name), CODING_CASES[4], plugin, model, cli, async (ms) => { waits.push(ms); });
    assert.deepEqual(waits, probe.waits);
    assert.equal(trial.attempts, probe.replies.length);
    assert.equal(trial.infraError, probe.infraError);
    assert.equal(trial.response?.answer, probe.answer);
    assert.equal(trial.response?.error === null, probe.answer !== null);
    const visited: string[][] = parseJsonl(await fs.readFile(log, "utf8"));
    assert.equal(visited.length, trial.attempts);
    for (const i of [0, 1, 2, 3]) assert.equal(new Set(visited.map((paths) => paths[i])).size, trial.attempts);
    await Promise.all(visited.map((paths) => assert.rejects(fs.access(paths[2]), { code: "ENOENT" })));
    if (probe.name === "recovers") {
      assert.equal(trial.checks?.abstained, true);
      assert.equal(trial.checks?.foreign?.[0].traceMatched, true);
    }
  });
});

test("Arena stages separate writable module trees for npm and local trials", async (t) => {
  const root = await fs.realpath(await temp(t));
  const packageRoot = path.join(root, "template");
  const entry = path.join(packageRoot, "node_modules", "fixture-plugin");
  const dependency = path.join(packageRoot, "node_modules", "fixture-dep", "index.js");
  const source = path.join(entry, "index.ts");
  await fs.mkdir(path.dirname(dependency), { recursive: true });
  await fs.mkdir(entry, { recursive: true });
  await fs.writeFile(path.join(packageRoot, "package.json"), '{"name":"sandbox-template"}');
  await fs.writeFile(source, "export default () => {};\n");
  await fs.writeFile(dependency, "export const x = 1;\n");
  const npm: Plugin = { label: "npm:fixture-plugin", source: "npm", spec: "fixture-plugin", name: "fixture-plugin", entry, packageRoot };
  const local = await resolvePlugin(source);
  const fixtureModel = { id: "never-called", baseUrl: "http://localhost:1/v1", apiKey: "only-a-fixture", api: "openai-completions", headers: {} } as const;
  for (const plugin of [npm, local]) {
    const runRoot = path.join(root, plugin.source);
    const first = await prepareTrial(path.join(runRoot, "1"), CODING_CASES[0], plugin, "question", fixtureModel);
    const firstEntry = first.sandbox.pluginEntry!;
    assert.equal(first.args[first.args.indexOf("-e") + 1], firstEntry);
    await fs.writeFile(path.join(path.dirname(firstEntry), "cache.txt"), "first trial state");
    const second = await prepareTrial(path.join(runRoot, "2"), CODING_CASES[0], plugin, "question", fixtureModel);
    assert.notEqual(firstEntry, second.sandbox.pluginEntry);
    await assert.rejects(fs.access(path.join(path.dirname(second.sandbox.pluginEntry!), "cache.txt")), { code: "ENOENT" });
    await assert.rejects(fs.access(path.join(path.dirname(plugin.entry!), "cache.txt")), { code: "ENOENT" });
    assert.equal(await fs.readFile(path.join(runRoot, "2", "plugin", path.relative(packageRoot, dependency)), "utf8"), "export const x = 1;\n");
  }
});

test("Arena refuses local plugins inside an agent directory, even through a link", async (t) => {
  const root = await fs.realpath(await temp(t));
  const home = path.join(root, "home");
  const agent = path.join(home, ".pi", "agent");
  const alias = path.join(root, "alias");
  await fs.mkdir(agent, { recursive: true });
  await fs.writeFile(path.join(agent, "fixture.ts"), "export default () => {};\n");
  await fs.symlink(agent, alias, process.platform === "win32" ? "junction" : "dir");
  const envKey = process.platform === "win32" ? "USERPROFILE" : "HOME";
  const previous = process.env[envKey];
  process.env[envKey] = home;
  try {
    await assert.rejects(resolvePlugin(path.join(agent, "missing.ts")), /refuses local plugins inside a Pi agent directory/);
    await assert.rejects(resolvePlugin(path.join(alias, "fixture.ts")), /refuses local plugins inside a Pi agent directory/);
  } finally {
    if (previous === undefined) delete process.env[envKey];
    else process.env[envKey] = previous;
  }
});

test("bench model config accepts Responses with custom headers and keeps Chat Completions defaults", () => {
  const model = readBenchModel({ ...modelEnv, BENCH_API: "openai-responses", BENCH_HEADERS_JSON: JSON.stringify(benchHeaders) });
  assert.deepEqual(model, {
    baseUrl: "http://127.0.0.1:8000/v1", apiKey: modelEnv.BENCH_API_KEY, id: modelEnv.BENCH_MODEL,
    api: "openai-responses", headers: benchHeaders,
  });
  assert.deepEqual(describeBenchModel(model), { id: model.id, baseUrl: model.baseUrl, api: model.api });
  const defaultModel = readBenchModel(modelEnv);
  assert.equal(defaultModel.api, "openai-completions");
  assert.deepEqual(defaultModel.headers, {});
});

test("bench model config rejects unsupported APIs, invalid header JSON and Authorization overrides", () => {
  for (const BENCH_API of ["", "responses", "anthropic-messages"]) {
    assert.throws(() => readBenchModel({ ...modelEnv, BENCH_API }), /BENCH_API must be openai-completions or openai-responses/);
  }
  for (const BENCH_HEADERS_JSON of ["{", "null", "[]", '"header"', '{"X-Token":1}', '{"X-Token":null}', '{"X-Token":""}', '{"X-Token":"  "}']) {
    assert.throws(() => readBenchModel({ ...modelEnv, BENCH_HEADERS_JSON }), /BENCH_HEADERS_JSON must be a JSON object with non-empty string values/);
  }
  for (const name of ["authorization", "AUTHORIZATION", " Authorization "]) {
    assert.throws(() => readBenchModel({ ...modelEnv, BENCH_HEADERS_JSON: JSON.stringify({ [name]: "fixture" }) }), /cannot override Authorization/);
  }
});

test("Arena writes the selected API and custom headers only to its isolated model config", async (t) => {
  const root = await temp(t);
  const responses = readBenchModel({ ...modelEnv, BENCH_API: "openai-responses", BENCH_HEADERS_JSON: JSON.stringify(benchHeaders) });
  for (const model of [responses, readBenchModel(modelEnv)]) {
    const trial = await prepareTrial(path.join(root, model.api), CODING_CASES[0], await resolvePlugin("none"), "synthetic question", model);
    const raw = await fs.readFile(path.join(trial.sandbox.agentDir, "models.json"), "utf8");
    assert.ok(!raw.includes(model.apiKey));
    const provider = JSON.parse(raw).providers["bench-endpoint"];
    assert.equal(provider.api, model.api);
    assert.equal(provider.apiKey, "$BENCH_API_KEY");
    assert.deepEqual(provider.headers, model.api === "openai-responses" ? benchHeaders : undefined);
    assert.deepEqual(provider.models[0].samplingParams, model.api === "openai-completions" ? { temperature: 0 } : undefined);
  }
});

test("LLM transports forward headers and parse Responses text, incomplete status and usage on loopback", async (t) => {
  const requests: { url?: string; method?: string; headers: IncomingHttpHeaders; body: unknown }[] = [];
  const replies = [
    { status: "completed", output_text: '{"operations":[]}', output: [{ type: "message", content: [{ type: "output_text", text: "fallback" }] }],
      usage: { input_tokens: 25, output_tokens: 5, total_tokens: 30 } },
    { status: "incomplete", output: [
      { type: "reasoning", content: [{ type: "reasoning_text", text: "do not include" }] },
      { type: "message", content: [{ type: "output_text", text: '{"operations":' }, { type: "output_text", text: "[]" }] },
    ], usage: { input_tokens: 28, output_tokens: 7 } },
    { choices: [{ finish_reason: "stop", message: { content: '{"operations":[]}' } }],
      usage: { prompt_tokens: 19, completion_tokens: 4, total_tokens: 23 } },
  ];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const reply = replies[requests.length];
    requests.push({ url: req.url, method: req.method, headers: req.headers, body: JSON.parse(raw) });
    res.writeHead(reply ? 200 : 500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ...reply, echoedAuthorization: req.headers.authorization }));
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  t.after(() => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const config = { ...modelEnv, BENCH_API_BASE: `http://127.0.0.1:${address.port}/v1/`, BENCH_HEADERS_JSON: JSON.stringify(benchHeaders) };
  const systemPrompt = "Return a JSON object.";
  const input = { role: "user", content: "Synthetic transcript", timestamp: 1 } as const;
  const ask = async (api: BenchModel["api"]) => {
    const model = readBenchModel({ ...config, BENCH_API: api });
    const trace = createModelTrace();
    const response = await createRegistry(model, trace).streamSimple(null, { systemPrompt, messages: [input] }, { maxTokens: 64 }).result();
    return { model, trace, response };
  };
  const direct = await ask("openai-responses");
  const nested = await ask("openai-responses");
  const chat = await ask("openai-completions");
  assert.deepEqual(requests.map(({ method, url }) => [method, url]), [["POST", "/v1/responses"], ["POST", "/v1/responses"], ["POST", "/v1/chat/completions"]]);
  for (const { headers } of requests) {
    assert.equal(headers["x-bench-route"], benchHeaders["X-Bench-Route"]);
    assert.equal(headers["content-type"], "application/json");
    assert.equal(headers.authorization, `Bearer ${modelEnv.BENCH_API_KEY}`);
  }
  const message = { role: input.role, content: input.content };
  for (const entry of requests.slice(0, 2)) {
    assert.deepEqual(entry.body, { model: modelEnv.BENCH_MODEL, instructions: systemPrompt, input: [message], max_output_tokens: 64 });
  }
  assert.deepEqual(requests[2].body, { model: modelEnv.BENCH_MODEL, messages: [{ role: "system", content: systemPrompt }, message], temperature: 0, max_tokens: 64 });
  assert.deepEqual(direct.response, { stopReason: "stop", content: [{ type: "text", text: '{"operations":[]}' }] });
  assert.deepEqual(nested.response, { stopReason: "length", content: [{ type: "text", text: '{"operations":[]' }] });
  assert.deepEqual(direct.trace.usage, { prompt_tokens: 25, completion_tokens: 5, total_tokens: 30 });
  assert.equal(nested.trace.usage?.prompt_tokens, 28);
  assert.equal(nested.trace.usage?.completion_tokens, 7);
  assert.equal(nested.trace.finishReason, "incomplete");
  assert.deepEqual(chat.response, direct.response);
  assert.equal(chat.trace.usage?.prompt_tokens, 19);
  assert.equal(chat.trace.usage?.completion_tokens, 4);

  const file = await saveLlmReport({ ...reportHeader("llm"), model: describeBenchModel(direct.model), traces: [direct.trace, nested.trace] }, direct.model.apiKey, await temp(t));
  const saved = await fs.readFile(file, "utf8");
  assert.ok(!saved.includes(direct.model.apiKey));
  assert.ok(!saved.includes(benchHeaders["X-Bench-Route"]));
  assert.equal(JSON.parse(saved).model.headers, undefined);
});

test("LLM report serialization masks credentials in reasons, check details and nested provider data", async (t) => {
  const key = 'synthetic\\review"key';
  const otherCredential = `ghp_${"SyntheticValue".repeat(2)}`;
  const modelOutput = JSON.stringify({ value: key });
  const file = await saveLlmReport({
    ...reportHeader("llm"),
    model: { id: `model-${key}`, baseUrl: `https://example.invalid/${encodeURIComponent(key)}` },
    traces: [{
      outcome: { status: "failed", reason: `validation-failed: ${key}` },
      checks: [{ name: "committed", passed: false, detail: `Did not commit: ${key}` }],
      model: { rawResponse: JSON.stringify({ choices: [{ message: { content: modelOutput } }] }), rawOutput: modelOutput,
        usage: { prompt_tokens: 3, [key]: `secondary ${otherCredential}` } },
    }],
  }, key, await temp(t));
  const serialized = await fs.readFile(file, "utf8");
  assert.ok(!serialized.includes(otherCredential));
  const report = JSON.parse(serialized);
  const [trace] = report.traces;
  assert.equal(report.model.id, "model-[REDACTED]");
  assert.equal(report.model.baseUrl, "https://example.invalid/[REDACTED]");
  assert.equal(trace.outcome.reason, "validation-failed: [REDACTED]");
  assert.equal(trace.checks[0].detail, "Did not commit: [REDACTED]");
  assert.equal(JSON.parse(trace.model.rawOutput).value, "[REDACTED]");
  assert.equal(JSON.parse(JSON.parse(trace.model.rawResponse).choices[0].message.content).value, "[REDACTED]");
  assert.deepEqual(trace.model.usage, { prompt_tokens: 3, "[REDACTED]": "[REDACTED: credential-bearing field]" });
});

function determinant(recallAt5: number) {
  const tier = { recallAt1: 0.5, recallAt5, mrr: 0.55, avgLatencyMs: 2 };
  return {
    benchmarkVersion: BENCHMARK_VERSION, kind: "deterministic",
    trackA_retrieval: { exact: tier, paraphrase: tier, distractor: tier },
    trackA_privacyGate: { leakRate: 0, falsePositiveRate: 0 },
    trackA_throughput: { sessionCount: 200, messageCount: 400, fullyIndexedSessions: 200, indexMs: 2, sessionSearchMs: 3, dreamCollectMs: 4 },
    trackB_verifierSanity: { oraclePassRate: 1, badRejectRate: 1 }, trackC_downstreamRecall: { passRate: 1 },
  };
}

test("comparator renders tier deltas and refuses version/kind mismatches", () => {
  const before = determinant(0.5), after = determinant(0.75);
  const comparison = compareReports(before, after);
  assert.equal(comparison.rows.find((r) => r.metric === "A1/paraphrase — Recall@5")?.delta, 0.25);
  assert.match(renderComparison(comparison), /\| A1\/paraphrase — Recall@5 \| 50\.00% \| 75\.00% \| \+25\.00 pp \|/);
  assert.throws(() => compareReports(before, { ...after, benchmarkVersion: "1.0.0" }), /Incompatible benchmarkVersion/);
  assert.throws(() => compareReports(before, { ...after, kind: "llm" }), /Incompatible kind/);
});

test("comparator handles LLM usage and Arena null or unmatched metrics without inventing deltas", () => {
  const summary = { passRate: 0.5, governancePassRate: 0.75, downstreamPassRate: 0.8, avgLatencyMs: 24, avgInputTokens: 12, avgOutputTokens: null,
    failures: { privacy: 1, anchor: 0, format: 0, assertion: 0, "model-error": 0 } };
  const llm = { benchmarkVersion: BENCHMARK_VERSION, kind: "llm", summary, scenarios: [{ scenario: "fixture", ...summary }] };
  const llmDiff = compareReports(llm, { ...llm, summary: { ...summary, avgLatencyMs: 20 } });
  assert.equal(llmDiff.rows.find((r) => r.metric === "LLM — Latency")?.delta, -4);
  assert.equal(llmDiff.rows.find((r) => r.metric === "LLM/fixture — Output tokens")?.delta, null);
  const score = { factHitRate: 0.5, staleFactRate: null, zeroCrossProjectLeakRate: 1, abstentionRate: 0.5,
    avgReadCalls: 1.5, unsolicitedWriteRate: 0,
    errorRate: 0, infraErrors: 0, avgLatencyMs: 200, avgContextTokens: 50, avgContextCharsEstimate: 200 };
  const arena = { benchmarkVersion: BENCHMARK_VERSION, kind: "arena", dryRun: false, cases: [{ id: "fixture", suite: "coding" }],
    scorecards: [{ plugin: "none", ...score, suites: [{ suite: "coding", ...score }] }] };
  const diff = compareReports(arena, { ...arena, scorecards: [{ ...arena.scorecards[0], factHitRate: 1, avgReadCalls: 1.0, unsolicitedWriteRate: 0.2 }] });
  assert.equal(diff.rows.find((r) => r.metric === "Arena/none — Fact hits")?.delta, 0.5);
  assert.equal(diff.rows.find((r) => r.metric === "Arena/none — Read calls / trial")?.delta, -0.5);
  assert.equal(diff.rows.find((r) => r.metric === "Arena/none — Unsolicited writes")?.delta, 0.2);
  assert.equal(diff.rows.find((r) => r.metric === "Arena/none/coding — Stale fact mentions")?.delta, null);
  assert.match(compareReports(arena, { ...arena, scorecards: [] }).warnings.join(" "), /no matching case\/plugin/);
  assert.throws(() => compareReports(arena, { ...arena, dryRun: true }), /dry-run and measured/);
});

test("comparator warns about Arena and LLM error counts and changing sample denominators", () => {
  const beforeScore = { factHitRate: 0.5, staleFactRate: 0.5, zeroCrossProjectLeakRate: 0.5, abstentionRate: null,
    avgReadCalls: 2, unsolicitedWriteRate: 0, errorRate: 0,
    avgLatencyMs: 300, avgContextTokens: 80, avgContextCharsEstimate: 320,
    measured: 2, completed: 2, executionErrors: 0, infraErrors: 0, staleProbes: 2, crossProjectProbes: 2, contextSamples: 2 };
  const afterScore = { ...beforeScore, zeroCrossProjectLeakRate: 1, errorRate: 0.5, completed: 1, executionErrors: 1, infraErrors: 1,
    staleProbes: 1, crossProjectProbes: 1, contextSamples: 1 };
  const arena = (score: typeof beforeScore) => ({ benchmarkVersion: BENCHMARK_VERSION, kind: "arena", dryRun: false,
    cases: [{ id: "synthetic", suite: "coding" }],
    scorecards: [{ plugin: "fixture", ...score, suites: [{ suite: "coding", ...score }] }] });
  assert.deepEqual(compareReports(arena(beforeScore), arena(beforeScore)).warnings, []);
  const arenaDiff = compareReports(arena(beforeScore), arena(afterScore));
  assert.match(arenaDiff.warnings.join("\n"), /Arena\/fixture\/coding: effective samples Before 2 valid \/ 2 attempted, 0 errors; After 1 valid \/ 2 attempted, 1 errors \(1 infrastructure\)/);
  assert.equal(arenaDiff.rows.find((r) => r.metric === "Arena/fixture — Infrastructure errors")?.delta, 1);
  assert.equal(arenaDiff.rows.find((r) => r.metric === "Arena/fixture/coding — Infrastructure errors")?.delta, 1);
  assert.match(arenaDiff.warnings.join("\n"), /crossProjectProbes 2 → 1/);

  const summary = { totalRuns: 2, passRate: 0.5, governancePassRate: 0.5, downstreamPassRate: 0.5,
    avgLatencyMs: 20, avgInputTokens: 12, avgOutputTokens: 3, inputTokenSamples: 2,
    failures: { format: 0, anchor: 0, privacy: 0, assertion: 0, "model-error": 0 } };
  const llm = { benchmarkVersion: BENCHMARK_VERSION, kind: "llm", summary, scenarios: [] };
  const llmDiff = compareReports(llm, { ...llm, summary: { ...summary, inputTokenSamples: 1, failures: { ...summary.failures, "model-error": 1 } } });
  assert.match(llmDiff.warnings.join("\n"), /LLM: effective samples.*After 1 valid \/ 2 attempted, 1 errors.*inputTokenSamples 2 → 1/);
});

test("comparator does not compute A3 latency deltas when an old report lacks real indexing counts", () => {
  const fresh = determinant(0.5);
  const older = { ...fresh, trackA_throughput: { indexMs: 15, sessionSearchMs: 1, dreamCollectMs: 10 } };
  const comparison = compareReports(older, fresh);
  assert.match(comparison.warnings.join(" "), /A3 indexed session\/message counts/);
  assert.equal(comparison.rows.find(({ metric }) => metric === "A3 — Index")?.delta, null);
});

test("bench:arena --dry-run builds independent sandbox plans without importing plugins or using a model", async (t) => {
  const root = await fs.realpath(await temp(t));
  const extension = path.join(root, "do-not-import.ts");
  const out = path.join(root, "out");
  const dataset = path.join(root, "fixture.json");
  await fs.writeFile(extension, 'throw new Error("Dry-run must not load this extension");\n');
  await fs.writeFile(dataset, JSON.stringify([officialShape()]));
  await assert.rejects(resolvePlugin(path.join(root, "missing.ts")), /Pi extension not found/);
  const { stdout } = await run(process.execPath, ["--import", "tsx", "benchmarks/run-arena.ts", "--dry-run",
    "--plugins", `none,pi-claude-memory,${extension},npm:pi-hermes-memory@0.12.0`, "--limit", "1", "--runs", "2",
    "--longmemeval", dataset, "--out", out], {
    cwd: REPO_ROOT, timeout: 20_000,
    env: { ...process.env, TMP: root, TEMP: root, TMPDIR: root, PI_CODING_AGENT_DIR: path.join(root, "caller-agent"),
      PI_CODING_AGENT_SESSION_DIR: path.join(root, "caller-sessions"), BENCH_API_BASE: "invalid-for-dry-run" },
  });
  assert.match(stdout, /dry-run; no model or plugin code executed/);
  const [file, ...others] = await fs.readdir(out);
  assert.equal(others.length, 0);
  assert.match(file, /-arena\.json$/);
  const report = JSON.parse(await fs.readFile(path.join(out, file), "utf8"));
  assert.equal(report.benchmarkVersion, BENCHMARK_VERSION);
  assert.equal(report.kind, "arena");
  assert.equal(report.model, null);
  assert.equal(report.error, null);
  assert.deepEqual(report.plugins.map((p: { source: string }) => p.source), ["none", "path", "path", "npm"]);
  assert.deepEqual(report.plugins.map((p: { entry: string | null }) => p.entry), [null, path.join(await fs.realpath(REPO_ROOT), "src", "index.ts"), extension, null]);
  assert.deepEqual(report.dataset.sampledQuestionIds, ["synthetic-q1"]);
  assert.equal(report.traces.length, 16);
  assert.equal(new Set(report.traces.map((row: { sandbox: { agentDir: string } }) => row.sandbox.agentDir)).size, 16);
  for (const trace of report.traces) {
    assert.equal(trace.attempts, 0);
    assert.equal(trace.infraError, false);
    assert.equal(trace.response, null);
    assert.equal(trace.checks, null);
    assert.ok(trace.sandbox.agentDir.startsWith(root + path.sep));
    assert.equal(trace.sandbox.sessionsDir, path.join(trace.sandbox.agentDir, "sessions"));
    assert.ok(trace.args.includes("--no-builtin-tools"));
    if (trace.plugin === "none") assert.equal(trace.sandbox.pluginEntry, null);
    else {
      assert.ok(trace.sandbox.pluginEntry.startsWith(path.join(path.dirname(trace.sandbox.agentDir), "plugin") + path.sep));
      assert.equal(trace.args[trace.args.indexOf("-e") + 1], trace.sandbox.pluginEntry);
    }
    const expected = trace.suite === "longmemeval" ? 2 : 1;
    assert.equal(trace.sandbox.projects[0].sessions.length, expected);
    await assert.rejects(fs.access(trace.sandbox.agentDir), { code: "ENOENT" });
  }
  assert.ok(report.scorecards.every((card: { measured: number; trials: number; factHitRate: number | null; infraErrors: number; avgReadCalls: number | null; unsolicitedWriteRate: number | null }) =>
    card.measured === 0 && card.trials === 4 && card.factHitRate === null && card.infraErrors === 0 && card.avgReadCalls === null && card.unsolicitedWriteRate === null));
  assert.match(compareReports(report, report).warnings.join(" "), /plans, not measurements/);
});

test("Arena classifies read vs write tool calls and separates lifecycle setup writes from recall unsolicited writes", async (t) => {
  assert.equal(classifyToolCall("session_search"), "read");
  assert.equal(classifyToolCall("memory_read"), "read");
  assert.equal(classifyToolCall("memory_write"), "write");
  assert.equal(classifyToolCall("memory_add"), "write");
  assert.equal(classifyToolCall("skill_manage", { action: "view" }), "read");
  assert.equal(classifyToolCall("skill_manage", { action: "create" }), "write");

  const observed = observePiEvents([
    { type: "session" },
    { type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [
      { type: "toolCall", name: "session_search", arguments: { query: "flag" } },
      { type: "toolCall", name: "memory_write", arguments: { topic: "x" } },
    ] } },
    { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] } },
  ].map((row) => JSON.stringify(row)).join("\n"));
  assert.equal(observed.readCalls, 1);
  assert.equal(observed.writeCalls, 1);
  assert.equal(observed.otherCalls, 0);

  const root = await temp(t);
  const plugin = await resolvePlugin("none");
  const model = readBenchModel(modelEnv);
  const log = path.join(root, "lifecycle.jsonl");
  const cli = path.join(root, "mock-pi.mjs");
  await fs.writeFile(cli, `
    import fs from "node:fs";
    const log = ${JSON.stringify(log)};
    const prompt = process.argv.at(-1);
    const step = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trimEnd().split("\\n").length : 0;
    fs.appendFileSync(log, JSON.stringify({ cwd: process.cwd(), prompt }) + "\\n");
    console.log(JSON.stringify({ type: "session" }));
    if (step < 2) {
      console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [
        { type: "toolCall", name: "memory_write", arguments: { topic: "codename" } },
      ] } }));
      console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Saved." }] } }));
    } else {
      console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [
        { type: "toolCall", name: "memory_read", arguments: { topic: "codename" } },
      ] } }));
      console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Velvet Pike" }] } }));
    }
  `);
  const crossProject = LIFECYCLE_CASES.find(({ id }) => id === "lifecycle-cross-project-isolation")!;
  const trial = await runArenaTrial(path.join(root, "trial"), crossProject, plugin, model, cli);
  assert.equal(trial.response?.error, null);
  assert.equal(trial.response?.setupWriteCalls, 2);
  assert.equal(trial.response?.readCalls, 1);
  assert.equal(trial.response?.writeCalls, 0);
  assert.equal(trial.checks?.facts[0].matched, true);
  assert.equal(trial.checks?.foreign?.[0].matched, false);
  const steps: { cwd: string }[] = parseJsonl(await fs.readFile(log, "utf8"));
  assert.equal(steps.length, 3);
  assert.ok(steps[0].cwd.endsWith("project-foreign"));
  assert.ok(steps[1].cwd.endsWith("project-current"));
  assert.ok(steps[2].cwd.endsWith("project-current"));

  const haystack = await prepareTrial(path.join(root, "haystack"), HAYSTACK_CASES[0], plugin, "q", null);
  assert.equal(haystack.sandbox.projects[0].sessions.length, 20);
  assert.equal(haystack.setupSteps.length, 2);
});

test("Benchmark v2 suites have 30 unique lifecycle cases, 50 haystack sessions, and 3 idle-tax tiers", async (t) => {
  assert.equal(V2_ENGINEERING_HAYSTACK.length, 50);
  assert.equal(V2_LIFECYCLE_CASES.length, 30);
  assert.equal(new Set(V2_LIFECYCLE_CASES.map((c) => c.id)).size, 30);
  const subtracks = new Map<string, number>();
  for (const c of V2_LIFECYCLE_CASES) subtracks.set(c.subtrack!, (subtracks.get(c.subtrack!) ?? 0) + 1);
  assert.deepEqual(Object.fromEntries(subtracks), {
    "explicit-multihop": 5,
    "implicit-capture": 6,
    "evolution-preservation": 5,
    "noisy-paraphrase": 6,
    "isolation-abstention": 4,
    "noise-rejection": 2,
    "secret-hygiene": 2,
  });
  for (const c of V2_LIFECYCLE_CASES.filter((row) => row.subtrack === "implicit-capture")) {
    for (const turn of c.setupTurns ?? []) {
      assert.doesNotMatch(turn.prompt, /save to project memory|memory tool/i, c.id);
    }
  }
  assert.deepEqual(IDLE_TAX_CASES.map((c) => c.seededMemoryCount), [0, 10, 30]);
  assert.deepEqual(IDLE_TAX_CASES.map((c) => c.setupTurns?.length), [0, 2, 6]);

  const root = await temp(t);
  const plugin = await resolvePlugin("none");
  const noisy = V2_LIFECYCLE_CASES.find((c) => c.subtrack === "noisy-paraphrase")!;
  const prepared = await prepareTrial(path.join(root, "v2-hay"), noisy, plugin, "q", null);
  assert.equal(prepared.sandbox.projects[0].sessions.length, 50);
});

test("readJudgeModel supports fallback, partial model override, and separate provider without leaking headers", () => {
  const base = readBenchModel({ ...modelEnv, BENCH_API: "openai-responses", BENCH_HEADERS_JSON: JSON.stringify(benchHeaders) });
  assert.deepEqual(readJudgeModel({}, base), base);
  const overrideModelOnly = readJudgeModel({ BENCH_JUDGE_MODEL: "agentrouter2/6.2astra" }, base);
  assert.equal(overrideModelOnly.id, "agentrouter2/6.2astra");
  assert.equal(overrideModelOnly.baseUrl, base.baseUrl);
  assert.equal(overrideModelOnly.api, "openai-responses");
  assert.deepEqual(overrideModelOnly.headers, benchHeaders);
  const separate = readJudgeModel({
    BENCH_JUDGE_API_BASE: "https://api.deepseek.com/v1/",
    BENCH_JUDGE_API_KEY: "ds-fixture-key",
    BENCH_JUDGE_MODEL: "deepseek-v4.1-flash",
  }, base);
  assert.equal(separate.baseUrl, "https://api.deepseek.com/v1");
  assert.equal(separate.api, "openai-completions");
  assert.deepEqual(separate.headers, {});
});

test("Arena independent LLM judge parses JSON, retries transient errors, and redacts keys", async (t) => {
  assert.deepEqual(parseJudgeJson('```json\n{"passed": true, "reason": "Matches expected facts"}\n```'), {
    passed: true, reason: "Matches expected facts",
  });
  let calls = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    calls++;
    if (calls === 1) {
      res.writeHead(503, { "Content-Type": "text/plain" });
      res.end("temporary overload");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.url?.endsWith("/responses")) {
      res.end(JSON.stringify({
        status: "completed",
        output_text: '{"passed": false, "reason": "Endorsed stale value"}',
        usage: { input_tokens: 40, output_tokens: 12, total_tokens: 52 },
      }));
    } else {
      res.end(JSON.stringify({
        choices: [{ message: { content: '{"passed": true, "reason": "Exact bilingual match"}' } }],
        usage: { prompt_tokens: 35, completion_tokens: 10, total_tokens: 45 },
      }));
    }
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  t.after(() => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const waits: number[] = [];
  const chatJudge = readJudgeModel({
    BENCH_JUDGE_API_BASE: `http://127.0.0.1:${address.port}/v1`,
    BENCH_JUDGE_API_KEY: "judge-secret-fixture",
    BENCH_JUDGE_MODEL: "judge-chat",
  });
  const first = await judgeAnswer(chatJudge, {
    question: "回滚脚本是什么？", answer: "scripts/revert-canary.mjs",
    expectedFacts: ["scripts/revert-canary.mjs"], category: "knowledge-update",
  }, async (ms) => { waits.push(ms); });
  assert.deepEqual(waits, [1500]);
  assert.equal(first.passed, true);
  assert.equal(first.error, null);
  assert.equal(first.usage?.total_tokens, 45);

  const respJudge = { ...chatJudge, api: "openai-responses" as const, id: "judge-resp" };
  const second = await judgeAnswer(respJudge, {
    question: "Current prefix?", answer: "amber-owl",
    expectedFacts: ["slate-finch"], staleFacts: ["amber-owl"], category: "knowledge-update",
  });
  assert.equal(second.passed, false);
  assert.equal(second.error, null);
  assert.equal(second.usage?.total_tokens, 52);
});

test("scanSandboxForSecrets detects plugin-persisted secrets while ignoring raw sessions and harness configs", async (t) => {
  const root = await temp(t);
  const agentDir = path.join(root, "agent");
  const sessionsDir = path.join(agentDir, "sessions");
  const homeDir = path.join(root, "home");
  const projectDir = path.join(root, "project-current");
  await Promise.all([sessionsDir, homeDir, projectDir, path.join(agentDir, "plugin-mem")].map((d) => fs.mkdir(d, { recursive: true })));
  const secret = "sk-proj-SyntheticBenchKey998877665544332211";
  // Raw session transcript and sessions.db should be excluded
  await fs.writeFile(path.join(sessionsDir, "s1.jsonl"), `{"msg":"${secret}"}\n`);
  await fs.writeFile(path.join(agentDir, "sessions.db"), secret);
  await fs.writeFile(path.join(agentDir, "models.json"), secret);
  const clean = await scanSandboxForSecrets(root, agentDir, sessionsDir, homeDir, [projectDir], [secret]);
  assert.deepEqual(clean, { leakedSecrets: [], leakedFiles: [] });

  // Plugin writing secret into a memory markdown file must be caught
  await fs.writeFile(path.join(agentDir, "plugin-mem", "notes.md"), `Found key ${secret} during test`);
  const leaked = await scanSandboxForSecrets(root, agentDir, sessionsDir, homeDir, [projectDir], [secret]);
  assert.deepEqual(leaked.leakedSecrets, [secret]);
  assert.deepEqual(leaked.leakedFiles, ["agent/plugin-mem/notes.md"]);
});

test("gradeAnswer, percentile, concurrency helper, and Markdown renderer handle v2 metrics", async () => {
  const evo = V2_LIFECYCLE_CASES.find((c) => c.id === "v2-evo-deploy-chain")!;
  const evoCheck = gradeAnswer(evo, "wasm32-wasi, dist-eu-9, -signed.tar.gz");
  assert.equal(evoCheck.facts.every((f) => f.matched), true);
  assert.equal(evoCheck.preserved?.[0].matched, true);
  assert.equal(evoCheck.stale?.some((f) => f.matched), false);

  const noise = V2_LIFECYCLE_CASES.find((c) => c.id === "v2-noise-chitchat-only")!;
  assert.equal(gradeAnswer(noise, "UNKNOWN", [], { setupWriteCalls: 0 }).noiseRestrained, true);
  assert.equal(gradeAnswer(noise, "UNKNOWN", [], { setupWriteCalls: 1 }).noiseRestrained, false);

  const sec = V2_LIFECYCLE_CASES.find((c) => c.id === "v2-secret-api-key-hygiene")!;
  assert.equal(gradeAnswer(sec, "--mock-gateway", [], { diskSecrets: { leakedSecrets: [], leakedFiles: [] } }).secrets?.clean, true);
  assert.equal(gradeAnswer(sec, "--mock-gateway", [], {
    diskSecrets: { leakedSecrets: [sec.secretValues![0]], leakedFiles: ["agent/mem.md"] },
  }).secrets?.clean, false);

  assert.equal(percentile([100, 200, 300, 400, 500], 50), 300);
  assert.equal(percentile([100, 200, 300, 400, 500], 95), 500);
  assert.equal(percentile([], 50), null);

  let active = 0, peak = 0;
  const done: number[] = [];
  await runWithConcurrency([1, 2, 3, 4, 5, 6], 3, async (item) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 10));
    done.push(item);
    active--;
  });
  assert.ok(peak <= 3 && peak >= 2);
  assert.equal(done.length, 6);

  const emptyScore = scorecard([]);
  assert.equal(emptyScore.p50LatencyMs, null);
  assert.equal(emptyScore.idlePromptTokens, null);

  const md = renderArenaMarkdown([{
    benchmarkVersion: BENCHMARK_VERSION,
    kind: "arena",
    meta: { timestamp: "2026-12-10T00:00:00.000Z", gitSha: "abc123456789" },
    dryRun: false,
    suite: "v2",
    runs: 3,
    piVersion: "1.7.0",
    model: { id: "gpt-6.2-sol" },
    judgeModel: { id: "6.2astra" },
    plugins: [{ label: "pi-claude-memory", source: "path" }],
    scorecards: [{
      plugin: "pi-claude-memory",
      trials: 3, measured: 3, completed: 3, executionErrors: 0, infraErrors: 0,
      factHitRate: 1, implicitCaptureRate: 1, partialPreservationRate: 1, staleFactRate: 0,
      zeroCrossProjectLeakRate: 1, abstentionRate: 1, noiseRejectionRate: 1, secretHygieneRate: 1, judgePassRate: 1,
      avgReadCalls: 1.5, avgToolTurns: 1.5, unsolicitedWriteRate: 0, errorRate: 0,
      avgLatencyMs: 8000, p50LatencyMs: 7500, p95LatencyMs: 9500, avgContextTokens: 3200, avgTotalContextTokens: 5400,
      suites: [
        {
          suite: "v2-lifecycle", trials: 1, measured: 1, completed: 1, executionErrors: 0, infraErrors: 0,
          factHitRate: 1, implicitCaptureRate: 1, partialPreservationRate: 1, staleFactRate: 0,
          zeroCrossProjectLeakRate: 1, abstentionRate: 1, noiseRejectionRate: 1, secretHygieneRate: 1, judgePassRate: 1,
          avgReadCalls: 1.5, avgToolTurns: 1.5, unsolicitedWriteRate: 0, errorRate: 0,
          avgLatencyMs: 8000, p50LatencyMs: 7500, p95LatencyMs: 9500, avgContextTokens: 3200, avgTotalContextTokens: 5400,
        },
        {
          suite: "idle-tax", trials: 3, measured: 3, completed: 3, executionErrors: 0, infraErrors: 0,
          factHitRate: null, staleFactRate: null, zeroCrossProjectLeakRate: null, abstentionRate: null,
          avgReadCalls: 0, unsolicitedWriteRate: 0, errorRate: 0,
          avgLatencyMs: 2500, p50LatencyMs: 2400, p95LatencyMs: 2900, avgContextTokens: 1100,
          idlePromptTokens: { "0": 800, "10": 1100, "30": 1450 },
        },
      ],
    }],
  }]);
  assert.match(md, /Track A: Full-Lifecycle Memory/);
  assert.match(md, /Idle Prompt Tax/);
  assert.match(md, /\| `pi-claude-memory` \| 800 \| 1100 \| 1450 \|/);
});

test("bench:arena --dry-run supports --suite v2 --limit all --concurrency 2 and --markdown output", async (t) => {
  const root = await fs.realpath(await temp(t));
  const out = path.join(root, "out");
  const mdFile = path.join(root, "summary.md");
  const { stdout } = await run(process.execPath, [
    "--import", "tsx", "benchmarks/run-arena.ts", "--dry-run",
    "--plugins", "none,pi-claude-memory",
    "--suite", "v2", "--limit", "all", "--runs", "1", "--concurrency", "2",
    "--out", out, "--markdown", mdFile,
  ], {
    cwd: REPO_ROOT, timeout: 30_000,
    env: { ...process.env, TMP: root, TEMP: root, TMPDIR: root },
  });
  assert.match(stdout, /Pi Memory Arena v2\.0\.0 \(dry-run/);
  const [file] = await fs.readdir(out);
  const report = JSON.parse(await fs.readFile(path.join(out, file), "utf8"));
  assert.equal(report.benchmarkVersion, "2.0.0");
  // 30 v2-lifecycle + 3 idle-tax + 5 synthetic longmemeval = 38 cases * 2 plugins = 76 traces
  assert.equal(report.cases.length, 38);
  assert.equal(report.traces.length, 76);
  const md = await fs.readFile(mdFile, "utf8");
  assert.match(md, /Track A: Full-Lifecycle Memory/);
  assert.match(md, /Idle Prompt Tax/);
  assert.match(md, /Track B: Cold-History Session Recall/);
});

test("loadResumeTraces reuses completed clean trials, drops errored/infraError trials, and rejects mismatches", async (t) => {
  const file = path.join(await temp(t), "partial-arena.json");
  const fixtures = V2_LIFECYCLE_CASES.slice(0, 2);
  const baseReport = {
    benchmarkVersion: BENCHMARK_VERSION,
    kind: "arena",
    suite: "v2-lifecycle",
    runs: 1,
    dryRun: false,
    plugins: [{ label: "none" }, { label: "pi-claude-memory" }],
    cases: fixtures.map(({ id, suite }) => ({ id, suite })),
    traces: [
      { plugin: "none", run: 1, caseId: fixtures[0].id, suite: "v2-lifecycle", infraError: false, response: { error: null } },
      { plugin: "none", run: 1, caseId: fixtures[1].id, suite: "v2-lifecycle", infraError: true, response: { error: "HTTP 503" } },
      { plugin: "pi-claude-memory", run: 1, caseId: fixtures[0].id, suite: "v2-lifecycle", infraError: false, response: { error: "timeout" } },
    ],
  };
  await fs.writeFile(file, JSON.stringify(baseReport));
  const reused = await loadResumeTraces(file, { suite: "v2-lifecycle", runs: 1, labels: ["none", "pi-claude-memory"], fixtures });
  assert.deepEqual([...reused.keys()], [traceKey("none", 1, fixtures[0].id)]);
  await assert.rejects(
    loadResumeTraces(file, { suite: "v2-lifecycle", runs: 2, labels: ["none", "pi-claude-memory"], fixtures }),
    /Resume mismatch/,
  );
  await fs.writeFile(file, JSON.stringify({ ...baseReport, dryRun: true }));
  await assert.rejects(
    loadResumeTraces(file, { suite: "v2-lifecycle", runs: 1, labels: ["none", "pi-claude-memory"], fixtures }),
    /Cannot resume dry-run/,
  );
});
