import fs from "node:fs/promises";
import path from "node:path";
import { git, GitUnavailableError } from "../store/local-git.js";
import type { TopicStore } from "../store/topic-store.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { checkoutRoot } from "../project.js";

const GENERATED = new Set(["node_modules", "dist", "build", "out", "coverage", "target", ".next", ".turbo", ".cache"]);
const ROOT_DIRS = new Set(["src", "lib", "scripts", "docs", "test", "tests", "packages", "apps", "config"]);
const SCRIPT = /^npm run ([a-zA-Z0-9][a-zA-Z0-9_.:-]*)$/;

async function stat(file: string) {
  try { return await fs.lstat(file); }
  catch (error) { if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; }
}

function* codeSpans(body: string) {
  let fence: string | undefined;
  for (const line of body.split(/\r?\n/)) {
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (delimiter && (!fence || (delimiter[1][0] === fence[0] && delimiter[1].length >= fence.length && !delimiter[2].trim()))) {
      fence = fence ? undefined : delimiter[1];
      continue;
    }
    if (fence || /^(?: {4}|\t)/.test(line)) continue;
    for (const match of line.matchAll(/(?<![\\`])`([^`\r\n]+)`(?!`)/g)) yield match[1];
  }
}

function repoFile(text: string, workspace: boolean): string | undefined {
  const explicit = text.startsWith("./");
  const file = explicit ? text.slice(2) : text;
  if (file.length > 240 || !/^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/.test(file)) return;
  const parts = file.split("/");
  if (parts.some(part => part === "." || part === ".." || part.toLowerCase() === ".git" || GENERATED.has(part.toLowerCase()))) return;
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

async function rootPackage(root: string) {
  const file = path.join(root, "package.json");
  const manifest = (await stat(file))?.isFile() ? JSON.parse(await fs.readFile(file, "utf8")) : undefined;
  const workspace = Boolean(manifest?.workspaces || await stat(path.join(root, "pnpm-workspace.yaml")));
  return { scripts: manifest ? new Set(Object.keys(manifest.scripts ?? {})) : undefined, workspace };
}

async function missingInCheckout(root: string, files: string[]) {
  const missing: string[] = [];
  for (const file of files) if (await missingFile(root, file)) missing.push(file);
  if (!missing.length) return new Set<string>();
  const gitmodules = await stat(path.join(root, ".gitmodules"));
  const submodules = gitmodules?.isFile() ? (await git(["config", "--null", "--file", ".gitmodules", "--get-regexp", "^submodule\\..*\\.path$"], { cwd: root, accept: [1] })).stdout
    .toString().split("\0").filter(Boolean).map(entry => entry.slice(entry.indexOf("\n") + 1)) : [];
  const candidates = missing.filter(file => !submodules.some(submodule => file === submodule || file.startsWith(`${submodule}/`)));
  if (!candidates.length) return new Set<string>();
  const ignored = new Set((await git(["check-ignore", "--no-index", "--stdin", "-z"], {
    cwd: root, input: Buffer.from(candidates.join("\0") + "\0"), accept: [1],
  })).stdout.toString().split("\0"));
  const check = candidates.filter(file => !ignored.has(file));
  // A tracked file absent because of sparse checkout isn't a missing reference.
  for (let i = 0; i < check.length; i += 32) {
    const { stdout } = await git(["--literal-pathspecs", "ls-files", "-t", "-z", "--", ...check.slice(i, i + 32)], { cwd: root });
    for (const entry of stdout.toString().split("\0")) if (entry.startsWith("S ")) ignored.add(entry.slice(2));
  }
  return new Set(check.filter(file => !ignored.has(file)));
}

export async function checkMemory(root: string, store: TopicStore): Promise<string[]> {
  const { scripts, workspace } = await rootPackage(root);
  const references = (await store.bodies()).flatMap(({ slug, content }) => Array.from(new Set(codeSpans(content)), text => ({ slug, text, file: repoFile(text, workspace), script: SCRIPT.exec(text)?.[1] })));
  const files = [...new Set(references.flatMap(ref => ref.file ? [ref.file] : []))];
  const missing = await missingInCheckout(root, files);
  return references.filter(({ file, script }) => file ? missing.has(file) : script && !workspace && scripts && !scripts.has(script))
    .map(({ slug, text }) => `${slug}.md: ${text} — not found in the current checkout`);
}

export function registerMemoryCheckCommand(pi: Pick<ExtensionAPI, "registerCommand">, projectFor: (cwd: string) => { store: TopicStore } | undefined): void {
  pi.registerCommand("memory-check", {
    description: "Check explicit project memory references in the current checkout (local and read-only)",
    handler: async (args, ctx) => {
      if (args.trim()) {
        ctx.ui.notify("Usage: /memory-check", "warning");
        return;
      }
      try {
        const root = checkoutRoot(await fs.realpath(ctx.cwd));
        const project = root && projectFor(root);
        if (!root || !project) {
          ctx.ui.notify("Run /memory-check from a project Git worktree.", "warning");
          return;
        }
        const findings = await checkMemory(root, project.store);
        ctx.ui.notify(findings.length ? findings.join("\n") : "No missing references found in the current checkout.", "info");
      } catch (error) {
        ctx.ui.notify(error instanceof GitUnavailableError ? "Git is not available on PATH. /memory-check could not verify which paths are ignored." : String(error), "error");
      }
    },
  });
}
