import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

export const BENCHMARK_VERSION = "2.0.0";
export const REPO_ROOT = path.resolve(import.meta.dirname, "..");
export const RESULTS_DIR = path.join(import.meta.dirname, "results");
export type BenchmarkKind = "deterministic" | "llm" | "arena";

export function reportHeader<K extends BenchmarkKind>(kind: K) {
  const git = (args: string[]) => spawnSync("git", args, {
    cwd: REPO_ROOT, encoding: "utf8", windowsHide: true, timeout: 5000,
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))), GIT_OPTIONAL_LOCKS: "0" },
  });
  const head = git(["rev-parse", "--short=12", "HEAD"]);
  const status = head.status === 0 ? git(["status", "--porcelain", "--untracked-files=normal"]) : undefined;
  return {
    benchmarkVersion: BENCHMARK_VERSION,
    kind,
    meta: {
      timestamp: new Date().toISOString(),
      gitSha: head.status === 0 ? head.stdout.trim() : "unknown",
      gitDirty: status?.status === 0 ? Boolean(status.stdout) : null,
      nodeVersion: process.version,
    },
  };
}

type ReportHeader = ReturnType<typeof reportHeader>;

type RedactText = (text: string) => string;

export async function writeJson(file: string, value: unknown, flag = "w", redact?: RedactText): Promise<void> {
  const replacer = redact && ((_key: string, node: unknown) => {
    if (typeof node === "string") return redact(node);
    if (node && typeof node === "object" && !Array.isArray(node)) {
      return Object.fromEntries(Object.entries(node).map(([key, field]) => [redact(key), field]));
    }
    return node;
  });
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(value, replacer, 2)}\n`, { encoding: "utf8", flag });
}

export async function saveReport<R extends ReportHeader>(report: R, dir = RESULTS_DIR, redact?: RedactText): Promise<string> {
  const { timestamp, gitSha } = report.meta;
  const file = path.resolve(dir, `${timestamp.replaceAll(":", "-")}-${gitSha}-${report.kind}.json`);
  await writeJson(file, report, "wx", redact);
  return file;
}

export function positiveInteger(value: string, name: string): number {
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < 1) throw new Error(`${name} must be a positive integer.`);
  return n;
}
