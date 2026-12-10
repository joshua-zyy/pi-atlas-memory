import fs from "node:fs/promises";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { checkoutRoot } from "../project.js";
import { git, GitUnavailableError } from "../store/local-git.js";
import { SKILL_ATTACHMENT_DIRS, type SkillStore } from "../store/skill-store.js";
import type { TopicStore } from "../store/topic-store.js";

const GENERATED = new Set(["node_modules", "dist", "build", "out", "coverage", "target", ".next", ".turbo", ".cache"]);
const ROOT_DIRS = new Set(["src", "lib", "scripts", "docs", "test", "tests", "packages", "apps", "config"]);
const SCRIPT = /^npm run ([a-zA-Z0-9][a-zA-Z0-9_.:-]*)$/;

async function stat(file: string) {
  try { return await fs.lstat(file); }
  catch (err) { if (!["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err; }
}

function* codeSpans(body: string) {
  let fence: string | undefined;
  for (const line of body.split(/\r?\n/)) {
    const d = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (d && (!fence || (d[1][0] === fence[0] && d[1].length >= fence.length && !d[2].trim()))) { fence = fence ? undefined : d[1]; continue; }
    if (fence || /^(?: {4}|\t)/.test(line)) continue;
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
    const entry = await stat((at = path.join(at, part)));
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
  const ignored = new Set((await git(["check-ignore", "--no-index", "--stdin", "-z"], { cwd: root, input: Buffer.from(candidates.join("\0") + "\0"), accept: [1] })).stdout.toString().split("\0"));
  const check = candidates.filter((f) => !ignored.has(f));
  for (let i = 0; i < check.length; i += 32) {
    const { stdout } = await git(["--literal-pathspecs", "ls-files", "-t", "-z", "--", ...check.slice(i, i + 32)], { cwd: root });
    for (const e of stdout.toString().split("\0")) if (e.startsWith("S ")) ignored.add(e.slice(2));
  }
  return new Set(check.filter((f) => !ignored.has(f)));
}

export async function checkMemory(root: string, store: TopicStore): Promise<string[]> {
  const pkgFile = path.join(root, "package.json");
  const manifest = (await stat(pkgFile))?.isFile() ? JSON.parse(await fs.readFile(pkgFile, "utf8")) : undefined;
  const workspace = Boolean(manifest?.workspaces || await stat(path.join(root, "pnpm-workspace.yaml")));
  const scripts = manifest ? new Set(Object.keys(manifest.scripts ?? {})) : undefined;
  const refs = (await store.bodies()).flatMap(({ slug, content }) => Array.from(new Set(codeSpans(content)), (text) => ({ slug, text, file: repoFile(text, workspace), script: SCRIPT.exec(text)?.[1] })));
  const missing = await missingInCheckout(root, [...new Set(refs.flatMap((r) => (r.file ? [r.file] : [])))]);
  return refs.filter(({ file, script }) => (file ? missing.has(file) : script && !workspace && scripts && !scripts.has(script)))
    .map(({ slug, text }) => `${slug}.md: ${text} — not found in the current checkout`);
}

function* markdownLinks(body: string) {
  let fence: string | undefined;
  for (const line of body.split(/\r?\n/)) {
    const d = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (d && (!fence || (d[1][0] === fence[0] && d[1].length >= fence.length && !d[2].trim()))) { fence = fence ? undefined : d[1]; continue; }
    if (fence || /^(?: {4}|\t)/.test(line)) continue;
    for (const m of line.matchAll(/\]\(([^)\r\n]+)\)/g)) {
      const target = (m[1] ?? "").trim().split(/\s+/)[0]?.replace(/^<|>$/g, "") ?? "";
      if (target) yield target;
    }
  }
}

export async function checkBundledSkillLinks(skillStore: SkillStore, labelPrefix = "skills"): Promise<string[]> {
  const summaries = await skillStore.list();
  const findings: string[] = [];
  for (const summary of summaries) {
    const skill = await skillStore.read(summary.name);
    if (!skill) continue;
    const bundleFiles = new Set(skill.files.keys());

    const seenLinks = new Set<string>();
    for (const rawTarget of markdownLinks(skill.instructions)) {
      const withoutHash = rawTarget.split("#")[0] ?? "";
      const normalized = withoutHash.startsWith("./") ? withoutHash.slice(2) : withoutHash;
      const top = normalized.split("/")[0] ?? "";
      if (!(SKILL_ATTACHMENT_DIRS as readonly string[]).includes(top) || seenLinks.has(normalized)) continue;
      seenLinks.add(normalized);
      if (!bundleFiles.has(normalized)) {
        findings.push(`${labelPrefix}/${skill.name}/SKILL.md: ${rawTarget} — missing bundled skill file`);
      }
    }

    for (const text of new Set(codeSpans(skill.instructions))) {
      const normalized = text.startsWith("./") ? text.slice(2) : text;
      if (bundleFiles.has(normalized)) continue;
      const top = normalized.split("/")[0] ?? "";
      if ((SKILL_ATTACHMENT_DIRS as readonly string[]).includes(top) && normalized.includes("/") && top !== "scripts") {
        findings.push(`${labelPrefix}/${skill.name}/SKILL.md: ${text} — missing bundled skill file`);
      }
    }
  }
  return findings;
}

export async function checkSkillRefs(root: string, skillStore: SkillStore): Promise<string[]> {
  const pkgFile = path.join(root, "package.json");
  const manifest = (await stat(pkgFile))?.isFile() ? JSON.parse(await fs.readFile(pkgFile, "utf8")) : undefined;
  const workspace = Boolean(manifest?.workspaces || await stat(path.join(root, "pnpm-workspace.yaml")));
  const scripts = manifest ? new Set(Object.keys(manifest.scripts ?? {})) : undefined;

  const summaries = await skillStore.list();
  const findings = await checkBundledSkillLinks(skillStore);
  const checkoutRefs: Array<{ skill: string; text: string; file?: string; script?: string }> = [];

  for (const summary of summaries) {
    const skill = await skillStore.read(summary.name);
    if (!skill) continue;
    const bundleFiles = new Set(skill.files.keys());

    for (const text of new Set(codeSpans(skill.instructions))) {
      const normalized = text.startsWith("./") ? text.slice(2) : text;
      if (bundleFiles.has(normalized)) continue;
      const top = normalized.split("/")[0] ?? "";
      if ((SKILL_ATTACHMENT_DIRS as readonly string[]).includes(top) && normalized.includes("/") && top !== "scripts") continue;
      checkoutRefs.push({
        skill: skill.name,
        text,
        file: repoFile(text, workspace),
        script: SCRIPT.exec(text)?.[1],
      });
    }
  }

  const missing = await missingInCheckout(root, [...new Set(checkoutRefs.flatMap((r) => (r.file ? [r.file] : [])))]);
  for (const { skill, text, file, script } of checkoutRefs) {
    if (file ? missing.has(file) : script && !workspace && scripts && !scripts.has(script)) {
      findings.push(`skills/${skill}/SKILL.md: ${text} — not found in the current checkout`);
    }
  }
  return findings;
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
