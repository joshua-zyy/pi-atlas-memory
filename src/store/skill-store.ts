import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { scanContent } from "./content-scanner.js";
import { checkGlobalSkillPrivacyGate, type GlobalPrivacyContext } from "./global-privacy-gate.js";
import { withMarkdownMutationLock } from "./markdown-mutation-lock.js";
import type { BatchFileWrite, MemoryHistory } from "./memory-history.js";
import { checkSourcePath, optionalFile, optionalStat, writeSourceFile } from "./topic-store.js";

export const SKILL_LIMIT = 30;
export const SKILL_MAX_NAME_LENGTH = 64;
export const SKILL_MAX_DESCRIPTION_LENGTH = 1024;
export const SKILL_MAX_INSTRUCTIONS_LINES = 500;
export const SKILL_MAX_FILES = 8;
export const SKILL_MAX_TOTAL_BYTES = 64 * 1024;
export const SKILL_ATTACHMENT_DIRS: readonly string[] = ["scripts", "references", "assets"];

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const MAX_ATTACHMENT_DEPTH = 4;
const SKILL_SOURCE = /^(global|projects\/[a-z0-9-]+)\/skills\/([^/]+)\/(.+)$/;
const validName = (name: string) => name.length <= SKILL_MAX_NAME_LENGTH && NAME.test(name) && !RESERVED.test(name);

type SkillFile = { path: string; content: string };
interface SkillSaveInput {
  name: string; description: string; instructions: string; disableModelInvocation?: boolean;
  files?: SkillFile[]; removeFiles?: string[];
}
export interface SkillSummary {
  name: string; description: string; disableModelInvocation: boolean; attachments: string[];
  dir: string; filePath: string;
}
export interface StoredSkill extends SkillSummary { instructions: string; rawSkillMd: string; files: Map<string, string>; }
interface MutationOptions { expectedHead?: string; journalFile?: string; signal?: AbortSignal; }
type WriteBatch = (action: "create" | "update" | "delete", files: BatchFileWrite[]) => Promise<string | undefined>;
interface FileChanges { addedFiles: string[]; updatedFiles: string[]; removedFiles: string[]; }
export type SkillSaveResult = SkillSummary & FileChanges & { status: "created" | "updated" | "unchanged"; commitSha?: string };
export type PlannedSkillWrite = Awaited<ReturnType<SkillStore["planSave"]>>;

export function normalizeSkillName(input: string): string {
  const slug = input.trim().toLowerCase();
  if (!validName(slug)) throw new Error(`Skill name must be ASCII kebab-case (1-${SKILL_MAX_NAME_LENGTH} chars, e.g. release-flow).`);
  return slug;
}

function attachmentError(rel: string): string | undefined {
  const [top, ...parts] = rel.split("/");
  if (!parts.length || parts.length >= MAX_ATTACHMENT_DEPTH || /[\0\r\n\\]/.test(rel)) {
    return "use forward-slash paths under scripts/, references/, or assets/ (depth 2–4)";
  }
  if (!SKILL_ATTACHMENT_DIRS.includes(top)) return "only scripts/, references/, and assets/ directories are allowed";
  const bad = parts.find((p) => !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(p) || RESERVED.test(p.split(".")[0]));
  if (bad !== undefined) return `Invalid attachment path segment "${bad}"`;
}

function attachmentPath(rel: string): string {
  const error = attachmentError(rel);
  if (error) throw new Error(`Invalid attachment path "${rel}": ${error}.`);
  return rel;
}

export function skillSource(rel: string) {
  const match = SKILL_SOURCE.exec(rel);
  if (!match) return;
  const [, scope, name, file] = match;
  if (validName(name) && (file === "SKILL.md" || !attachmentError(file))) return { dir: `${scope}/skills/${name}`, file };
}

export function checkSkillPathConflicts(paths: Iterable<string>): void {
  const names = new Map<string, string>();
  for (const rel of paths) {
    const lower = rel.toLowerCase(), prior = names.get(lower);
    if (prior && prior !== rel) throw new Error(`Case-colliding attachment paths: "${prior}" and "${rel}".`);
    names.set(lower, rel);
  }
  for (const [lower, rel] of names) {
    for (let p = path.posix.dirname(lower); p !== "."; p = path.posix.dirname(p)) {
      if (names.has(p)) throw new Error(`Attachment path conflict: "${names.get(p)}" cannot be both a file and a parent directory of "${rel}".`);
    }
  }
}

function checkText(text: string, label: string): void {
  if (text.includes("\0")) throw new Error(`${label} must be UTF-8 text (binary NUL bytes are not allowed).`);
  const blocked = scanContent(text);
  if (blocked) throw new Error(`${label}: ${blocked}`);
}

function parseSkillMarkdown(raw: string, file: string) {
  const text = raw.replaceAll("\r\n", "\n");
  const head = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text);
  if (!head) throw new Error(`Invalid SKILL.md frontmatter in ${file}.`);
  const fields = new Map(Array.from(head[1].matchAll(/^[ \t]*([\w-]+):[ \t]*(.*)$/gm), ([, key, value]) => [key, value.trim()]));
  const value = fields.get("description") ?? "";
  let description: unknown = value;
  if (value.startsWith('"')) description = JSON.parse(value);
  else if (value.startsWith("'") && value.endsWith("'")) description = value.slice(1, -1).replaceAll("''", "'");
  if (typeof description !== "string" || !description.trim()) throw new Error(`Missing description in ${file}.`);
  return { description: description.trim(), disableModelInvocation: fields.get("disable-model-invocation") === "true", instructions: text.slice(head[0].length) };
}

async function walkAttachments(dir: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const walk = async (rel: string, depth: number): Promise<void> => {
    const abs = path.join(dir, rel), info = await optionalStat(abs);
    if (!info) return;
    if (!info.isDirectory()) throw new Error(`Not a regular skill directory: ${abs}`);
    for (const entry of await fs.readdir(abs, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (depth >= MAX_ATTACHMENT_DEPTH) throw new Error(`Skill attachment directory too deep: ${child}`);
        await walk(child, depth + 1);
      } else if (entry.isFile()) {
        const rel = attachmentPath(child), content = await optionalFile(path.join(dir, rel));
        if (content !== undefined) files.set(rel, content);
      } else throw new Error(`Unsupported entry inside skill directory (no symbolic links): ${child}`);
    }
  };
  for (const top of SKILL_ATTACHMENT_DIRS) await walk(top, 2);
  return files;
}

export async function cleanupEmptySkillDirs(dir: string, touched: readonly string[]): Promise<void> {
  const dirs = new Set(SKILL_ATTACHMENT_DIRS);
  for (const rel of touched) for (let p = path.posix.dirname(rel); p !== "."; p = path.posix.dirname(p)) dirs.add(p);
  for (const sub of [...dirs].sort((a, b) => b.length - a.length).concat(".")) {
    const abs = path.join(dir, sub);
    if (!(await optionalStat(abs))?.isDirectory()) continue;
    try { await fs.rmdir(abs); }
    catch (err) { if (!["ENOTEMPTY", "ENOENT", "EEXIST"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err; }
  }
}

function statSync(file: string): fsSync.Stats | undefined {
  try { return fsSync.lstatSync(file, { throwIfNoEntry: false }); }
  catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOTDIR") return; throw err; }
}

function discoverDirs(root: string, rel: string): string[] {
  let dir = root;
  for (const part of rel.split("/")) {
    dir = path.join(dir, part);
    if (!statSync(dir)?.isDirectory()) return [];
  }
  try {
    return fsSync.readdirSync(dir, { withFileTypes: true })
      .filter((e) => validName(e.name) && e.isDirectory()
        && statSync(path.join(dir, e.name))?.isDirectory()
        && statSync(path.join(dir, e.name, "SKILL.md"))?.isFile())
      .map((e) => e.name).sort((a, b) => a.localeCompare(b));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw err;
  }
}

export function discoverScopedSkillPathsSync(root: string, project?: string): string[] {
  const skills = new Map<string, string>();
  const scopes = project && /^[a-z0-9-]+$/.test(project) ? [`projects/${project}`, "global"] : ["global"];
  for (const scope of scopes) for (const name of discoverDirs(root, `${scope}/skills`)) {
    if (!skills.has(name)) skills.set(name, path.join(root, scope, "skills", name));
  }
  return [...skills.values()];
}

export class SkillStore {
  private readonly root: string;
  private readonly skillsDir: string;
  private readonly scopePrefix: string;

  constructor(scopeDir: string, private readonly history?: MemoryHistory, scopePrefix?: string) {
    this.skillsDir = path.join(scopeDir, "skills");
    const base = path.basename(scopeDir);
    this.scopePrefix = scopePrefix ?? (base === "global" ? "global" : `projects/${base}`);
    this.root = path.resolve(scopeDir, ...this.scopePrefix.split("/").map(() => ".."));
  }

  private rel(file: string): string { return path.relative(this.root, file).split(path.sep).join("/"); }
  private names(): string[] { return discoverDirs(this.root, this.rel(this.skillsDir)); }

  async read(inputName: string): Promise<StoredSkill | undefined> {
    const name = normalizeSkillName(inputName), dir = path.join(this.skillsDir, name), filePath = path.join(dir, "SKILL.md");
    await checkSourcePath(this.root, this.rel(dir), true);
    const rawSkillMd = await optionalFile(filePath);
    if (rawSkillMd === undefined) return;
    const metadata = parseSkillMarkdown(rawSkillMd, filePath), files = await walkAttachments(dir);
    return { ...metadata, name, dir, filePath, rawSkillMd, files, attachments: [...files.keys()].sort() };
  }

  async *bundles(): AsyncGenerator<StoredSkill> {
    for (const name of this.names()) {
      const skill = await this.read(name);
      if (skill) yield skill;
    }
  }

  async list(): Promise<SkillSummary[]> {
    const summaries: SkillSummary[] = [];
    for await (const { rawSkillMd: _raw, instructions: _body, files: _files, ...summary } of this.bundles()) {
      summaries.push(summary);
    }
    return summaries;
  }

  async count(): Promise<number> { return this.names().length; }

  async planSave(input: SkillSaveInput, privacyContext?: GlobalPrivacyContext) {
    const name = normalizeSkillName(input.name), description = input.description.trim();
    const instructions = input.instructions.replaceAll("\r\n", "\n").trim();
    const disableModelInvocation = input.disableModelInvocation === true;
    if (!description || description.length > SKILL_MAX_DESCRIPTION_LENGTH || /[\r\n\u2028\u2029]/.test(description)) {
      throw new Error(`Skill description must be a non-empty single line of at most ${SKILL_MAX_DESCRIPTION_LENGTH} characters.`);
    }
    if (!instructions) throw new Error("Skill instructions cannot be empty.");
    if (instructions.split("\n").length > SKILL_MAX_INSTRUCTIONS_LINES) throw new Error(`Skill instructions exceed ${SKILL_MAX_INSTRUCTIONS_LINES} lines.`);
    checkText(description, "Skill description");
    checkText(instructions, "Skill instructions");

    const dir = path.join(this.skillsDir, name), filePath = path.join(dir, "SKILL.md"), existing = await this.read(name);
    if (!existing) {
      if ((await walkAttachments(dir)).size) throw new Error(`Skill directory "${name}" has orphaned files without SKILL.md. Clean them before creating this skill.`);
      if (await this.count() >= SKILL_LIMIT) throw new Error(`Skill limit reached (${SKILL_LIMIT} skills in ${this.scopePrefix}).`);
    }
    const incoming = new Map<string, string>(), final = new Map(existing?.files);
    for (const item of input.files ?? []) {
      const rel = attachmentPath(item.path);
      if (incoming.has(rel)) throw new Error(`Duplicate attachment path in files: "${rel}".`);
      checkText(item.content, `Attachment "${rel}"`);
      incoming.set(rel, item.content);
    }
    // Use the union before removals: a file and a directory cannot swap names in one update.
    checkSkillPathConflicts([...final.keys(), ...incoming.keys()]);
    const removedFiles = [...new Set((input.removeFiles ?? []).map(attachmentPath))].sort();
    const addedFiles: string[] = [], updatedFiles: string[] = [], batchWrites: BatchFileWrite[] = [];
    const write = (rel: string, content: string | null) => batchWrites.push({ file: path.join(dir, rel), content });
    for (const rel of removedFiles) {
      if (incoming.has(rel)) throw new Error(`Attachment "${rel}" cannot appear in both files and remove_files.`);
      if (!final.delete(rel)) throw new Error(`Cannot remove attachment "${rel}": it does not exist in skill "${name}".`);
      write(rel, null);
    }
    for (const rel of [...incoming.keys()].sort((a, b) => a.localeCompare(b))) {
      const content = incoming.get(rel)!;
      if (final.get(rel) === content) continue;
      (final.has(rel) ? updatedFiles : addedFiles).push(rel);
      final.set(rel, content);
      write(rel, content);
    }
    const manual = disableModelInvocation ? "disable-model-invocation: true\n" : "";
    const skillMd = `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n${manual}---\n${instructions}\n`;
    if (existing?.rawSkillMd !== skillMd) write("SKILL.md", skillMd);
    if (final.size + 1 > SKILL_MAX_FILES) throw new Error(`Skill "${name}" exceeds the ${SKILL_MAX_FILES}-file limit (including SKILL.md).`);
    const bytes = [...final.values()].reduce((sum, content) => sum + Buffer.byteLength(content), Buffer.byteLength(skillMd));
    if (bytes > SKILL_MAX_TOTAL_BYTES) throw new Error(`Skill "${name}" exceeds the ${SKILL_MAX_TOTAL_BYTES}-byte total size budget (${bytes} bytes).`);
    const attachments = [...final.keys()].sort((a, b) => a.localeCompare(b));
    if (this.scopePrefix === "global") {
      const files = attachments.map((rel) => ({ path: rel, content: final.get(rel)! }));
      const gate = checkGlobalSkillPrivacyGate({ name, description, instructions, files }, privacyContext);
      if (!gate.allowed) throw new Error(`Global skill privacy gate blocked "${name}": ${gate.reason}`);
    }
    const mode = existing ? "update" as const : "create" as const;
    return { name, description, disableModelInvocation, mode, dir, filePath, attachments, addedFiles, updatedFiles, removedFiles, batchWrites };
  }

  private async mutate<T>(name: string, options: MutationOptions, run: (write: WriteBatch) => Promise<T>): Promise<T> {
    const { history } = this;
    const { signal, journalFile } = options;
    if (history && await history.enabled()) {
      const expectedHead = options.expectedHead ?? await history.head();
      return run((action, files) => history.commitSkillBatch({
        expectedHead, signal, journalFile, files, skillName: name,
        scopePrefix: this.scopePrefix,
        subject: `skill: ${action} ${this.scopePrefix}/skills/${name}`,
      }));
    }

    await checkSourcePath(this.root, this.rel(this.skillsDir), true);
    await fs.mkdir(this.skillsDir, { recursive: true });
    return withMarkdownMutationLock(path.join(this.skillsDir, `.lock-${name}`), () => run(async (_action, files) => {
      for (const { file } of files) await checkSourcePath(this.root, this.rel(file));
      if (signal?.aborted) throw Object.assign(new Error("Skill save aborted before writing."), { name: "AbortError" });
      for (const { file, content } of files) await writeSourceFile(file, content);
      const dir = path.join(this.skillsDir, name);
      const removed = files.filter((f) => f.content === null).map((f) => path.relative(dir, f.file).split(path.sep).join("/"));
      await cleanupEmptySkillDirs(dir, removed);
      return undefined;
    }));
  }

  async save(input: SkillSaveInput, options: MutationOptions & { privacyContext?: GlobalPrivacyContext } = {}): Promise<SkillSaveResult> {
    const name = normalizeSkillName(input.name);
    // Plan again at write time so the privacy check includes the latest retained attachments.
    return this.mutate(name, options, async (write) => {
      const { mode, batchWrites, ...result } = await this.planSave(input, options.privacyContext);
      if (!batchWrites.length) return { ...result, status: "unchanged" };
      const commitSha = await write(mode, batchWrites);
      return { ...result, status: mode === "create" ? "created" : "updated", commitSha };
    });
  }

  async delete(inputName: string, options: MutationOptions = {}) {
    const name = normalizeSkillName(inputName);
    return this.mutate(name, options, async (write) => {
      const existing = await this.read(name);
      if (!existing) throw new Error(`Skill "${name}" not found in ${this.scopePrefix}.`);
      const removedFiles = ["SKILL.md", ...existing.attachments];
      const files = removedFiles.map((rel) => ({ file: path.join(existing.dir, rel), content: null }));
      const commitSha = await write("delete", files);
      return { name, removedFiles, commitSha };
    });
  }
}
