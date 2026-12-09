import fs from "node:fs/promises";
import path from "node:path";
import { git } from "./local-git.js";
import { withMarkdownMutationLock } from "./markdown-mutation-lock.js";
import { TopicStore, atomicWrite, optionalFile } from "./topic-store.js";

export interface BatchFileWrite { file: string; content: string | null; }
export interface BatchJournalFile { path: string; before: string | null; after: string | null; }
export interface BatchJournal { version: 1; baselineHead: string; commitSubject: string; files: BatchJournalFile[]; }
export interface CommitBatchOptions { expectedHead: string; journalFile: string; subject: string; files: BatchFileWrite[]; verify?: () => Promise<void>; }
export type BatchRecoveryStatus = "none" | "cleaned" | "recovered";

const SCOPES = /^(global|projects\/[a-z0-9-]+)\/(STANDING\.md|dream-cursor\.json|topics\/[a-z0-9-]+\.md)$/;
const DELETABLE_TOPIC = /^(global|projects\/[a-z0-9-]+)\/topics\/[a-z0-9-]+\.md$/;
const isBatchSource = (file: string) => SCOPES.test(file) && !file.endsWith("/STANDING.md");
const isDeletableBatchSource = (file: string) => DELETABLE_TOPIC.test(file);
const EXCLUDE = `/*\n!/global/\n/global/*\n!/global/STANDING.md\n!/global/dream-cursor.json\n!/global/topics/\n/global/topics/*\n!/global/topics/*.md\n!/projects/\n/projects/*\n!/projects/*/\n/projects/*/*\n!/projects/*/STANDING.md\n!/projects/*/dream-cursor.json\n!/projects/*/topics/\n/projects/*/topics/*\n!/projects/*/topics/*.md\n`;
const nulPaths = (data: Buffer) => data.toString("utf8").split("\0").filter(Boolean);
const nulData = (paths: string[]) => Buffer.from(paths.map((f) => `${f}\0`).join(""));
const FORMAT = "pi-memory-history-v1\n";

async function stat(file: string) {
  try { return await fs.lstat(file); }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
}

async function entries(dir: string) {
  const info = await stat(dir);
  if (!info) return [];
  if (!info.isDirectory()) throw new Error(`Not a real memory directory: ${dir}`);
  return fs.readdir(dir, { withFileTypes: true });
}

export class MemoryHistory {
  private readonly gitDir: string;
  private readonly marker: string;

  constructor(private readonly root: string) {
    this.gitDir = path.join(root, ".git");
    this.marker = path.join(this.gitDir, "pi-memory-history");
  }

  private async locked<T>(fn: () => Promise<T>): Promise<T> {
    await fs.mkdir(this.root, { recursive: true });
    return withMarkdownMutationLock(path.join(this.root, ".history-mutation"), fn);
  }

  private run(args: string[], options: { input?: Buffer; accept?: number[] } = {}) {
    return git(["--git-dir", this.gitDir, "--work-tree", this.root, "--literal-pathspecs",
      "-c", `core.hooksPath=${path.join(this.gitDir, "pi-memory-no-hooks")}`, "-c", "core.fsmonitor=false",
      "-c", "core.autocrlf=false", "-c", "commit.gpgSign=false", ...args], { cwd: this.root, isolated: true, ...options });
  }

  async enabled(): Promise<boolean> {
    return Boolean((await stat(this.gitDir))?.isDirectory()) && (await optionalFile(this.marker)) === FORMAT;
  }

  private async requireHistory() {
    if (!await this.enabled()) throw new Error("Memory history is not enabled. Run /memory-history init first.");
  }

  private async checkSourcePath(file: string) {
    const parts = file.split("/");
    let cur = this.root;
    for (const [i, part] of parts.entries()) {
      cur = path.join(cur, part);
      const info = await stat(cur);
      if (!info) return;
      if (i === parts.length - 1 ? !info.isFile() : !info.isDirectory()) throw new Error(`Not a regular memory source: ${file}`);
    }
  }

  async requireGit() { await git(["--version"], { isolated: true }); }
  private async currentHead(): Promise<string> { return (await this.run(["rev-parse", "--verify", "HEAD"])).stdout.toString("utf8").trim(); }
  async head(): Promise<string | undefined> { return (await this.enabled()) ? this.currentHead() : undefined; }

  private async baselinePaths(): Promise<string[]> {
    const projects = (await entries(path.join(this.root, "projects"))).filter((e) => /^[a-z0-9-]+$/.test(e.name));
    const files: string[] = [];
    for (const scope of ["global", ...projects.map((e) => `projects/${e.name}`)]) {
      const dir = path.join(this.root, scope);
      for (const e of await entries(dir)) {
        if (e.name !== "STANDING.md" && e.name !== "dream-cursor.json") continue;
        if (!e.isFile()) throw new Error(`Not a regular memory file: ${scope}/${e.name}`);
        files.push(`${scope}/${e.name}`);
      }
      for (const e of await entries(path.join(dir, "topics"))) {
        const file = `${scope}/topics/${e.name}`;
        if (!SCOPES.test(file)) continue;
        if (!e.isFile()) throw new Error(`Not a regular memory file: ${file}`);
        files.push(file);
      }
    }
    return files;
  }

  async init(): Promise<void> {
    await this.requireGit();
    await this.locked(async () => {
      if (await this.enabled()) throw new Error("Local memory history is already enabled.");
      if (await stat(this.gitDir)) throw new Error("A .git directory or file already exists. It was not taken over.");
      const files = await this.baselinePaths();
      // Reserve .git ourselves so failure cleanup never removes a pre-existing repository.
      await fs.mkdir(this.gitDir);
      try {
        await git(["init", "--quiet", "--template=", "--object-format=sha1", this.root], { isolated: true });
        await this.run(["config", "--local", "user.name", "Pi Claude Memory"]);
        await this.run(["config", "--local", "user.email", "memory@localhost"]);
        await fs.mkdir(path.join(this.gitDir, "info"), { recursive: true });
        await fs.writeFile(path.join(this.gitDir, "info", "exclude"), EXCLUDE);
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
      await this.clean();
      return this.currentHead();
    });
  }

  private add(files: string[]) { return this.run(["add", "--force", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: nulData(files) }); }
  private commit(files: string[], subject: string) { return this.run(["commit", "--quiet", "--only", "-m", subject, "--pathspec-from-file=-", "--pathspec-file-nul"], { input: nulData(files) }); }

  private parseJournal(raw: string): BatchJournal {
    const j = JSON.parse(raw) as Record<string, unknown>;
    if (!j || typeof j !== "object" || j.version !== 1 || typeof j.baselineHead !== "string" || !/^[0-9a-f]{40}$/i.test(j.baselineHead)
      || typeof j.commitSubject !== "string" || !j.commitSubject.trim() || !Array.isArray(j.files) || !j.files.length) {
      throw new Error("Invalid Auto-Dream recovery journal.");
    }
    const seen = new Set<string>();
    const files = j.files.map((item): BatchJournalFile => {
      const e = item as Record<string, unknown>;
      if (!e || typeof e !== "object" || typeof e.path !== "string" || seen.has(e.path)
        || (e.before !== null && typeof e.before !== "string")
        || (e.after !== null && typeof e.after !== "string")) {
        throw new Error("Invalid Auto-Dream recovery journal entry.");
      }
      if (!isBatchSource(e.path)) throw new Error(`Invalid Auto-Dream recovery journal path: ${e.path}`);
      if (e.after === null && !isDeletableBatchSource(e.path)) throw new Error(`Invalid Auto-Dream recovery journal deletion: ${e.path}`);
      seen.add(e.path);
      return { path: e.path, before: e.before, after: e.after };
    });
    return { version: 1, baselineHead: j.baselineHead, commitSubject: j.commitSubject, files };
  }

  private async recoverPendingBatchLocked(journalFile: string): Promise<BatchRecoveryStatus> {
    const raw = await optionalFile(journalFile);
    if (raw === undefined) return "none";
    await this.requireHistory();
    const journal = this.parseJournal(raw);
    if (await this.currentHead() !== journal.baselineHead) {
      const subjects = (await this.run(["log", "--format=%s", `${journal.baselineHead}..HEAD`], { accept: [128] })).stdout.toString("utf8").split(/\r?\n/).filter(Boolean);
      if (!subjects.includes(journal.commitSubject)) throw new Error("Pending Auto-Dream recovery journal does not match current memory HEAD. Review the local memory repository manually.");
      await this.clean();
      await fs.rm(journalFile, { force: true });
      return "cleaned";
    }
    for (const e of journal.files) {
      await this.checkSourcePath(e.path);
      if (e.before === null) {
        const inBaseline = (await this.run(["cat-file", "-e", `${journal.baselineHead}:${e.path}`], { accept: [1, 128] })).code === 0;
        if (inBaseline) throw new Error(`Refusing to recover ${e.path}: journal claims before=null for a file present in baseline HEAD.`);
      }
      const cur = (await optionalFile(path.join(this.root, ...e.path.split("/")))) ?? null;
      if (cur !== e.before && cur !== e.after) throw new Error(`Refusing to recover ${e.path}: unexpected manual edits detected. Review the local memory repository manually.`);
    }
    for (const e of journal.files) {
      const abs = path.join(this.root, ...e.path.split("/"));
      if (e.before === null) await fs.rm(abs, { force: true });
      else { await fs.mkdir(path.dirname(abs), { recursive: true }); await atomicWrite(abs, e.before); }
    }
    const relSet = new Set(journal.files.map((e) => e.path));
    const staged = nulPaths((await this.run(["diff", "--cached", "--name-only", "-z"])).stdout).filter((f) => relSet.has(f));
    if (staged.length) await this.run(["reset", "-q", "HEAD", "--", ...staged]);
    await this.clean();
    await fs.rm(journalFile, { force: true });
    return "recovered";
  }

  recoverPendingBatch(journalFile: string): Promise<BatchRecoveryStatus> {
    return this.locked(() => this.recoverPendingBatchLocked(journalFile));
  }

  async commitBatch(options: CommitBatchOptions): Promise<string> {
    if (!options.files.length) throw new Error("Batch commit requires at least one file.");
    return this.locked(async () => {
      await this.requireHistory();
      await this.recoverPendingBatchLocked(options.journalFile);
      await options.verify?.();
      await this.clean();
      const head = await this.currentHead();
      if (head !== options.expectedHead) throw new Error("Memory history HEAD changed during Dream; discarding stale batch.");

      const seen = new Set<string>();
      const planned: { abs: string; rel: string; content: string | null; before: string | null }[] = [];
      for (const item of options.files) {
        const rel = path.relative(this.root, item.file).split(path.sep).join("/");
        if (!isBatchSource(rel)) throw new Error(`Not an allowed Auto-Dream batch source: ${rel}`);
        if (item.content === null && !isDeletableBatchSource(rel)) throw new Error(`Not an allowed Auto-Dream batch deletion: ${rel}`);
        if (seen.has(rel)) throw new Error(`Duplicate target in batch commit: ${rel}`);
        seen.add(rel);
        await this.checkSourcePath(rel);
        const abs = path.join(this.root, ...rel.split("/"));
        const before = (await optionalFile(abs)) ?? null;
        if (item.content === null && before === null) throw new Error(`Cannot remove missing memory source: ${rel}`);
        planned.push({ abs, rel, content: item.content, before });
      }
      const journal: BatchJournal = { version: 1, baselineHead: head, commitSubject: options.subject, files: planned.map(({ rel, before, content }) => ({ path: rel, before, after: content })) };
      await fs.mkdir(path.dirname(options.journalFile), { recursive: true });
      await atomicWrite(options.journalFile, `${JSON.stringify(journal, null, 2)}\n`);
      const relPaths = planned.map((p) => p.rel);
      try {
        for (const p of planned) {
          if (p.content === null) await fs.rm(p.abs, { force: true });
          else { await fs.mkdir(path.dirname(p.abs), { recursive: true }); await atomicWrite(p.abs, p.content); }
        }
        await this.add(relPaths);
        await this.commit(relPaths, options.subject);
      } catch (err) {
        try { await this.recoverPendingBatchLocked(options.journalFile); }
        catch (rollbackErr) {
          throw new AggregateError([err, rollbackErr], `Auto-Dream batch commit failed: ${String(err)}. Rollback failed: ${String(rollbackErr)}`);
        }
        throw new Error(`Auto-Dream batch commit failed and was rolled back: ${String(err)}`, { cause: err });
      }
      await fs.rm(options.journalFile, { force: true });
      return this.currentHead();
    });
  }

  async mutate<T>(file: string, action: string, write: () => Promise<T>): Promise<T> {
    return this.locked(async () => {
      if (!await this.enabled()) return write();
      const rel = path.relative(this.root, file).split(path.sep).join("/");
      if (!SCOPES.test(rel)) throw new Error(`Not a tracked memory source: ${rel}`);
      await this.checkSourcePath(rel);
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

  async undo(requested: string): Promise<string> {
    await this.requireGit();
    if (!/^[0-9a-f]{7,40}$/i.test(requested)) throw new Error("Pass the Git SHA from /memory-undo --list.");
    return this.locked(async () => {
      await this.requireHistory();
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
      const changes = nulPaths((await this.run(["diff", "--name-only", "--no-renames", "-z", parent, target])).stdout);
      if (changes.some((f) => !SCOPES.test(f))) throw new Error("That commit changes files outside the memory allowlist.");
      const files = changes.filter((f) => !f.endsWith("/dream-cursor.json"));
      if (!files.length) throw new Error("There is nothing to undo; Dream cursors are intentionally not rewound.");
      for (const f of files) await this.checkSourcePath(f);
      const { stdout: patch } = await this.run(["diff", "--binary", "--no-ext-diff", "--no-textconv", "--no-renames", target, parent, "--", ...files]);
      try { await this.run(["apply", "--check", "--index", "--whitespace=nowarn"], { input: patch }); }
      catch (err) { throw new Error(`Undo conflicts with later changes; nothing was changed. ${String(err)}`, { cause: err }); }
      await this.run(["apply", "--index", "--whitespace=nowarn"], { input: patch });
      try { await this.commit(files, undoSubject); }
      catch (err) { throw new Error(`Memory was written but not recorded in history: ${String(err)}`, { cause: err }); }
      for (const scope of new Set(files.map((f) => SCOPES.exec(f)![1]))) await new TopicStore(path.join(this.root, scope)).index();
      return target;
    });
  }
}
