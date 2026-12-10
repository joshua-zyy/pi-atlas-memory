import fs from "node:fs/promises";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { checkoutRoot } from "../project.js";
import { git, GitUnavailableError } from "../store/local-git.js";
import { SKILL_ATTACHMENT_DIRS, type SkillStore, type StoredSkill } from "../store/skill-store.js";
import type { TopicStore } from "../store/topic-store.js";

const GENERATED = new Set(["node_modules", "dist", "build", "out", "coverage", "target", ".next", ".turbo", ".cache"]);
const ROOT_DIRS = new Set(["src", "lib", "scripts", "docs", "test", "tests", "packages", "apps", "config"]);
const SCRIPT = /^npm run ([a-zA-Z0-9][a-zA-Z0-9_.:-]*)$/;

async function stat(file: string) {
  try { return await fs.lstat(file); }
  catch (err) { if (!["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err; }
}

function* proseLines(body: string) {
  let fence: string | undefined;
  for (const line of body.split(/\r?\n/)) {
    const d = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (d && (!fence || (d[1][0] === fence[0] && d[1].length >= fence.length && !d[2].trim()))) { fence = fence ? undefined : d[1]; continue; }
    if (fence || /^(?: {4}|\t)/.test(line)) continue;
    yield line;
  }
}

function* codeSpans(body: string) {
  for (const line of proseLines(body)) {
    for (const m of line.matchAll(/(?<![\\`])`([^`\r\n]+)`(?!`)/g)) yield m[1];
  }
}

function repoFile(text: string, workspace: boolean): string | undefined {
  const explicit = text.startsWith("./"), file = explicit ? text.slice(2) : text;
  if (file.length > 240 || !/^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/.test(file)) return;
  const parts = file.split("/");
  if (parts.some((p) => p === "." || p === ".." || p.toLowerCase() === ".git" || GENERATED.has(p.toLowerCase()))) return;
  if (!explicit && (parts.length < 2 || !path.extname(file) || !ROOT_DIRS.has(parts[0]) || (workspace && !["packages", "apps"].includes(parts[0])))) return;
  return file;
}

async function missingFile(root: string, file: string): Promise<boolean> {
  let at = root;
  for (const part of file.split("/")) {
    at = path.join(at, part);
    const entry = await stat(at);
    if (!entry) return true;
    if (entry.isSymbolicLink()) return false;
  }
  return false;
}

async function missingInCheckout(root: string, files: string[]) {
  const missing: string[] = [];
  for (const f of files) if (await missingFile(root, f)) missing.push(f);
  if (!missing.length) return new Set<string>();
  const submodules = (await stat(path.join(root, ".gitmodules")))?.isFile()
    ? (await git(["config", "--null", "--file", ".gitmodules", "--get-regexp", "^submodule\\..*\\.path$"], { cwd: root, accept: [1] })).stdout
      .toString().split("\0").filter(Boolean).map((e) => e.slice(e.indexOf("\n") + 1))
    : [];
  const candidates = missing.filter((f) => !submodules.some((s) => f === s || f.startsWith(`${s}/`)));
  if (!candidates.length) return new Set<string>();
  const ignored = new Set((await git(["check-ignore", "--no-index", "--stdin", "-z"], { cwd: root, input: Buffer.from(`${candidates.join("\0")}\0`), accept: [1] })).stdout.toString().split("\0"));
  const check = candidates.filter((f) => !ignored.has(f));
  for (let i = 0; i < check.length; i += 32) {
    const { stdout } = await git(["--literal-pathspecs", "ls-files", "-t", "-z", "--", ...check.slice(i, i + 32)], { cwd: root });
    for (const e of stdout.toString().split("\0")) if (e.startsWith("S ")) ignored.add(e.slice(2));
  }
  return new Set(check.filter((f) => !ignored.has(f)));
}

async function loadCheckoutManifest(root: string) {
  const pkg = path.join(root, "package.json");
  const manifest = (await stat(pkg))?.isFile() ? JSON.parse(await fs.readFile(pkg, "utf8")) : undefined;
  const workspace = Boolean(manifest?.workspaces || await stat(path.join(root, "pnpm-workspace.yaml")));
  return { workspace, scripts: manifest ? new Set<string>(Object.keys(manifest.scripts ?? {})) : undefined };
}

type Reference = { label: string; text: string };
async function checkCheckoutReferences(root: string, refs: Reference[]): Promise<string[]> {
  const { workspace, scripts } = await loadCheckoutManifest(root);
  const candidates = refs.map((ref) => ({ ...ref, file: repoFile(ref.text, workspace), script: SCRIPT.exec(ref.text)?.[1] }));
  const missing = await missingInCheckout(root, [...new Set(candidates.flatMap(({ file }) => file ? [file] : []))]);
  return candidates.filter(({ file, script }) => (file ? missing.has(file) : script && !workspace && scripts && !scripts.has(script)))
    .map(({ label, text }) => `${label}: ${text} — not found in the current checkout`);
}

export async function checkMemory(root: string, store: TopicStore): Promise<string[]> {
  const refs = (await store.bodies()).flatMap(({ slug, content }) =>
    Array.from(new Set(codeSpans(content)), (text) => ({ label: `${slug}.md`, text })));
  return checkCheckoutReferences(root, refs);
}

const unprefix = (text: string) => text.startsWith("./") ? text.slice(2) : text;
const topDir = (ref: string) => ref.split("/")[0];
const isBundledCode = (ref: string) => ref.includes("/") && topDir(ref) !== "scripts" && SKILL_ATTACHMENT_DIRS.includes(topDir(ref));

function bundledFindings(skill: StoredSkill, label: string, spans: Set<string>): string[] {
  const findings: string[] = [], seen = new Set<string>();
  const missing = (text: string) => `${label}: ${text} — missing bundled skill file`;
  for (const line of proseLines(skill.instructions)) {
    for (const m of line.matchAll(/\]\(([^)\r\n]+)\)/g)) {
      const target = m[1].trim().split(/\s+/)[0].replace(/^<|>$/g, "");
      const ref = unprefix(target.split("#")[0]);
      if (!SKILL_ATTACHMENT_DIRS.includes(topDir(ref)) || seen.has(ref)) continue;
      seen.add(ref);
      if (!skill.files.has(ref)) findings.push(missing(target));
    }
  }
  for (const text of spans) {
    const ref = unprefix(text);
    if (isBundledCode(ref) && !skill.files.has(ref)) findings.push(missing(text));
  }
  return findings;
}

export async function checkBundledSkillLinks(store: SkillStore, labelPrefix = "skills"): Promise<string[]> {
  const findings: string[] = [];
  for await (const skill of store.bundles()) {
    findings.push(...bundledFindings(skill, `${labelPrefix}/${skill.name}/SKILL.md`, new Set(codeSpans(skill.instructions))));
  }
  return findings;
}

export async function checkSkillRefs(root: string, store: SkillStore): Promise<string[]> {
  const findings: string[] = [], refs: Reference[] = [];
  for await (const skill of store.bundles()) {
    const label = `skills/${skill.name}/SKILL.md`, spans = new Set(codeSpans(skill.instructions));
    findings.push(...bundledFindings(skill, label, spans));
    for (const text of spans) {
      const ref = unprefix(text);
      if (!skill.files.has(ref) && !isBundledCode(ref)) refs.push({ label, text });
    }
  }
  return [...findings, ...await checkCheckoutReferences(root, refs)];
}

export function registerMemoryCheckCommand(
  pi: Pick<ExtensionAPI, "registerCommand">,
  projectFor: (cwd: string) => { store: TopicStore; skills?: SkillStore } | undefined,
  globalSkills?: SkillStore,
): void {
  pi.registerCommand("memory-check", {
    description: "Check explicit project memory and skill references in the current checkout (local and read-only)",
    handler: async (args, ctx) => {
      if (args.trim()) { ctx.ui.notify("Usage: /memory-check", "warning"); return; }
      try {
        const root = checkoutRoot(await fs.realpath(ctx.cwd));
        const project = root && projectFor(root);
        if (!root || !project) {
          const globalSkillFindings = globalSkills ? await checkBundledSkillLinks(globalSkills, "global/skills") : [];
          if (globalSkillFindings.length) {
            ctx.ui.notify(globalSkillFindings.join("\n"), "info");
            return;
          }
          ctx.ui.notify("Run /memory-check from a project Git worktree.", "warning");
          return;
        }
        const [topicFindings, skillFindings, globalSkillFindings] = await Promise.all([
          checkMemory(root, project.store),
          project.skills ? checkSkillRefs(root, project.skills) : Promise.resolve([]),
          globalSkills ? checkBundledSkillLinks(globalSkills, "global/skills") : Promise.resolve([]),
        ]);
        const findings = [...topicFindings, ...skillFindings, ...globalSkillFindings];
        ctx.ui.notify(findings.length ? findings.join("\n") : "No missing references found in the current checkout.", "info");
      } catch (err) {
        ctx.ui.notify(err instanceof GitUnavailableError ? "Git is not available on PATH. /memory-check could not verify which paths are ignored." : String(err), "error");
      }
    },
  });
}
