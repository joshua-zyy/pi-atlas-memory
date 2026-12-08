import fs from "node:fs/promises";
import path from "node:path";
import { git } from "./local-git.js";
import { withMarkdownMutationLock } from "./markdown-mutation-lock.js";
import { TopicStore, atomicWrite, optionalFile } from "./topic-store.js";

export interface BatchFileWrite {
  file: string;
  content: string;
}

export interface BatchJournalFile {
  path: string;
  before: string | null;
  after: string;
}

export interface BatchJournal {
  version: 1;
  baselineHead: string;
  commitSubject: string;
  files: BatchJournalFile[];
}

export interface CommitBatchOptions {
  expectedHead: string;
  journalFile: string;
  subject: string;
  files: BatchFileWrite[];
  verify?: () => Promise<void>;
}

export type BatchRecoveryStatus = "none" | "cleaned" | "recovered";

const SCOPES = /^(global|projects\/[a-z0-9-]+)\/(STANDING\.md|dream-cursor\.json|topics\/[a-z0-9-]+\.md)$/;
const EXCLUDE = `/*
!/global/
/global/*
!/global/STANDING.md
!/global/dream-cursor.json
!/global/topics/
/global/topics/*
!/global/topics/*.md
!/projects/
/projects/*
!/projects/*/
/projects/*/*
!/projects/*/STANDING.md
!/projects/*/dream-cursor.json
!/projects/*/topics/
/projects/*/topics/*
!/projects/*/topics/*.md
`;
const nulPaths = (data: Buffer) => data.toString("utf8").split("\0").filter(Boolean);
const nulData = (paths: string[]) => Buffer.from(paths.map(file => `${file}\0`).join(""));
const FORMAT = "pi-memory-history-v1\n";

async function stat(file: string) {
  try { return await fs.lstat(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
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

  private async enabled(): Promise<boolean> {
    if (!(await stat(this.gitDir))?.isDirectory()) return false;
    return (await optionalFile(this.marker)) === FORMAT;
  }

  private async requireHistory() {
    if (!await this.enabled()) throw new Error("Memory history is not enabled. Run /memory-history init first.");
  }

  private async checkSourcePath(file: string) {
    const parts = file.split("/");
    let current = this.root;
    for (const [index, part] of parts.entries()) {
      current = path.join(current, part);
      const info = await stat(current);
      if (!info) return;
      if (index === parts.length - 1 ? !info.isFile() : !info.isDirectory()) {
        throw new Error(`Not a regular memory source: ${file}`);
      }
    }
  }

  async requireGit() { await git(["--version"], { isolated: true }); }

  private async currentHead(): Promise<string> {
    return (await this.run(["rev-parse", "--verify", "HEAD"])).stdout.toString("utf8").trim();
  }

  async head(): Promise<string | undefined> {
    if (!await this.enabled()) return undefined;
    return this.currentHead();
  }

  private async baselinePaths(): Promise<string[]> {
    const projects = (await entries(path.join(this.root, "projects"))).filter(entry => /^[a-z0-9-]+$/.test(entry.name));
    const scopes = ["global", ...projects.map(entry => `projects/${entry.name}`)];
    const files: string[] = [];
    for (const scope of scopes) {
      const dir = path.join(this.root, scope);
      for (const entry of await entries(dir)) {
        if (entry.name === "STANDING.md" || entry.name === "dream-cursor.json") {
          if (!entry.isFile()) throw new Error(`Not a regular memory file: ${scope}/${entry.name}`);
          files.push(`${scope}/${entry.name}`);
        }
      }
      for (const entry of await entries(path.join(dir, "topics"))) {
        const file = `${scope}/topics/${entry.name}`;
        if (!SCOPES.test(file)) continue;
        if (!entry.isFile()) throw new Error(`Not a regular memory file: ${file}`);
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
      await git(["init", "--quiet", "--template=", "--object-format=sha1", this.root], { isolated: true });
      await this.run(["config", "--local", "user.name", "Pi Claude Memory"]);
      await this.run(["config", "--local", "user.email", "memory@localhost"]);
      await fs.mkdir(path.join(this.gitDir, "info"), { recursive: true });
      await fs.writeFile(path.join(this.gitDir, "info", "exclude"), EXCLUDE);
      if (files.length) await this.add(files);
      await this.run(["commit", "--quiet", "--allow-empty", "-m", "memory: initial baseline"]);
      await fs.writeFile(this.marker, FORMAT, { flag: "wx" });
    });
  }

  private async clean() {
    const { stdout } = await this.run(["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    if (stdout.length) throw new Error("Memory history has uncommitted changes. Review them in the local memory repository before writing or undoing. Nothing was changed.");
  }

  private async add(files: string[]) {
    await this.run(["add", "--force", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: nulData(files) });
  }

  private async commit(files: string[], subject: string) {
    await this.run(["commit", "--quiet", "--only", "-m", subject, "--pathspec-from-file=-", "--pathspec-file-nul"], { input: nulData(files) });
  }

  private parseJournal(raw: string): BatchJournal {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") throw new Error("Invalid Auto-Dream recovery journal.");
    const j = parsed as Record<string, unknown>;
    if (j.version !== 1 || typeof j.baselineHead !== "string" || !/^[0-9a-f]{40}$/i.test(j.baselineHead)
        || typeof j.commitSubject !== "string" || !j.commitSubject.trim()
        || !Array.isArray(j.files) || !j.files.length) {
      throw new Error("Invalid Auto-Dream recovery journal.");
    }
    const files: BatchJournalFile[] = [];
    const seen = new Set<string>();
    for (const item of j.files) {
      if (!item || typeof item !== "object") throw new Error("Invalid Auto-Dream recovery journal entry.");
      const e = item as Record<string, unknown>;
      if (typeof e.path !== "string" || !SCOPES.test(e.path) || seen.has(e.path)
          || (e.before !== null && typeof e.before !== "string") || typeof e.after !== "string") {
        throw new Error("Invalid Auto-Dream recovery journal entry.");
      }
      seen.add(e.path);
      files.push({ path: e.path, before: e.before, after: e.after });
    }
    return { version: 1, baselineHead: j.baselineHead, commitSubject: j.commitSubject, files };
  }

  private async recoverPendingBatchLocked(journalFile: string): Promise<BatchRecoveryStatus> {
    const raw = await optionalFile(journalFile);
    if (raw === undefined) return "none";
    await this.requireHistory();
    const journal = this.parseJournal(raw);
    const head = await this.currentHead();
    if (head !== journal.baselineHead) {
      const { stdout } = await this.run(["log", "--format=%s", `${journal.baselineHead}..HEAD`], { accept: [128] });
      const subjects = stdout.toString("utf8").split(/\r?\n/).filter(Boolean);
      if (!subjects.includes(journal.commitSubject)) {
        throw new Error("Pending Auto-Dream recovery journal does not match current memory HEAD. Review the local memory repository manually.");
      }
      await this.clean();
      await fs.rm(journalFile, { force: true });
      return "cleaned";
    }
    for (const entry of journal.files) {
      await this.checkSourcePath(entry.path);
      const current = (await optionalFile(path.join(this.root, ...entry.path.split("/")))) ?? null;
      if (current !== entry.before && current !== entry.after) {
        throw new Error(`Refusing to recover ${entry.path}: unexpected manual edits detected. Review the local memory repository manually.`);
      }
    }
    for (const entry of journal.files) {
      const abs = path.join(this.root, ...entry.path.split("/"));
      if (entry.before === null) {
        await fs.rm(abs, { force: true });
      } else {
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await atomicWrite(abs, entry.before);
      }
    }
    const relSet = new Set(journal.files.map(entry => entry.path));
    const staged = nulPaths((await this.run(["diff", "--cached", "--name-only", "-z"])).stdout).filter(file => relSet.has(file));
    if (staged.length) {
      await this.run(["reset", "-q", "HEAD", "--", ...staged]);
    }
    await this.clean();
    await fs.rm(journalFile, { force: true });
    return "recovered";
  }

  async recoverPendingBatch(journalFile: string): Promise<BatchRecoveryStatus> {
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
      if (head !== options.expectedHead) {
        throw new Error("Memory history HEAD changed during Dream; discarding stale batch.");
      }
      const planned: { abs: string; rel: string; content: string }[] = [];
      const seen = new Set<string>();
      for (const item of options.files) {
        const rel = path.relative(this.root, item.file).split(path.sep).join("/");
        if (!SCOPES.test(rel)) throw new Error(`Not a tracked memory source: ${rel}`);
        if (seen.has(rel)) throw new Error(`Duplicate target in batch commit: ${rel}`);
        seen.add(rel);
        await this.checkSourcePath(rel);
        planned.push({ abs: item.file, rel, content: item.content });
      }
      const journalFiles: BatchJournalFile[] = [];
      for (const item of planned) {
        const before = (await optionalFile(item.abs)) ?? null;
        journalFiles.push({ path: item.rel, before, after: item.content });
      }
      const journal: BatchJournal = {
        version: 1,
        baselineHead: head,
        commitSubject: options.subject,
        files: journalFiles,
      };
      await fs.mkdir(path.dirname(options.journalFile), { recursive: true });
      await atomicWrite(options.journalFile, `${JSON.stringify(journal, null, 2)}\n`);
      const relPaths = planned.map(item => item.rel);
      try {
        for (const item of planned) {
          await fs.mkdir(path.dirname(item.abs), { recursive: true });
          await atomicWrite(item.abs, item.content);
        }
        await this.add(relPaths);
        await this.commit(relPaths, options.subject);
      } catch (error) {
        try { await this.recoverPendingBatchLocked(options.journalFile); }
        catch { /* Leave journal on disk for startup recovery if rollback itself fails. */ }
        throw new Error(`Auto-Dream batch commit failed and was rolled back: ${String(error)}`, { cause: error });
      }
      await fs.rm(options.journalFile, { force: true });
      return this.currentHead();
    });
  }

  /** Always coordinate with init, including sessions started before history was enabled. */
  async mutate<T>(file: string, action: string, write: () => Promise<T>): Promise<T> {
    return this.locked(async () => {
      if (!await this.enabled()) return write();
      const relative = path.relative(this.root, file).split(path.sep).join("/");
      if (!SCOPES.test(relative)) throw new Error(`Not a tracked memory source: ${relative}`);
      await this.checkSourcePath(relative);
      await this.clean();
      const result = await write();
      try {
        const { stdout } = await this.run(["status", "--porcelain=v1", "-z", "--ignored=matching", "--untracked-files=all", "--", relative]);
        if (stdout.length) {
          await this.add([relative]);
          await this.commit([relative], `memory: ${action} ${relative}`);
        }
      } catch (error) {
        throw new Error(`Memory was written but not recorded in history: ${String(error)}`, { cause: error });
      }
      return result;
    });
  }

  async list(): Promise<string> {
    await this.requireGit();
    await this.requireHistory();
    const { stdout } = await this.run(["log", "-10", "--format=%H%x09%aI%x09%s"]);
    return stdout.toString("utf8").trimEnd();
  }

  async undo(requested: string): Promise<string> {
    await this.requireGit();
    if (!/^[0-9a-f]{7,40}$/i.test(requested)) throw new Error("Pass the Git SHA from /memory-undo --list.");
    return this.locked(async () => {
      await this.requireHistory();
      await this.clean();
      await this.run(["update-index", "-q", "--refresh"]);
      const target = (await this.run(["rev-parse", "--verify", `${requested}^{commit}`])).stdout.toString().trim();
      const { code } = await this.run(["merge-base", "--is-ancestor", target, "HEAD"], { accept: [1] });
      if (code) throw new Error("That commit is not in the current memory history.");
      const subject = (await this.run(["show", "-s", "--format=%s", target])).stdout.toString().trim();
      if (subject === "memory: initial baseline" || subject.startsWith("memory: undo ")) {
        throw new Error("The baseline and previous undo commits cannot be undone.");
      }
      const undoSubject = `memory: undo ${target}`;
      const earlier = await this.run(["log", "-1", "--format=%s", "--fixed-strings", `--grep=${undoSubject}`]);
      if (earlier.stdout.toString().trim() === undoSubject) throw new Error("That commit has already been undone.");
      const parent = `${target}^`;
      const changes = nulPaths((await this.run(["diff", "--name-only", "--no-renames", "-z", parent, target])).stdout);
      if (changes.some(file => !SCOPES.test(file))) throw new Error("That commit changes files outside the memory allowlist.");
      const files = changes.filter(file => !file.endsWith("/dream-cursor.json"));
      if (!files.length) throw new Error("There is nothing to undo; Dream cursors are intentionally not rewound.");
      for (const file of files) await this.checkSourcePath(file);
      const { stdout: patch } = await this.run(["diff", "--binary", "--no-ext-diff", "--no-textconv", "--no-renames", target, parent, "--", ...files]);
      try {
        await this.run(["apply", "--check", "--index", "--whitespace=nowarn"], { input: patch });
      } catch (error) {
        throw new Error(`Undo conflicts with later changes; nothing was changed. ${String(error)}`, { cause: error });
      }
      await this.run(["apply", "--index", "--whitespace=nowarn"], { input: patch });
      try {
        await this.commit(files, undoSubject);
      } catch (error) {
        throw new Error(`Memory was written but not recorded in history: ${String(error)}`, { cause: error });
      }
      const scopes = new Set(files.map(file => SCOPES.exec(file)![1]));
      for (const scope of scopes) await new TopicStore(path.join(this.root, scope)).index();
      return target;
    });
  }
}
