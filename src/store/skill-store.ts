import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { scanContent } from "./content-scanner.js";
import { checkGlobalSkillPrivacyGate, type GlobalPrivacyContext } from "./global-privacy-gate.js";
import { withMarkdownMutationLock } from "./markdown-mutation-lock.js";
import type { BatchFileWrite, MemoryHistory } from "./memory-history.js";
import { atomicWrite } from "./topic-store.js";

export const SKILL_LIMIT = 30;
export const SKILL_MAX_NAME_LENGTH = 64;
export const SKILL_MAX_DESCRIPTION_LENGTH = 1024;
export const SKILL_MAX_INSTRUCTIONS_LINES = 500;
export const SKILL_MAX_FILES = 8;
export const SKILL_MAX_TOTAL_BYTES = 64 * 1024;
export const SKILL_ATTACHMENT_DIRS = ["scripts", "references", "assets"] as const;

const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const RESERVED_WIN_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const SAFE_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;
const MAX_ATTACHMENT_DEPTH = 4;

export interface SkillFileInput {
  path: string;
  content: string;
}

export interface SkillSaveInput {
  name: string;
  description: string;
  instructions: string;
  disableModelInvocation?: boolean;
  files?: SkillFileInput[];
  removeFiles?: string[];
}

export interface SkillSummary {
  name: string;
  description: string;
  disableModelInvocation: boolean;
  dir: string;
  filePath: string;
  attachments: string[];
}

export interface StoredSkill extends SkillSummary {
  instructions: string;
  rawSkillMd: string;
  files: Map<string, string>;
}

export interface PlannedSkillWrite {
  mode: "create" | "update";
  name: string;
  description: string;
  disableModelInvocation: boolean;
  instructions: string;
  changed: boolean;
  skillMd: string;
  addedFiles: string[];
  updatedFiles: string[];
  removedFiles: string[];
  finalAttachments: SkillFileInput[];
  batchWrites: BatchFileWrite[];
}

export interface SkillSaveOptions {
  expectedHead?: string;
  isGlobal?: boolean;
  privacyContext?: GlobalPrivacyContext;
  journalFile?: string;
  signal?: AbortSignal;
}

export interface SkillSaveResult {
  status: "created" | "updated" | "unchanged";
  name: string;
  dir: string;
  filePath: string;
  commitSha?: string;
  addedFiles: string[];
  updatedFiles: string[];
  removedFiles: string[];
  attachments: string[];
  disableModelInvocation: boolean;
}

export interface SkillDeleteOptions {
  expectedHead?: string;
  journalFile?: string;
}

export interface SkillDeleteResult {
  name: string;
  removedFiles: string[];
  commitSha?: string;
}

function isReservedWindowsSegment(segment: string): boolean {
  const stem = segment.split(".")[0] ?? segment;
  return RESERVED_WIN_NAME.test(stem);
}

export function normalizeSkillName(input: string): string {
  const slug = input.trim().toLowerCase();
  if (!slug || slug.length > SKILL_MAX_NAME_LENGTH || !SKILL_NAME_RE.test(slug) || isReservedWindowsSegment(slug)) {
    throw new Error(`Skill name must be ASCII kebab-case (1-${SKILL_MAX_NAME_LENGTH} chars, e.g. release-flow).`);
  }
  return slug;
}

export function normalizeAttachmentPath(input: string): string {
  if (typeof input !== "string" || !input || input !== input.trim()) {
    throw new Error("Attachment path must be a non-empty relative path without leading or trailing spaces.");
  }
  if (/[\0\r\n\\]/.test(input) || /^[a-zA-Z]:/.test(input) || input.startsWith("/")) {
    throw new Error(`Invalid attachment path "${input}": use forward-slash relative paths under scripts/, references/, or assets/.`);
  }
  const parts = input.split("/");
  if (parts.length < 2 || parts.length > MAX_ATTACHMENT_DEPTH) {
    throw new Error(`Invalid attachment path "${input}": must be inside scripts/, references/, or assets/ (depth 2-${MAX_ATTACHMENT_DEPTH}).`);
  }
  if (!(SKILL_ATTACHMENT_DIRS as readonly string[]).includes(parts[0]!)) {
    throw new Error(`Invalid attachment path "${input}": only scripts/, references/, and assets/ directories are allowed.`);
  }
  for (const part of parts.slice(1)) {
    if (!part || part === "." || part === ".." || part.startsWith(".") || !SAFE_SEGMENT_RE.test(part) || isReservedWindowsSegment(part)) {
      throw new Error(`Invalid attachment path segment "${part}" in "${input}".`);
    }
  }
  return parts.join("/");
}

function checkTextNoBinary(text: string, label: string): void {
  if (text.includes("\u0000")) {
    throw new Error(`${label} must be UTF-8 text (binary NUL bytes are not allowed).`);
  }
}

function checkDescription(raw: string): string {
  checkTextNoBinary(raw, "Skill description");
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > SKILL_MAX_DESCRIPTION_LENGTH || /[\r\n\u2028\u2029]/.test(trimmed)) {
    throw new Error(`Skill description must be a non-empty single line of at most ${SKILL_MAX_DESCRIPTION_LENGTH} characters.`);
  }
  const blocked = scanContent(trimmed);
  if (blocked) throw new Error(blocked);
  return trimmed;
}

function checkInstructions(raw: string): string {
  checkTextNoBinary(raw, "Skill instructions");
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (!normalized) throw new Error("Skill instructions cannot be empty.");
  const lineCount = normalized.split("\n").length;
  if (lineCount > SKILL_MAX_INSTRUCTIONS_LINES) {
    throw new Error(`Skill instructions exceed ${SKILL_MAX_INSTRUCTIONS_LINES} lines (${lineCount}). Move detailed guides into references/ or helper logic into scripts/.`);
  }
  const blocked = scanContent(normalized);
  if (blocked) throw new Error(blocked);
  return `${normalized}\n`;
}

export function formatSkillMarkdown(name: string, description: string, instructions: string, disableModelInvocation: boolean): string {
  const header = [
    "---",
    `name: ${name}`,
    `description: ${JSON.stringify(description)}`,
    ...(disableModelInvocation ? ["disable-model-invocation: true"] : []),
    "---",
    "",
  ];
  return `${header.join("\n")}${instructions.endsWith("\n") ? instructions : `${instructions}\n`}`;
}

function parseYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch { /* fall back to unquoted */ }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

export function parseSkillMarkdown(raw: string, fallbackName: string): {
  name: string;
  description: string;
  disableModelInvocation: boolean;
  instructions: string;
} {
  const normalized = raw.replace(/\r\n/g, "\n");
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized);
  if (!match) throw new Error(`Invalid SKILL.md frontmatter in "${fallbackName}".`);
  let name = fallbackName;
  let description = "";
  let disableModelInvocation = false;
  for (const line of match[1]!.split("\n")) {
    const kv = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(line.trim());
    if (!kv) continue;
    const [, key, value] = kv;
    if (key === "name" && value.trim()) name = parseYamlScalar(value);
    else if (key === "description") description = parseYamlScalar(value);
    else if (key === "disable-model-invocation") disableModelInvocation = value.trim() === "true";
  }
  if (!description.trim()) throw new Error(`Missing description in SKILL.md for "${fallbackName}".`);
  return {
    name,
    description: description.trim(),
    disableModelInvocation,
    instructions: normalized.slice(match[0].length),
  };
}

async function lstatOptional(file: string): Promise<fsSync.Stats | undefined> {
  try { return await fs.lstat(file); }
  catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
  }
}

async function assertReplaceableSkillDir(dir: string, rel: string, removals: ReadonlySet<string>): Promise<void> {
  // Only directories on the paths of removals will be pruned, even if a partial batch already removed the files.
  if (![...removals].some((file) => file.startsWith(`${rel}/`))) {
    throw new Error(`Cannot replace skill directory: unmanaged entry "${rel}".`);
  }
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const child = `${rel}/${entry.name}`;
    if (entry.isDirectory()) {
      await assertReplaceableSkillDir(path.join(dir, entry.name), child, removals);
    } else if (!entry.isFile() || !removals.has(child)) {
      throw new Error(`Cannot replace skill directory: unmanaged entry "${child}".`);
    }
  }
}

// Check each component without following symlinks. Return whether a regular file exists there now.
export async function checkSkillFilePath(root: string, rel: string, removals?: ReadonlySet<string>): Promise<boolean> {
  const parts = rel.split("/");
  let cur = root;
  for (const [i, part] of parts.entries()) {
    cur = path.join(cur, part);
    const info = await lstatOptional(cur);
    if (!info) return false;
    const prefix = parts.slice(0, i + 1).join("/");
    if (i === parts.length - 1) {
      if (info.isFile()) return true;
      if (info.isDirectory() && removals) {
        await assertReplaceableSkillDir(cur, prefix, removals);
        return false;
      }
    } else {
      if (info.isDirectory()) continue;
      if (info.isFile() && removals?.has(prefix)) return false;
    }
    throw new Error(`Not a regular skill file path: ${prefix}`);
  }
  return false;
}

async function readRegularFile(file: string): Promise<string> {
  const info = await fs.lstat(file);
  if (!info.isFile()) throw new Error(`Not a regular skill file: ${file}`);
  return fs.readFile(file, "utf8");
}

async function walkAttachments(skillDir: string): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const walk = async (relDir: string, depth: number): Promise<void> => {
    const absDir = path.join(skillDir, ...relDir.split("/"));
    const info = await lstatOptional(absDir);
    if (!info) return;
    if (!info.isDirectory()) throw new Error(`Not a regular skill directory: ${absDir}`);
    const entries = await fs.readdir(absDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const relPath = `${relDir}/${entry.name}`;
      const absPath = path.join(absDir, entry.name);
      const entryStat = await fs.lstat(absPath);
      if (entryStat.isSymbolicLink()) throw new Error(`Symbolic links are not allowed inside skills: ${relPath}`);
      if (entryStat.isDirectory()) {
        if (depth >= MAX_ATTACHMENT_DEPTH) throw new Error(`Skill attachment directory too deep: ${relPath}`);
        await walk(relPath, depth + 1);
      } else if (entryStat.isFile()) {
        const cleanRel = normalizeAttachmentPath(relPath);
        result.set(cleanRel, await readRegularFile(absPath));
      } else {
        throw new Error(`Unsupported entry inside skill directory: ${relPath}`);
      }
    }
  };
  for (const top of SKILL_ATTACHMENT_DIRS) await walk(top, 2);
  return result;
}

async function removeEmptyDirIfPresent(dir: string): Promise<void> {
  try {
    const info = await lstatOptional(dir);
    if (!info || !info.isDirectory()) return;
    await fs.rmdir(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOTEMPTY" && code !== "ENOENT" && code !== "EEXIST") throw err;
  }
}

export async function cleanupEmptySkillDirs(skillDir: string, touchedAttachments: string[]): Promise<void> {
  const dirs = new Set<string>();
  for (const rel of touchedAttachments) {
    let cur = path.dirname(rel);
    while (cur && cur !== ".") {
      dirs.add(cur);
      cur = path.dirname(cur);
    }
  }
  for (const top of SKILL_ATTACHMENT_DIRS) dirs.add(top);
  const sorted = [...dirs].sort((a, b) => b.split("/").length - a.split("/").length || b.localeCompare(a));
  for (const rel of sorted) await removeEmptyDirIfPresent(path.join(skillDir, ...rel.split("/")));
  await removeEmptyDirIfPresent(skillDir);
}

/**
 * Synchronously discovers valid skill directories directly containing a regular SKILL.md.
 * Skips missing directories and symlinks so Pi receives only verified, non-colliding skill dirs.
 */
export function discoverSkillDirsSync(skillsDir: string): Array<{ name: string; dir: string }> {
  let stat: fsSync.Stats;
  try { stat = fsSync.lstatSync(skillsDir); }
  catch { return []; }
  if (!stat.isDirectory()) return [];

  let entries: fsSync.Dirent[];
  try { entries = fsSync.readdirSync(skillsDir, { withFileTypes: true }); }
  catch { return []; }

  const discovered: Array<{ name: string; dir: string }> = [];
  for (const entry of entries) {
    if (!SKILL_NAME_RE.test(entry.name) || entry.name.length > SKILL_MAX_NAME_LENGTH || isReservedWindowsSegment(entry.name)) continue;
    const dir = path.join(skillsDir, entry.name);
    let dirStat: fsSync.Stats;
    try { dirStat = fsSync.lstatSync(dir); }
    catch { continue; }
    if (!dirStat.isDirectory()) continue;
    const skillFile = path.join(dir, "SKILL.md");
    try {
      if (!fsSync.lstatSync(skillFile).isFile()) continue;
    } catch { continue; }
    discovered.push({ name: entry.name, dir });
  }
  return discovered.sort((a, b) => a.name.localeCompare(b.name));
}

async function assertNoSymlinkAncestors(rootDir: string, relParts: string[]): Promise<void> {
  let cur = rootDir;
  for (const part of relParts) {
    cur = path.join(cur, part);
    const info = await lstatOptional(cur);
    if (!info) return;
    if (!info.isDirectory()) throw new Error(`Not a regular skill directory ancestor: ${cur}`);
  }
}

function isRealDirChainSync(rootDir: string, relParts: string[]): boolean {
  let cur = rootDir;
  for (const part of relParts) {
    cur = path.join(cur, part);
    let info: fsSync.Stats;
    try { info = fsSync.lstatSync(cur); }
    catch { return false; }
    if (!info.isDirectory()) return false;
  }
  return true;
}

/**
 * Returns deduplicated skill directories for Pi's `resources_discover` hook:
 * project skills come first and override same-named global skills within this plugin.
 * Verifies every ancestor component under dataRoot is a real directory (not a symlink/junction).
 */
export function discoverScopedSkillPathsSync(
  dataRoot: string,
  project?: string,
): string[] {
  const seen = new Set<string>();
  const paths: string[] = [];
  const addFrom = (relParts: string[]) => {
    if (!isRealDirChainSync(dataRoot, relParts)) return;
    const skillsDir = path.join(dataRoot, ...relParts);
    for (const item of discoverSkillDirsSync(skillsDir)) {
      if (seen.has(item.name)) continue;
      seen.add(item.name);
      paths.push(item.dir);
    }
  };
  if (project) addFrom(["projects", project, "skills"]);
  addFrom(["global", "skills"]);
  return paths;
}

export class SkillStore {
  readonly skillsDir: string;
  readonly scopePrefix: string;

  constructor(private readonly scopeDir: string, private readonly history?: MemoryHistory, scopePrefix?: string) {
    this.skillsDir = path.join(scopeDir, "skills");
    this.scopePrefix = scopePrefix ?? (path.basename(scopeDir) === "global" ? "global" : `projects/${path.basename(scopeDir)}`);
  }

  skillDir(name: string): string {
    return path.join(this.skillsDir, normalizeSkillName(name));
  }

  skillFile(name: string): string {
    return path.join(this.skillDir(name), "SKILL.md");
  }

  async read(inputName: string): Promise<StoredSkill | undefined> {
    const name = normalizeSkillName(inputName);
    const dir = this.skillDir(name);
    const dirInfo = await lstatOptional(dir);
    if (!dirInfo) return undefined;
    if (!dirInfo.isDirectory()) throw new Error(`Not a regular skill directory: ${dir}`);

    const filePath = path.join(dir, "SKILL.md");
    const fileInfo = await lstatOptional(filePath);
    if (!fileInfo) return undefined;
    if (!fileInfo.isFile()) throw new Error(`Not a regular SKILL.md file: ${filePath}`);

    const rawSkillMd = await fs.readFile(filePath, "utf8");
    const parsed = parseSkillMarkdown(rawSkillMd, name);
    const files = await walkAttachments(dir);
    return {
      name,
      description: parsed.description,
      disableModelInvocation: parsed.disableModelInvocation,
      instructions: parsed.instructions,
      rawSkillMd,
      dir,
      filePath,
      files,
      attachments: [...files.keys()].sort(),
    };
  }

  async list(): Promise<SkillSummary[]> {
    const dirs = discoverSkillDirsSync(this.skillsDir);
    const items: SkillSummary[] = [];
    for (const { name } of dirs) {
      const skill = await this.read(name);
      if (skill) {
        items.push({
          name: skill.name,
          description: skill.description,
          disableModelInvocation: skill.disableModelInvocation,
          dir: skill.dir,
          filePath: skill.filePath,
          attachments: skill.attachments,
        });
      }
    }
    return items.sort((a, b) => a.name.localeCompare(b.name));
  }

  async count(): Promise<number> {
    return (await this.list()).length;
  }

  private dataRootAndAncestors(): { root: string; ancestors: string[] } {
    const parts = this.scopePrefix.split("/");
    let root = this.scopeDir;
    for (let i = 0; i < parts.length; i++) root = path.dirname(root);
    return { root, ancestors: [...parts, "skills"] };
  }

  async planSave(input: SkillSaveInput): Promise<PlannedSkillWrite> {
    const name = normalizeSkillName(input.name);
    const description = checkDescription(input.description);
    const instructions = checkInstructions(input.instructions);
    const disableModelInvocation = input.disableModelInvocation === true;

    const { root: dataRoot, ancestors } = this.dataRootAndAncestors();
    await assertNoSymlinkAncestors(dataRoot, [...ancestors, name]);

    const existing = await this.read(name);
    const mode: "create" | "update" = existing ? "update" : "create";
    if (mode === "create") {
      const orphaned = await walkAttachments(this.skillDir(name));
      if (orphaned.size) {
        throw new Error(`Skill directory "${name}" has orphaned files without SKILL.md (${[...orphaned.keys()].sort().join(", ")}). Clean them before creating this skill.`);
      }
      if ((await this.count()) >= SKILL_LIMIT) {
        throw new Error(`Skill limit reached (${SKILL_LIMIT} skills in ${this.scopePrefix}). Delete an obsolete skill before adding a new one.`);
      }
    }

    const incoming = new Map<string, string>();
    const incomingLower = new Map<string, string>();
    for (const item of input.files ?? []) {
      const rel = normalizeAttachmentPath(item.path);
      const lower = rel.toLowerCase();
      if (incomingLower.has(lower)) {
        throw new Error(`Duplicate or case-colliding attachment path in files: "${rel}" and "${incomingLower.get(lower)}".`);
      }
      checkTextNoBinary(item.content, `Attachment "${rel}"`);
      const blocked = scanContent(item.content);
      if (blocked) throw new Error(`Attachment "${rel}": ${blocked}`);
      incoming.set(rel, item.content);
      incomingLower.set(lower, rel);
    }

    const removeSet = new Set<string>();
    for (const rawRemove of input.removeFiles ?? []) {
      const rel = normalizeAttachmentPath(rawRemove);
      if (incomingLower.has(rel.toLowerCase())) {
        throw new Error(`Attachment "${rel}" cannot appear in both files and remove_files.`);
      }
      if (!existing?.files.has(rel)) {
        throw new Error(`Cannot remove attachment "${rel}": it does not exist in skill "${name}".`);
      }
      removeSet.add(rel);
    }

    const finalMap = new Map<string, string>();
    const finalLower = new Map<string, string>();
    if (existing) {
      for (const [rel, content] of existing.files) {
        if (removeSet.has(rel)) continue;
        finalMap.set(rel, content);
        finalLower.set(rel.toLowerCase(), rel);
      }
    }
    for (const [rel, content] of incoming) {
      const lower = rel.toLowerCase();
      const collision = finalLower.get(lower);
      if (collision && collision !== rel) {
        throw new Error(`Case-colliding attachment path "${rel}" conflicts with existing "${collision}".`);
      }
      finalMap.set(rel, content);
      finalLower.set(lower, rel);
    }

    // Reject file-vs-directory prefix collisions (case-insensitive) across the final bundle.
    for (const [relLower, relOrig] of finalLower) {
      const parts = relLower.split("/");
      for (let i = 1; i < parts.length; i++) {
        const prefix = parts.slice(0, i).join("/");
        const conflict = finalLower.get(prefix);
        if (conflict) {
          throw new Error(`Attachment path conflict: "${conflict}" cannot be both a file and a parent directory of "${relOrig}".`);
        }
      }
    }

    const skillMd = formatSkillMarkdown(name, description, instructions, disableModelInvocation);
    const totalFiles = 1 + finalMap.size;
    if (totalFiles > SKILL_MAX_FILES) {
      throw new Error(`Skill "${name}" exceeds the ${SKILL_MAX_FILES}-file limit (${totalFiles} files including SKILL.md).`);
    }

    let totalBytes = Buffer.byteLength(skillMd, "utf8");
    for (const content of finalMap.values()) totalBytes += Buffer.byteLength(content, "utf8");
    if (totalBytes > SKILL_MAX_TOTAL_BYTES) {
      throw new Error(`Skill "${name}" exceeds the ${SKILL_MAX_TOTAL_BYTES}-byte total size budget (${totalBytes} bytes).`);
    }

    const dir = this.skillDir(name);
    const addedFiles: string[] = [];
    const updatedFiles: string[] = [];
    const removedFiles = [...removeSet].sort();
    const batchWrites: BatchFileWrite[] = [];
    for (const rel of removedFiles) {
      batchWrites.push({ file: path.join(dir, ...rel.split("/")), content: null });
    }
    const skillMdChanged = !existing || existing.rawSkillMd !== skillMd;
    if (skillMdChanged) {
      batchWrites.push({ file: path.join(dir, "SKILL.md"), content: skillMd });
    }
    for (const [rel, content] of [...incoming.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const prev = existing?.files.get(rel);
      if (prev === undefined) {
        addedFiles.push(rel);
        batchWrites.push({ file: path.join(dir, ...rel.split("/")), content });
      } else if (prev !== content) {
        updatedFiles.push(rel);
        batchWrites.push({ file: path.join(dir, ...rel.split("/")), content });
      }
    }

    const finalAttachments: SkillFileInput[] = [...finalMap.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([rel, content]) => ({ path: rel, content }));

    return {
      mode,
      name,
      description,
      disableModelInvocation,
      instructions,
      changed: batchWrites.length > 0,
      skillMd,
      addedFiles,
      updatedFiles,
      removedFiles,
      finalAttachments,
      batchWrites,
    };
  }

  async save(input: SkillSaveInput, options: SkillSaveOptions = {}): Promise<SkillSaveResult> {
    const plan = await this.planSave(input);
    if (options.isGlobal) {
      const gate = checkGlobalSkillPrivacyGate({
        name: plan.name,
        description: plan.description,
        instructions: plan.instructions,
        files: plan.finalAttachments,
      }, options.privacyContext);
      if (!gate.allowed) throw new Error(`Global skill privacy gate blocked "${plan.name}": ${gate.reason}`);
    }

    const dir = this.skillDir(plan.name);
    const filePath = path.join(dir, "SKILL.md");
    if (!plan.changed) {
      return {
        status: "unchanged",
        name: plan.name,
        dir,
        filePath,
        addedFiles: [],
        updatedFiles: [],
        removedFiles: [],
        attachments: plan.finalAttachments.map((f) => f.path),
        disableModelInvocation: plan.disableModelInvocation,
      };
    }

    let commitSha: string | undefined;
    if (this.history && await this.history.enabled()) {
      const action = plan.mode === "create" ? "create" : "update";
      commitSha = await this.history.commitSkillBatch({
        expectedHead: options.expectedHead,
        journalFile: options.journalFile,
        subject: `skill: ${action} ${this.scopePrefix}/skills/${plan.name}`,
        scopePrefix: this.scopePrefix,
        skillName: plan.name,
        files: plan.batchWrites,
        signal: options.signal,
      });
      await cleanupEmptySkillDirs(dir, plan.removedFiles);
    } else {
      const { root: dataRoot, ancestors } = this.dataRootAndAncestors();
      await assertNoSymlinkAncestors(dataRoot, [...ancestors, plan.name]);
      await fs.mkdir(this.skillsDir, { recursive: true });
      await withMarkdownMutationLock(path.join(this.skillsDir, `.lock-${plan.name}`), async () => {
        await assertNoSymlinkAncestors(dataRoot, [...ancestors, plan.name]);
        const removals = plan.batchWrites.filter((item) => item.content === null);
        const writes = plan.batchWrites.filter((item) => item.content !== null);
        const plannedRemovals = new Set(plan.removedFiles);
        for (const item of writes) {
          const rel = path.relative(dir, item.file).split(path.sep).join("/");
          await checkSkillFilePath(dir, rel, plannedRemovals);
        }
        if (options.signal?.aborted) {
          const err = new Error("Skill save aborted before writing.");
          err.name = "AbortError";
          throw err;
        }
        for (const item of removals) await fs.rm(item.file, { force: true });
        if (plan.removedFiles.length) await cleanupEmptySkillDirs(dir, plan.removedFiles);
        for (const item of writes) {
          await fs.mkdir(path.dirname(item.file), { recursive: true });
          await atomicWrite(item.file, item.content!);
        }
        await cleanupEmptySkillDirs(dir, plan.removedFiles);
      });
    }

    return {
      status: plan.mode === "create" ? "created" : "updated",
      name: plan.name,
      dir,
      filePath,
      commitSha,
      addedFiles: plan.addedFiles,
      updatedFiles: plan.updatedFiles,
      removedFiles: plan.removedFiles,
      attachments: plan.finalAttachments.map((f) => f.path),
      disableModelInvocation: plan.disableModelInvocation,
    };
  }

  async delete(inputName: string, options: SkillDeleteOptions = {}): Promise<SkillDeleteResult> {
    const name = normalizeSkillName(inputName);
    const { root: dataRoot, ancestors } = this.dataRootAndAncestors();
    await assertNoSymlinkAncestors(dataRoot, [...ancestors, name]);
    const existing = await this.read(name);
    if (!existing) throw new Error(`Skill "${name}" not found in ${this.scopePrefix}.`);

    const dir = existing.dir;
    const allRel = ["SKILL.md", ...existing.attachments];
    const batchWrites: BatchFileWrite[] = allRel.map((rel) => ({
      file: path.join(dir, ...rel.split("/")),
      content: null,
    }));

    let commitSha: string | undefined;
    if (this.history && await this.history.enabled()) {
      commitSha = await this.history.commitSkillBatch({
        expectedHead: options.expectedHead,
        journalFile: options.journalFile,
        subject: `skill: delete ${this.scopePrefix}/skills/${existing.name}`,
        scopePrefix: this.scopePrefix,
        skillName: existing.name,
        files: batchWrites,
      });
      await cleanupEmptySkillDirs(dir, existing.attachments);
    } else {
      await withMarkdownMutationLock(path.join(this.skillsDir, `.lock-${existing.name}`), async () => {
        await assertNoSymlinkAncestors(dataRoot, [...ancestors, existing.name]);
        for (const item of batchWrites) await fs.rm(item.file, { force: true });
        await cleanupEmptySkillDirs(dir, existing.attachments);
      });
    }

    return { name: existing.name, removedFiles: allRel, commitSha };
  }
}
