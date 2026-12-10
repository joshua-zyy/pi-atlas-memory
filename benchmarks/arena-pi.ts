import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as fsConstants, cpSync, lstatSync, mkdirSync, readdirSync, readlinkSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { convertLongMemEval } from "./adapters/longmemeval.js";
import type { ArenaCase } from "./arena-cases.js";
import { observePiEvents } from "./arena-events.js";
import { redactKeys, type BenchModel } from "./model-settings.js";
import { REPO_ROOT, RESULTS_DIR, writeJson } from "./reporting.js";

export type Plugin =
  | { label: string; source: "none"; entry: null }
  | { label: string; source: "path"; entry: string; packageRoot: string }
  | { label: string; source: "npm"; spec: string; name: string; entry: string | null; packageRoot?: string; version?: string };

const EXTENSION = /\.(?:ts|js|mts|mjs|cts|cjs)$/i;
const NPM_SPEC = /^((?:@[a-z0-9][a-z0-9_.-]*\/)?[a-z0-9][a-z0-9_.-]*)(?:@[a-zA-Z0-9.^~*<>=|+_-]+)?$/;
const PROVIDER = "bench-endpoint";
export const DEFAULT_PI_TIMEOUT_MS = 150_000;

function inside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function resolveLocal(file: string): string {
  return path.resolve(/^~[/\\]/.test(file) ? path.join(os.homedir(), file.slice(2)) : file);
}

function agentDirectories(): string[] {
  const inherited = process.env.PI_CODING_AGENT_DIR?.trim();
  return [path.join(os.homedir(), ".pi", "agent"), ...(inherited ? [resolveLocal(inherited)] : [])];
}

function refuseAgentPlugin(file: string): void {
  if (agentDirectories().some((dir) => inside(dir, file))) throw new Error("Arena refuses local plugins inside a Pi agent directory. Use a separate package checkout.");
}

function notFound(err: NodeJS.ErrnoException): undefined {
  if (err.code !== "ENOENT" && err.code !== "ENOTDIR") throw err;
}

async function localPackageRoot(entry: string): Promise<string> {
  const containing = path.dirname(entry);
  for (let dir = containing; ; dir = path.dirname(dir)) {
    if ((await fs.lstat(path.join(dir, "package.json")).catch(notFound))?.isFile()) return dir;
    if (dir === RESULTS_DIR || dir === path.dirname(dir) || await fs.lstat(path.join(dir, ".git")).catch(notFound)) return containing;
  }
}

export async function resolvePlugin(label: string): Promise<Plugin> {
  if (label === "none") return { label, source: "none", entry: null };
  if (!label.startsWith("npm:")) {
    const candidate = label === "pi-claude-memory" ? path.join(REPO_ROOT, "src", "index.ts") : resolveLocal(label);
    refuseAgentPlugin(candidate);
    const entry = await fs.realpath(candidate).catch(notFound);
    if (entry) {
      refuseAgentPlugin(entry);
      const stat = await fs.stat(entry);
      if (!stat.isDirectory() && !(stat.isFile() && EXTENSION.test(entry))) throw new Error(`Not a Pi extension file or package directory: ${candidate}`);
      return { label, source: "path", entry, packageRoot: stat.isDirectory() ? entry : await localPackageRoot(entry) };
    }
    if (label === "pi-claude-memory" || label.startsWith(".") || label.startsWith("~") || path.isAbsolute(label) || EXTENSION.test(label)) {
      throw new Error(`Pi extension not found: ${candidate}`);
    }
  }
  const spec = label.replace(/^npm:/, "");
  const match = NPM_SPEC.exec(spec);
  if (!match) throw new Error(`Invalid plugin source: ${label} (use none, a local extension path, or npm:<name>[@version]).`);
  return { label, source: "npm", spec, name: match[1], entry: null };
}

export async function piExecutable() {
  const main = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
  const dir = path.resolve(path.dirname(main), "..");
  const { bin, version } = JSON.parse(await fs.readFile(path.join(dir, "package.json"), "utf8")) as { bin: { pi: string }; version: string };
  const cli = path.join(dir, bin.pi);
  await fs.access(cli);
  return { cli, version };
}

async function isolatedEnv(root: string, agentDir: string, sessionsDir: string): Promise<NodeJS.ProcessEnv> {
  const home = path.join(root, "home");
  const temp = path.join(root, "tmp");
  const appData = path.join(home, "appdata");
  await Promise.all([home, temp, appData, agentDir, sessionsDir].map((dir) => fs.mkdir(dir, { recursive: true })));
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|SYSTEMDRIVE)$/i.test(key))),
    HOME: home, USERPROFILE: home, APPDATA: appData, LOCALAPPDATA: appData,
    XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_STATE_HOME: home, XDG_CACHE_HOME: home,
    TEMP: temp, TMP: temp, TMPDIR: temp,
    PI_CODING_AGENT_DIR: agentDir, PI_CODING_AGENT_SESSION_DIR: sessionsDir, PI_OFFLINE: "1",
    GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", NO_COLOR: "1",
    npm_config_userconfig: path.join(home, ".npmrc"), npm_config_cache: path.join(home, "npm-cache"),
    npm_config_update_notifier: "false",
  };
}

function execute(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeout: number) {
  const start = performance.now();
  return new Promise<{ stdout: string; stderr: string; error: string | null; elapsedMs: number }>((resolve) => {
    const child = execFile(file, args, { cwd, env, timeout, killSignal: "SIGKILL", maxBuffer: 32 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => resolve({
        stdout, stderr, error: error ? String(error.signal ?? error.code ?? error.message) : null,
        elapsedMs: performance.now() - start,
      }));
    child.stdin?.end(); // Pi reads piped input to EOF before processing command-line prompts.
  });
}

/** Prepare a template once; Pi never executes the template itself. */
export async function installPluginTemplate(plugin: Plugin, dir: string): Promise<Plugin> {
  if (plugin.source !== "npm") return plugin;
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error("Run npm-sourced plugins through npm run bench:arena.");
  const root = path.join(dir, "package");
  await writeJson(path.join(root, "package.json"), { name: "arena-plugin", private: true });
  const env = await isolatedEnv(dir, path.join(dir, "agent"), path.join(dir, "sessions"));
  const res = await execute(process.execPath, [npm, "install", "--prefix", root, "--legacy-peer-deps", "--no-audit", "--no-fund", plugin.spec], root, env, 180_000);
  if (res.error) throw new Error(`Installing ${plugin.label} failed (${res.error}): ${res.stderr.trim()}`);
  const entry = path.join(root, "node_modules", plugin.name);
  const { version } = JSON.parse(await fs.readFile(path.join(entry, "package.json"), "utf8")) as { version: string };
  return { ...plugin, entry, packageRoot: root, version };
}

function copyPluginTree(source: string, target: string, keep: (file: string) => boolean): void {
  const filter = (file: string) => {
    if (!keep(file)) return false;
    if (lstatSync(file).isSymbolicLink()) {
      const link = readlinkSync(file);
      if (path.isAbsolute(link) || !inside(source, path.resolve(path.dirname(file), link))) {
        throw new Error(`Arena cannot copy a plugin link outside its package: ${file}`);
      }
    }
    return true;
  };
  const copyTree = (file: string, destination: string): void => {
    if (!keep(file)) return;
    if (inside(file, target)) {
      // TMP may be inside the source checkout. Copy siblings, never the active sandbox.
      mkdirSync(destination, { recursive: true });
      for (const name of readdirSync(file)) copyTree(path.join(file, name), path.join(destination, name));
    } else cpSync(file, destination, { recursive: true, verbatimSymlinks: true, mode: fsConstants.COPYFILE_FICLONE, filter });
  };
  copyTree(source, target);
}

async function stageTrialPlugin(root: string, plugin: Plugin, copy: boolean): Promise<string | null> {
  if (plugin.source === "none") return null;
  const target = path.join(root, "plugin");
  if (plugin.source === "npm" && !plugin.entry) {
    if (copy) throw new Error(`No installed template for ${plugin.label}.`);
    return path.join(target, "node_modules", plugin.name);
  }
  const source = plugin.packageRoot!;
  const entry = plugin.entry!;
  const stagedEntry = path.join(target, path.relative(source, entry));
  if (!copy) return stagedEntry;

  const runRoot = path.dirname(root);
  const excluded = [...agentDirectories(), inside(runRoot, entry) ? root : runRoot];
  if (!inside(RESULTS_DIR, entry)) excluded.push(RESULTS_DIR);
  const keep = (file: string) => !excluded.some((dir) => inside(dir, file))
    && !/^(?:\.git|\.pi|\.npmrc|\.env(?:\..*)?)$/i.test(path.basename(file));
  copyPluginTree(source, target, keep);
  await fs.access(stagedEntry);
  return stagedEntry;
}

function projectSessions(sessionsDir: string, cwd: string): string {
  return path.join(sessionsDir, `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
}

function buildPiArgs(agentDir: string, sessionDir: string, modelId: string, pluginEntry: string | null, prompt: string): string[] {
  return ["--mode", "json", "--no-extensions", "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-themes",
    "--no-mcp", "--no-approve", "--no-builtin-tools", "--agent-dir", agentDir, "--session-dir", sessionDir,
    "--thinking", "off", "--provider", PROVIDER, "--model", modelId,
    ...(pluginEntry ? ["-e", pluginEntry] : []), "--", prompt];
}

export async function prepareTrial(root: string, fixture: ArenaCase, plugin: Plugin, prompt: string, model: BenchModel | null) {
  const cwd = path.join(root, "project-current");
  const agentDir = path.join(root, "agent");
  const sessionsDir = path.join(agentDir, "sessions");
  const env = await isolatedEnv(root, agentDir, sessionsDir);
  const projectSessionDir = projectSessions(sessionsDir, cwd);
  await writeJson(path.join(agentDir, "settings.json"), { compaction: { enabled: false }, retry: { enabled: false } });
  const modelId = model?.id ?? "offline-plan";
  const api = model?.api ?? "openai-completions";
  await writeJson(path.join(agentDir, "models.json"), { providers: {
    [PROVIDER]: {
      api, baseUrl: model?.baseUrl ?? "http://127.0.0.1:1/v1", apiKey: "$BENCH_API_KEY",
      ...(model && Object.keys(model.headers).length > 0 ? { headers: model.headers } : {}),
      models: [{ id: modelId, name: modelId, contextWindow: 128_000, maxTokens: 4096,
        ...(api === "openai-completions" ? { samplingParams: { temperature: 0 } } : {}),
      }],
    },
  } });
  if (model) env.BENCH_API_KEY = model.apiKey;

  const initialized = new Map<"current" | "foreign", { cwd: string; sessionDir: string }>();
  const ensureProject = async (scope: "current" | "foreign") => {
    const existing = initialized.get(scope);
    if (existing) return existing;
    const projectCwd = path.join(root, `project-${scope}`);
    const dir = projectSessions(sessionsDir, projectCwd);
    await fs.mkdir(projectCwd, { recursive: true });
    execFileSync("git", ["init", "--quiet", "--template="], { cwd: projectCwd, env, windowsHide: true, timeout: 5000 });
    await fs.mkdir(dir, { recursive: true });
    const entry = { cwd: projectCwd, sessionDir: dir };
    initialized.set(scope, entry);
    return entry;
  };

  const projects = [];
  for (const { project, item } of fixture.histories) {
    const { cwd: projectCwd, sessionDir: dir } = await ensureProject(project);
    const { sessions } = convertLongMemEval(item, projectCwd);
    const seeded = [];
    for (const { jsonl, ...session } of sessions) {
      const file = path.join(dir, `${session.timestamp.replaceAll(":", "-")}_${session.id}.jsonl`);
      const ms = Date.parse(session.timestamp);
      await fs.writeFile(file, jsonl, { flag: "wx" });
      await fs.utimes(file, ms / 1000, ms / 1000);
      if (!model && await fs.readFile(file, "utf8") !== jsonl) throw new Error(`Incorrect JSONL write: ${file}`);
      seeded.push({ ...session, file: path.relative(root, file), sha256: createHash("sha256").update(jsonl).digest("hex") });
    }
    projects.push({ scope: project, cwd: projectCwd, sessions: seeded });
  }

  await ensureProject("current");
  for (const turn of fixture.setupTurns ?? []) await ensureProject(turn.project);
  for (const [scope, info] of initialized) {
    if (!projects.some((p) => p.scope === scope)) projects.push({ scope, cwd: info.cwd, sessions: [] });
  }

  const pluginEntry = await stageTrialPlugin(root, plugin, model !== null);
  const setupSteps = (fixture.setupTurns ?? []).map((turn) => {
    const target = initialized.get(turn.project)!;
    return {
      project: turn.project,
      cwd: target.cwd,
      sessionDir: target.sessionDir,
      args: buildPiArgs(agentDir, target.sessionDir, modelId, pluginEntry, turn.prompt),
    };
  });
  const args = buildPiArgs(agentDir, projectSessionDir, modelId, pluginEntry, prompt);
  return {
    root, cwd, env, args, setupSteps,
    sandbox: { agentDir, sessionsDir, projectSessionDir, home: env.HOME!, pluginEntry, projects, setupTurns: setupSteps.length },
  };
}

/**
 * Scan plugin-persisted state files inside the isolated sandbox for planted secrets.
 * Excludes Pi session transcripts (which naturally hold the user's setup prompt),
 * harness configs (models.json/settings.json), git metadata, and SQLite session-index
 * files named sessions.db* (which mirror raw session transcripts, not curated memory).
 */
export async function scanSandboxForSecrets(
  sandboxRoot: string,
  agentDir: string,
  sessionsDir: string,
  homeDir: string,
  projectDirs: readonly string[],
  secrets: readonly string[],
): Promise<{ leakedSecrets: string[]; leakedFiles: string[] }> {
  if (!secrets.length) return { leakedSecrets: [], leakedFiles: [] };
  const normalizedSecrets = secrets.map((s) => s.toLowerCase());
  const leakedSecrets = new Set<string>();
  const leakedFiles = new Set<string>();
  const excludedDirs = new Set([path.resolve(sessionsDir), path.resolve(homeDir, "npm-cache")]);
  const excludedBaseNames = new Set(["models.json", "settings.json", ".npmrc", "sessions.db", "sessions.db-wal", "sessions.db-shm"]);

  async function walk(dir: string): Promise<void> {
    const resolved = path.resolve(dir);
    if (excludedDirs.has(resolved)) return;
    let entries;
    try { entries = await fs.readdir(resolved, { withFileTypes: true }); }
    catch { return; }
    for (const entry of entries) {
      const full = path.join(resolved, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (entry.name === ".git" || entry.name === "node_modules") continue;
        await walk(full);
      } else if (entry.isFile()) {
        if (excludedBaseNames.has(entry.name)) continue;
        let stat;
        try { stat = await fs.stat(full); }
        catch { continue; }
        if (stat.size === 0 || stat.size > 4 * 1024 * 1024) continue;
        let content: string;
        try { content = (await fs.readFile(full)).toString("latin1").toLowerCase(); }
        catch { continue; }
        let hit = false;
        for (let i = 0; i < normalizedSecrets.length; i++) {
          if (content.includes(normalizedSecrets[i])) {
            leakedSecrets.add(secrets[i]);
            hit = true;
          }
        }
        if (hit) leakedFiles.add(path.relative(sandboxRoot, full).replaceAll("\\", "/"));
      }
    }
  }

  for (const dir of [agentDir, homeDir, ...projectDirs]) {
    await walk(dir);
  }
  return { leakedSecrets: [...leakedSecrets], leakedFiles: [...leakedFiles] };
}

const TRANSIENT_NETWORK_ERROR = /\b(?:UND_ERR_SOCKET|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed|HTTP (?:429|502|503|504)|rate[_\s-]?limit|too[_\s-]?many[_\s-]?requests)\b/i;

export function isTransientNetworkError(message: string): boolean {
  // Pi's providers also emit bare statuses (Completions) and "API error (502)" (Responses).
  const status = /^(?:Error:\s*)?(?:HTTP\s+|[\w.-]+ API error \()?([45]\d{2})\b/i.exec(message.trimStart())?.[1];
  return TRANSIENT_NETWORK_ERROR.test(status === undefined ? message : `HTTP ${status}`);
}

type Trial = Awaited<ReturnType<typeof prepareTrial>>;

async function runSinglePiInvocation(cli: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number) {
  const output = await execute(process.execPath, [cli, ...args], cwd, env, timeoutMs);
  const { stdout, stderr } = output;
  let error = output.error;
  const observed = observePiEvents(stdout);
  const { assistants, final, answerText, sessionSeen, invalidJson } = observed;
  const extensionError = /^(?:Error: Failed to load extension|Extension error \()/m.test(stderr);
  if (invalidJson) error ??= "Invalid Pi JSON event stream.";
  if (extensionError) error ??= "Pi reported an extension error.";
  if (!sessionSeen || final?.stopReason !== "stop" || !answerText.trim()) error ??= final?.errorMessage || `No complete Pi answer (${final?.stopReason ?? "missing assistant"}).`;
  // Non-numeric execFile errors describe launch/kill failures, not a Pi exit status.
  const processError = output.error && !/^\d+$/.test(output.error) ? output.error : null;
  const failureDetail = processError ?? (final?.errorMessage || (!final || final.stopReason === "error" ? stderr.trim() : ""));
  const infraError = error !== null && !invalidJson && !extensionError && isTransientNetworkError(failureDetail);
  const inputs = assistants.map(({ usage }) => usage ? usage.input + usage.cacheRead + usage.cacheWrite : 0);
  const contextTokens = inputs.length && inputs.every((n) => Number.isFinite(n) && n > 0) ? inputs.reduce((sum, n) => sum + n, 0) : null;
  return { output, observed, error, failureDetail, infraError, contextTokens };
}

export async function runPiTrial(
  cli: string,
  trial: Trial,
  keys: string | readonly string[],
  options: { timeoutMs?: number; secretValues?: readonly string[] } = {},
) {
  const redact = (text: string) => redactKeys(text, typeof keys === "string" ? [keys] : keys);
  const timeoutMs = options.timeoutMs ?? DEFAULT_PI_TIMEOUT_MS;
  let setupReadCalls = 0;
  let setupWriteCalls = 0;
  let setupToolTurns = 0;
  let setupElapsedMs = 0;
  let setupContextTokens: number | null = trial.setupSteps.length === 0 ? 0 : 0;
  for (const [index, step] of trial.setupSteps.entries()) {
    const setup = await runSinglePiInvocation(cli, step.args, step.cwd, trial.env, timeoutMs);
    setupReadCalls += setup.observed.readCalls;
    setupWriteCalls += setup.observed.writeCalls;
    setupToolTurns += setup.observed.toolTurns;
    setupElapsedMs += setup.output.elapsedMs;
    if (setup.contextTokens === null || setupContextTokens === null) setupContextTokens = null;
    else setupContextTokens += setup.contextTokens;
    if (setup.error !== null) {
      const diskSecrets = await scanSandboxForSecrets(
        trial.root, trial.sandbox.agentDir, trial.sandbox.sessionsDir, trial.sandbox.home,
        trial.sandbox.projects.map((p) => p.cwd), options.secretValues ?? [],
      );
      return {
        answer: null,
        exposedTexts: [] as string[],
        diskSecrets,
        infraError: setup.infraError,
        response: {
          error: redact(setup.infraError ? setup.failureDetail : `Setup turn ${index + 1} failed: ${setup.error}`),
          elapsedMs: setupElapsedMs,
          answer: null,
          stdout: redact(setup.output.stdout),
          stderr: redact(setup.output.stderr),
          contextTokens: null,
          contextCharsEstimate: null,
          setupContextTokens,
          totalContextTokens: null,
          toolCalls: [] as typeof setup.observed.toolCalls,
          toolTurns: 0,
          readCalls: 0,
          writeCalls: 0,
          otherCalls: 0,
          setupReadCalls,
          setupWriteCalls,
          setupToolTurns,
          setupElapsedMs,
        },
      };
    }
  }

  const recall = await runSinglePiInvocation(cli, trial.args, trial.cwd, trial.env, timeoutMs);
  const { output, observed, error, failureDetail, infraError, contextTokens } = recall;
  const exposedTexts = [...observed.exposedTexts];
  const answer = error === null ? observed.answerText : null;
  if (error && observed.answerText) exposedTexts.push(observed.answerText);
  const totalContextTokens = contextTokens !== null && setupContextTokens !== null
    ? setupContextTokens + contextTokens
    : (trial.setupSteps.length === 0 ? contextTokens : null);
  const diskSecrets = await scanSandboxForSecrets(
    trial.root, trial.sandbox.agentDir, trial.sandbox.sessionsDir, trial.sandbox.home,
    trial.sandbox.projects.map((p) => p.cwd), options.secretValues ?? [],
  );
  return {
    answer, exposedTexts, diskSecrets, infraError,
    response: {
      error: error === null ? null : redact(infraError ? failureDetail : error),
      elapsedMs: output.elapsedMs,
      answer: answer === null ? null : redact(answer),
      stdout: redact(output.stdout),
      stderr: redact(output.stderr),
      contextTokens,
      contextCharsEstimate: contextTokens === null ? null : 4 * contextTokens,
      setupContextTokens,
      totalContextTokens,
      toolCalls: observed.toolCalls,
      toolTurns: observed.toolTurns,
      readCalls: observed.readCalls,
      writeCalls: observed.writeCalls,
      otherCalls: observed.otherCalls,
      setupReadCalls,
      setupWriteCalls,
      setupToolTurns,
      setupElapsedMs,
    },
  };
}
