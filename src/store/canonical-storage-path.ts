import fs from "node:fs";
import path from "node:path";

export function canonicalStoragePathSync(filePath: string): string {
  const input = path.resolve(filePath);
  const split = (p: string) => { const root = path.parse(p).root; return { root, parts: p.slice(root.length).split(path.sep).filter(Boolean) }; };
  let { root, parts } = split(input);
  let current = root;
  let depth = 0;

  while (parts.length > 0) {
    const part = parts.shift()!;
    const candidate = path.join(current, part);
    let state: fs.Stats;
    try { state = fs.lstatSync(candidate); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      return path.join(fs.realpathSync.native(current), part, ...parts);
    }
    if (!state.isSymbolicLink()) { current = candidate; continue; }
    if (depth++ >= 40) throw Object.assign(new Error(`Symbolic link loop detected while resolving ${input}`), { code: "ELOOP" });
    const next = split(path.resolve(path.dirname(candidate), fs.readlinkSync(candidate)));
    root = current = next.root;
    parts = [...next.parts, ...parts];
  }
  return fs.realpathSync.native(current);
}
