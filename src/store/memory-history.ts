import fs from "node:fs/promises";
import path from "node:path";
import { git } from "./local-git.js";
import { withMarkdownMutationLock } from "./markdown-mutation-lock.js";
import { checkSkillPathConflicts, cleanupEmptySkillDirs, skillSource, SKILL_ATTACHMENT_DIRS } from "./skill-store.js";
import { TopicStore, atomicWrite, checkSourcePath, optionalFile, optionalStat, writeSourceFile } from "./topic-store.js";

export interface BatchFileWrite { file: string; content: string | null; }
interface JournalEntry { path: string; before: string | null; after: string | null; }
export interface BatchJournal { version: 1; baselineHead: string; commitSubject: string; files: JournalEntry[]; }
interface BatchOptions {
  journalFile: string; subject: string; files: BatchFileWrite[]; expectedHead?: string;
  verify?: () => Promise<void>; signal?: AbortSignal;
}
type SkillBatchOptions = Omit<BatchOptions, "journalFile" | "verify"> & { scopePrefix: string; skillName: string; journalFile?: string };
type Recovery = "none" | "cleaned" | "recovered";
type BatchPolicy = Readonly<{
  label: "Auto-Dream" | "skill";
  allows: (rel: string) => boolean;
  deletes: (rel: string) => boolean;
  skillDir?: string;
}>;

const SCOPES = /^(global|projects\/[a-z0-9-]+)\/(STANDING\.md|dream-cursor\.json|topics\/[a-z0-9-]+\.md)$/;
const TOPIC = /^(global|projects\/[a-z0-9-]+)\/topics\/[a-z0-9-]+\.md$/;
const DREAM_CURSOR = /^(global|projects\/[a-z0-9-]+)\/dream-cursor\.json$/;
const DREAM: BatchPolicy = { label: "Auto-Dream", allows: (f) => TOPIC.test(f) || DREAM_CURSOR.test(f), deletes: (f) => TOPIC.test(f) };
const FORMAT = "pi-memory-history-v1\n";
const LEGACY_EXCLUDE = `/*\n!/global/\n/global/*\n!/global/STANDING.md\n!/global/dream-cursor.json\n!/global/topics/\n/global/topics/*\n!/global/topics/*.md\n!/projects/\n/projects/*\n!/projects/*/\n/projects/*/*\n!/projects/*/STANDING.md\n!/projects/*/dream-cursor.json\n!/projects/*/topics/\n/projects/*/topics/*\n!/projects/*/topics/*.md\n`;
const SKILL_EXCLUDE = ["/global/skills", "/projects/*/skills"].map((prefix) =>
  `!${prefix}/\n${prefix}/*\n!${prefix}/*/\n${prefix}/*/*\n!${prefix}/*/SKILL.md\n` +
  SKILL_ATTACHMENT_DIRS.map((dir) => `!${prefix}/*/${dir}/\n!${prefix}/*/${dir}/**\n${prefix}/*/${dir}/**/.*\n`).join("")
).join("");
const EXCLUDE = LEGACY_EXCLUDE + SKILL_EXCLUDE;
const nulPaths = (data: Buffer) => data.toString("utf8").split("\0").filter(Boolean);
const nulData = (paths: string[]) => Buffer.from(paths.map((f) => `${f}\0`).join(""));

function skillPolicy(scope: string, name: string): BatchPolicy {
  const skillDir = `${scope}/skills/${name}`;
  if (skillSource(`${skillDir}/SKILL.md`)?.dir !== skillDir) throw new Error(`Not an allowed skill batch target: ${skillDir}`);
  const allows = (rel: string) => skillSource(rel)?.dir === skillDir;
  return { label: "skill", skillDir, allows, deletes: allows };
}

function checkBatchPath(policy: BatchPolicy, rel: string, after: string | null, recovery: boolean): void {
  const label = recovery ? `Invalid ${policy.label} recovery journal` : `Not an allowed ${policy.label} batch`;
  const field = policy.skillDir ? "target" : "source";
  if (!policy.allows(rel)) throw new Error(`${label} ${recovery ? "path" : field}: ${rel}`);
  if (after === null && !policy.deletes(rel)) throw new Error(`${label} deletion: ${rel}`);
}

function parseJournal(raw: string, policy: BatchPolicy): BatchJournal {
  const j = JSON.parse(raw) as Partial<BatchJournal> | null;
  const label = `Invalid ${policy.label} recovery journal`;
  if (!j || j.version !== 1 || typeof j.baselineHead !== "string" || !/^[0-9a-f]{40}$/i.test(j.baselineHead)
    || typeof j.commitSubject !== "string" || !j.commitSubject.trim() || !Array.isArray(j.files) || !j.files.length) {
    throw new Error(`${label}.`);
  }
  const seen = new Set<string>();
  for (const e of j.files) {
    if (!e || typeof e.path !== "string" || seen.has(e.path)
      || (e.before !== null && typeof e.before !== "string") || (e.after !== null && typeof e.after !== "string")) {
      throw new Error(`${label} entry.`);
    }
    checkBatchPath(policy, e.path, e.after, true);
    seen.add(e.path);
  }
  if (policy.skillDir) checkSkillPathConflicts(seen);
  return { version: 1, baselineHead: j.baselineHead, commitSubject: j.commitSubject, files: j.files };
}

async function entries(dir: string) {
  const info = await optionalStat(dir);
  if (!info) return [];
  if (!info.isDirectory()) throw new Error(`Not a real memory directory: ${dir}`);
  return fs.readdir(dir, { withFileTypes: true });
}

export class MemoryHistory {
  private readonly gitDir: string;
  private readonly marker: string;
  private readonly skillJournalDir: string;

  constructor(private readonly root: string) {
    this.gitDir = this.abs(".git");
    this.marker = this.abs(".git/pi-memory-history");
    this.skillJournalDir = this.abs("runtime/skill-learn");
  }

  private abs(rel: string): string { return path.join(this.root, rel); }
  private rel(file: string): string { return path.relative(this.root, file).split(path.sep).join("/"); }

  private async locked<T>(fn: () => Promise<T>): Promise<T> {
    await fs.mkdir(this.root, { recursive: true });
    return withMarkdownMutationLock(this.abs(".history-mutation"), fn);
  }

  private run(args: string[], options: { input?: Buffer; accept?: number[] } = {}) {
    return git(["--git-dir", this.gitDir, "--work-tree", this.root, "--literal-pathspecs",
      "-c", `core.hooksPath=${path.join(this.gitDir, "pi-memory-no-hooks")}`, "-c", "core.fsmonitor=false",
      "-c", "core.autocrlf=false", "-c", "commit.gpgSign=false", ...args], { cwd: this.root, isolated: true, ...options });
  }

  async enabled(): Promise<boolean> {
    return Boolean((await optionalStat(this.gitDir))?.isDirectory()) && (await optionalFile(this.marker)) === FORMAT;
  }

  private async requireHistory() {
    if (!await this.enabled()) throw new Error("Memory history is not enabled. Run /memory-history init first.");
  }

  async requireGit() { await git(["--version"], { isolated: true }); }
  private async currentHead(): Promise<string> { return (await this.run(["rev-parse", "--verify", "HEAD"])).stdout.toString("utf8").trim(); }
  async head(): Promise<string | undefined> { return (await this.enabled()) ? this.currentHead() : undefined; }

  private async baselinePaths(): Promise<string[]> {
    const projects = (await entries(this.abs("projects"))).filter((e) => /^[a-z0-9-]+$/.test(e.name));
    const files: string[] = [];
    const walkSkills = async (dir: string, depth: number): Promise<void> => {
      for (const e of await entries(this.abs(dir))) {
        const rel = `${dir}/${e.name}`;
        if (e.isDirectory() && depth < 5 && !e.name.startsWith(".")) await walkSkills(rel, depth + 1);
        if (e.isFile() && skillSource(rel)) files.push(rel);
      }
    };
    for (const scope of ["global", ...projects.map((e) => `projects/${e.name}`)]) {
      for (const dir of [scope, `${scope}/topics`]) for (const e of await entries(this.abs(dir))) {
        const rel = `${dir}/${e.name}`;
        if (!SCOPES.test(rel)) continue;
        if (!e.isFile()) throw new Error(`Not a regular memory file: ${rel}`);
        files.push(rel);
      }
      await walkSkills(`${scope}/skills`, 1);
    }
    return files;
  }

  private async syncExcludeLocked(): Promise<void> {
    const file = this.abs(".git/info/exclude");
    const existing = (await optionalFile(file))?.replaceAll("\r\n", "\n");
    const rules = existing && !existing.endsWith("\n") ? `${existing}\n` : existing;
    if (rules?.includes(SKILL_EXCLUDE)) return;
    // Insert after the old managed rules, leaving user rules at the end with higher precedence.
    const anchor = "!/projects/*/topics/*.md\n", at = rules?.indexOf(anchor) ?? -1;
    const split = at < 0 ? 0 : at + anchor.length;
    await writeSourceFile(file, rules === undefined ? EXCLUDE : rules.slice(0, split) + SKILL_EXCLUDE + rules.slice(split));
  }

  async init(): Promise<void> {
    await this.requireGit();
    await this.locked(async () => {
      if (await this.enabled()) throw new Error("Local memory history is already enabled.");
      if (await optionalStat(this.gitDir)) throw new Error("A .git directory or file already exists. It was not taken over.");
      const files = await this.baselinePaths();
      // Reserve .git ourselves so failure cleanup never removes a pre-existing repository.
      await fs.mkdir(this.gitDir);
      try {
        await git(["init", "--quiet", "--template=", "--object-format=sha1", this.root], { isolated: true });
        await this.run(["config", "--local", "user.name", "Pi Claude Memory"]);
        await this.run(["config", "--local", "user.email", "memory@localhost"]);
        await fs.mkdir(this.abs(".git/info"), { recursive: true });
        await fs.writeFile(this.abs(".git/info/exclude"), EXCLUDE);
        if (files.length) await this.add(files);
        await this.run(["commit", "--quiet", "--allow-empty", "-m", "memory: initial baseline"]);
        await fs.writeFile(this.marker, FORMAT, { flag: "wx" });
      } catch (err) {
        try { await fs.rm(this.gitDir, { recursive: true, force: true }); }
        catch (cleanupErr) {
          throw new AggregateError([err, cleanupErr], `Memory history init failed: ${String(err)}. Could not remove incomplete .git: ${String(cleanupErr)}`);
        }
        throw err;
      }
    });
  }

  private async clean() {
    if ((await this.run(["status", "--porcelain=v1", "-z", "--untracked-files=all"])).stdout.length) {
      throw new Error("Memory history has uncommitted changes. Review them in the local memory repository before writing or undoing. Nothing was changed.");
    }
  }

  cleanHead(): Promise<string> {
    return this.locked(async () => {
      await this.requireHistory();
      await this.syncExcludeLocked();
      await this.clean();
      return this.currentHead();
    });
  }

  private add(files: string[]) { return this.run(["add", "--force", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: nulData(files) }); }
  private commit(files: string[], subject: string) { return this.run(["commit", "--quiet", "--only", "-m", subject, "--pathspec-from-file=-", "--pathspec-file-nul"], { input: nulData(files) }); }

  private async apply(policy: BatchPolicy, files: JournalEntry[], side: "before" | "after"): Promise<void> {
    const removed: string[] = [];
    for (const e of files) {
      await writeSourceFile(this.abs(e.path), e[side]);
      if (e[side] === null && policy.skillDir) removed.push(e.path.slice(policy.skillDir.length + 1));
    }
    if (policy.skillDir && removed.length) await cleanupEmptySkillDirs(this.abs(policy.skillDir), removed);
  }

  private async recoverLocked(file: string, policy: BatchPolicy): Promise<Recovery> {
    const raw = await optionalFile(file);
    if (raw === undefined) return "none";
    await this.requireHistory();
    const journal = parseJournal(raw, policy);
    if (await this.currentHead() !== journal.baselineHead) {
      const { stdout } = await this.run(["log", "--format=%s", `${journal.baselineHead}..HEAD`], { accept: [128] });
      if (!stdout.toString("utf8").split(/\r?\n/).includes(journal.commitSubject)) {
        throw new Error(`Pending ${policy.label} recovery journal does not match current memory HEAD. Review the local memory repository manually.`);
      }
      await this.clean();
      await fs.rm(file, { force: true });
      return "cleaned";
    }
    for (const e of journal.files) {
      await checkSourcePath(this.root, e.path);
      if (e.before === null && (await this.run(["cat-file", "-e", `${journal.baselineHead}:${e.path}`], { accept: [1, 128] })).code === 0) {
        throw new Error(`Refusing to recover ${e.path}: journal claims before=null for a file present in baseline HEAD.`);
      }
      const cur = (await optionalFile(this.abs(e.path))) ?? null;
      if (cur !== e.before && cur !== e.after) throw new Error(`Refusing to recover ${e.path}: unexpected manual edits detected. Review the local memory repository manually.`);
    }
    await this.apply(policy, journal.files, "before");
    const paths = new Set(journal.files.map((e) => e.path));
    const staged = nulPaths((await this.run(["diff", "--cached", "--name-only", "--no-renames", "-z"])).stdout).filter((f) => paths.has(f));
    if (staged.length) await this.run(["reset", "-q", "HEAD", "--", ...staged]);
    await this.clean();
    await fs.rm(file, { force: true });
    return "recovered";
  }

  private async commitTransaction(policy: BatchPolicy, options: BatchOptions): Promise<string> {
    const { journalFile, subject, expectedHead, signal } = options;
    if (!options.files.length) throw new Error("Batch commit requires at least one file.");
    return this.locked(async () => {
      await this.requireHistory();
      if (policy.skillDir) await this.syncExcludeLocked();
      await this.recoverLocked(journalFile, policy);
      await options.verify?.();
      await this.clean();
      const head = await this.currentHead();
      if (expectedHead !== undefined && head !== expectedHead) {
        throw new Error(`Memory history HEAD changed during ${policy.skillDir ? "skill save" : "Dream"}; discarding stale batch.`);
      }
      const seen = new Set<string>(), files: JournalEntry[] = [];
      for (const { file, content } of options.files) {
        const rel = this.rel(file);
        checkBatchPath(policy, rel, content, false);
        if (seen.has(rel)) throw new Error(`Duplicate target in batch commit: ${rel}`);
        seen.add(rel);
        await checkSourcePath(this.root, rel);
        const before = (await optionalFile(this.abs(rel))) ?? null;
        if (content === null && before === null) throw new Error(`Cannot remove missing memory source: ${rel}`);
        files.push({ path: rel, before, after: content });
      }
      if (policy.skillDir) checkSkillPathConflicts(seen);
      if (signal?.aborted) throw Object.assign(new Error("Skill save aborted before writing."), { name: "AbortError" });
      const journal: BatchJournal = { version: 1, baselineHead: head, commitSubject: subject, files };
      await writeSourceFile(journalFile, `${JSON.stringify(journal, null, 2)}\n`);
      if (signal?.aborted) {
        await fs.rm(journalFile, { force: true });
        throw Object.assign(new Error("Skill save aborted before writing."), { name: "AbortError" });
      }
      try {
        await this.apply(policy, files, "after");
        const paths = [...seen];
        await this.add(paths);
        await this.commit(paths, subject);
      } catch (err) {
        const message = `${policy.label} batch commit failed`;
        try { await this.recoverLocked(journalFile, policy); }
        catch (rollbackErr) {
          throw new AggregateError([err, rollbackErr], `${message}: ${String(err)}. Rollback failed: ${String(rollbackErr)}`);
        }
        throw new Error(`${message} and was rolled back: ${String(err)}`, { cause: err });
      }
      await fs.rm(journalFile, { force: true });
      return this.currentHead();
    });
  }

  commitBatch(options: Omit<BatchOptions, "signal"> & { expectedHead: string }): Promise<string> {
    return this.commitTransaction(DREAM, options);
  }

  recoverPendingBatch(file: string): Promise<Recovery> { return this.locked(() => this.recoverLocked(file, DREAM)); }

  async commitSkillBatch(options: SkillBatchOptions): Promise<string> {
    const policy = skillPolicy(options.scopePrefix, options.skillName);
    const scope = options.scopePrefix.replace("/", "__");
    const journalFile = options.journalFile ?? path.join(this.skillJournalDir, `pending__${scope}__${options.skillName}.json`);
    return this.commitTransaction(policy, { ...options, journalFile });
  }

  recoverAllPendingSkillBatches(): Promise<Recovery[]> {
    return this.locked(async () => {
      if (!await this.enabled()) return [];
      await this.syncExcludeLocked();
      const statuses: Recovery[] = [];
      for (const e of await entries(this.skillJournalDir)) {
        const target = /^pending__(global|projects__[a-z0-9-]+)__([a-z0-9]+(?:-[a-z0-9]+)*)\.json$/.exec(e.name);
        if (e.isFile() && target) {
          const policy = skillPolicy(target[1].replace("__", "/"), target[2]);
          statuses.push(await this.recoverLocked(path.join(this.skillJournalDir, e.name), policy));
        }
      }
      return statuses;
    });
  }

  async mutate<T>(file: string, action: string, write: () => Promise<T>): Promise<T> {
    return this.locked(async () => {
      if (!await this.enabled()) return write();
      const rel = this.rel(file);
      if (!SCOPES.test(rel)) throw new Error(`Not a tracked memory source: ${rel}`);
      await checkSourcePath(this.root, rel);
      await this.clean();
      const result = await write();
      try {
        if ((await this.run(["status", "--porcelain=v1", "-z", "--ignored=matching", "--untracked-files=all", "--", rel])).stdout.length) {
          await this.add([rel]);
          await this.commit([rel], `memory: ${action} ${rel}`);
        }
      } catch (err) { throw new Error(`Memory was written but not recorded in history: ${String(err)}`, { cause: err }); }
      return result;
    });
  }

  async list(): Promise<string> {
    await this.requireGit();
    await this.requireHistory();
    return (await this.run(["log", "-10", "--format=%H%x09%aI%x09%s"])).stdout.toString("utf8").trimEnd();
  }

  async undoWithDetails(requested: string) {
    await this.requireGit();
    if (!/^[0-9a-f]{7,40}$/i.test(requested)) throw new Error("Pass the Git SHA from /memory-undo --list.");
    return this.locked(async () => {
      await this.requireHistory();
      await this.syncExcludeLocked();
      await this.clean();
      await this.run(["update-index", "-q", "--refresh"]);
      const target = (await this.run(["rev-parse", "--verify", `${requested}^{commit}`])).stdout.toString().trim();
      if ((await this.run(["merge-base", "--is-ancestor", target, "HEAD"], { accept: [1] })).code) throw new Error("That commit is not in the current memory history.");
      const subject = (await this.run(["show", "-s", "--format=%s", target])).stdout.toString().trim();
      if (subject === "memory: initial baseline" || subject.startsWith("memory: undo ")) throw new Error("The baseline and previous undo commits cannot be undone.");
      const undoSubject = `memory: undo ${target}`;
      if ((await this.run(["log", "-1", "--format=%s", "--fixed-strings", `--grep=${undoSubject}`])).stdout.toString().trim() === undoSubject) {
        throw new Error("That commit has already been undone.");
      }
      const parent = `${target}^`;
      const files = nulPaths((await this.run(["diff", "--name-only", "--no-renames", "-z", parent, target])).stdout).filter((f) => !DREAM_CURSOR.test(f));
      if (!files.length) throw new Error("There is nothing to undo; Dream cursors are intentionally not rewound.");
      const topicScopes = new Set<string>(), skillDirs = new Map<string, string[]>();
      for (const f of files) {
        const scope = SCOPES.exec(f), skill = skillSource(f);
        if (!scope && !skill) throw new Error("That commit changes files outside the memory allowlist.");
        await checkSourcePath(this.root, f);
        if (skill) {
          const touched = skillDirs.get(skill.dir) ?? [];
          touched.push(skill.file);
          skillDirs.set(skill.dir, touched);
        } else if (scope && TOPIC.test(f)) topicScopes.add(scope[1]);
      }
      const { stdout: patch } = await this.run(["diff", "--binary", "--no-ext-diff", "--no-textconv", "--no-renames", target, parent, "--", ...files]);
      try { await this.run(["apply", "--check", "--index", "--whitespace=nowarn"], { input: patch }); }
      catch (err) { throw new Error(`Undo conflicts with later changes; nothing was changed. ${String(err)}`, { cause: err }); }
      await this.run(["apply", "--index", "--whitespace=nowarn"], { input: patch });
      try { await this.commit(files, undoSubject); }
      catch (err) { throw new Error(`Memory was written but not recorded in history: ${String(err)}`, { cause: err }); }
      for (const scope of topicScopes) await new TopicStore(this.abs(scope)).index();
      for (const [dir, attachments] of skillDirs) await cleanupEmptySkillDirs(this.abs(dir), attachments);
      return { target, files, touchedSkills: skillDirs.size > 0 };
    });
  }

  async undo(requested: string): Promise<string> { return (await this.undoWithDetails(requested)).target; }
}
