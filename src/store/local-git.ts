import { execFile } from "node:child_process";
import { devNull } from "node:os";

export class GitUnavailableError extends Error {
  constructor() { super("Git is not available on PATH. Install Git to use local memory history."); }
}

export function gitEnvironment(isolated = false): NodeJS.ProcessEnv {
  // Do not inherit an index, worktree, or injected Git config from the caller.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  Object.assign(env, { LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" });
  if (isolated) Object.assign(env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : devNull });
  return env;
}

export function git(args: string[], options: { cwd?: string; isolated?: boolean; input?: Buffer; accept?: number[] } = {}) {
  return new Promise<{ stdout: Buffer; code: number }>((resolve, reject) => {
    const child = execFile("git", args, {
      cwd: options.cwd, env: gitEnvironment(options.isolated), windowsHide: true, encoding: "buffer", timeout: 10_000, maxBuffer: 16 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (!error) return resolve({ stdout, code: 0 });
      if (error.code === "ENOENT") return reject(new GitUnavailableError());
      if (typeof error.code === "number" && options.accept?.includes(error.code)) return resolve({ stdout, code: error.code });
      reject(new Error(stderr.toString("utf8").trim() || error.message, { cause: error }));
    });
    child.stdin?.on("error", error => {
      if ((error as NodeJS.ErrnoException).code !== "EPIPE") reject(error);
    });
    child.stdin?.end(options.input);
  });
}
