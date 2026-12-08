import fs from "node:fs/promises";
import path from "node:path";
import { scanContent } from "./content-scanner.js";
import type { BatchFileWrite, MemoryHistory } from "./memory-history.js";
import { withMarkdownMutationLock } from "./markdown-mutation-lock.js";

const SLUG = /^(?=.{1,80}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;
const HEADER = /^---\r?\nsummary: (.*?)\r?\nupdated: (\d{4}-\d{2}-\d{2})\r?\n---\r?\n/;

interface Topic { slug: string; summary: string; updated: string; content: string; raw: string; }

export type TopicBatchOperation =
  | { action: "write"; topic: string; summary: string; content: string }
  | { action: "patch"; topic: string; oldText: string; newText: string; summary?: string };

function topicSlug(input: string): string {
  const slug = input.trim().toLowerCase().replace(/\.md$/, "").replace(/[ _]+/g, "-");
  if (!SLUG.test(slug) || RESERVED.test(slug)) throw new Error("Use an ASCII kebab-case topic name, for example build-and-ci.");
  return slug;
}

function checkSummary(summary: string): string {
  if (!summary.trim() || summary.length > 120 || /[\r\n\u2028\u2029]/.test(summary)) {
    throw new Error("Summary must be a nonempty line of at most 120 characters.");
  }
  const blocked = scanContent(summary);
  if (blocked) throw new Error(blocked);
  return summary.trim();
}

export async function optionalFile(file: string): Promise<string | undefined> {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile()) throw new Error(`Not a regular memory file: ${file}`);
    return await fs.readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

export async function atomicWrite(file: string, text: string): Promise<void> {
  const dir = await fs.mkdtemp(path.join(path.dirname(file), ".tmp-topic-"));
  try {
    const temp = path.join(dir, "write.tmp");
    await fs.writeFile(temp, text, "utf8");
    await fs.rename(temp, file);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function formatIndex(topics: Topic[]): string {
  const lines = ["# Memory Index", ""];
  let chars = lines.join("\n").length + 1;
  const sorted = topics.slice().sort((a, b) => b.updated.localeCompare(a.updated) || a.slug.localeCompare(b.slug));
  for (const [i, topic] of sorted.entries()) {
    const line = `- \`${topic.slug}.md\`: ${topic.summary}`;
    const omitted = `… ${sorted.length - i} more topics omitted; use memory_search.`;
    if (lines.length + 2 > 100 || chars + line.length + omitted.length + 2 > 3000) { lines.push(omitted); break; }
    lines.push(line);
    chars += line.length + 1;
  }
  return `${lines.join("\n")}\n`;
}

export function searchTerms(query: string): string[] {
  const segments = query.normalize("NFKC").toLowerCase().match(/\p{Script=Han}+|[^\s\p{Script=Han}]+/gu) ?? [];
  const terms = [...new Set(segments.flatMap((seg) => {
    const chars = [...seg];
    return chars.length < 3 || !/^\p{Script=Han}/u.test(seg) ? [seg] : [seg, ...chars.slice(1).map((c, i) => chars[i] + c)];
  }))];
  if (!terms.length) throw new Error("Query is required.");
  return terms;
}

export class TopicStore {
  readonly standingFile: string;
  private readonly indexFile: string;
  private readonly topicsDir: string;

  constructor(dir: string, private readonly history?: MemoryHistory) {
    this.standingFile = path.join(dir, "STANDING.md");
    this.indexFile = path.join(dir, "MEMORY.md");
    this.topicsDir = path.join(dir, "topics");
  }

  private file(slug: string): string { return path.join(this.topicsDir, `${slug}.md`); }

  private async slugs(): Promise<string[]> {
    try {
      return (await fs.readdir(this.topicsDir, { withFileTypes: true }))
        .filter((e) => e.isFile() && e.name.endsWith(".md"))
        .map((e) => e.name.slice(0, -3)).filter((s) => SLUG.test(s) && !RESERVED.test(s)).sort();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      return [];
    }
  }

  private async load(slug: string): Promise<Topic | undefined> {
    const raw = await optionalFile(this.file(slug));
    if (raw === undefined) return;
    const h = HEADER.exec(raw);
    if (!h) throw new Error(`Invalid topic header in ${slug}.md`);
    const summary = h[1].startsWith('"') ? JSON.parse(h[1]) : h[1];
    if (typeof summary !== "string") throw new Error(`Invalid summary in ${slug}.md`);
    return { slug, summary: checkSummary(summary), updated: h[2], content: raw.slice(h[0].length), raw };
  }

  private async topics(): Promise<Topic[]> {
    return (await Promise.all((await this.slugs()).map((s) => this.load(s)))).filter((t): t is Topic => t !== undefined);
  }

  async index(): Promise<string> {
    const topics = await this.topics();
    const saved = await optionalFile(this.indexFile);
    if (!topics.length && saved === undefined) return "";
    const current = formatIndex(topics);
    if (current === saved) return topics.length ? current : "";
    return withMarkdownMutationLock(this.indexFile, async () => {
      const latest = await this.topics();
      const idx = formatIndex(latest);
      await atomicWrite(this.indexFile, idx);
      return latest.length ? idx : "";
    });
  }

  async read(input: string): Promise<string> {
    const slug = topicSlug(input);
    const topic = await this.load(slug);
    if (topic) return topic.raw;
    throw new Error(`Topic "${slug}" not found. Available: ${(await this.slugs()).join(", ") || "(none)"}.`);
  }

  private async mutate(slug: string, action: string, fn: () => Promise<void>): Promise<void> {
    const write = async () => {
      await fs.mkdir(this.topicsDir, { recursive: true });
      await withMarkdownMutationLock(this.indexFile, async () => {
        await fn();
        await atomicWrite(this.indexFile, formatIndex(await this.topics()));
      });
    };
    return this.history ? this.history.mutate(this.file(slug), action, write) : write();
  }

  private formatTopic(summary: string, content: string, eol = "\n"): string {
    if (!content.trim()) throw new Error("Content cannot be empty; use memory_delete instead.");
    const normalized = checkSummary(summary);
    const blocked = scanContent(content);
    if (blocked) throw new Error(blocked);
    return ["---", `summary: ${JSON.stringify(normalized)}`, `updated: ${new Date().toISOString().slice(0, 10)}`, "---", ""].join(eol) + content;
  }

  private applyPatch(topic: Topic, oldText: string, newText: string, summary: string | undefined, batch: boolean): string {
    const eol = topic.raw.startsWith("---\r\n") ? "\r\n" : "\n";
    const body = topic.content.replaceAll("\r\n", "\n");
    const oldFrag = oldText.replaceAll("\r\n", "\n");
    const at = body.indexOf(oldFrag);
    if (at < 0) throw new Error(batch ? `old_text did not match in "${topic.slug}".` : "old_text did not match; read the current topic and retry.");
    if (body.indexOf(oldFrag, at + 1) >= 0) throw new Error(batch ? `old_text matched more than once in "${topic.slug}".` : "old_text matched more than once; provide more context.");
    const content = body.slice(0, at) + newText.replaceAll("\r\n", "\n") + body.slice(at + oldFrag.length);
    if (content.length > 4000 && content.length > body.length) throw new Error("Keep topic content at or below 4,000 characters.");
    return this.formatTopic(summary ?? topic.summary, content.replaceAll("\n", eol), eol);
  }

  async planBatch(operations: TopicBatchOperation[]): Promise<BatchFileWrite[]> {
    if (operations.length > 5) throw new Error("Auto-Dream allows at most 5 topic operations per batch.");
    const existing = new Set(await this.slugs()), seen = new Set<string>(), writes: BatchFileWrite[] = [];
    let finalCount = existing.size;
    for (const op of operations) {
      const slug = topicSlug(op.topic);
      if (seen.has(slug)) throw new Error(`Duplicate topic "${slug}" in Dream batch.`);
      seen.add(slug);
      if (op.action === "write") {
        if (existing.has(slug) || await optionalFile(this.file(slug)) !== undefined) throw new Error(`Topic "${slug}" already exists; use patch instead of write.`);
        if (++finalCount > 30) throw new Error("Scope would exceed 30 topics.");
        if (op.content.length > 4000) throw new Error("Keep topic content at or below 4,000 characters.");
        writes.push({ file: this.file(slug), content: this.formatTopic(op.summary, op.content) });
      } else {
        if (!op.oldText) throw new Error("old_text is required.");
        const topic = await this.load(slug);
        if (!topic) throw new Error(`Topic "${slug}" not found.`);
        writes.push({ file: this.file(slug), content: this.applyPatch(topic, op.oldText, op.newText, op.summary, true) });
      }
    }
    return writes;
  }

  async create(input: string, summary: string, content: string): Promise<string> {
    const slug = topicSlug(input);
    await this.mutate(slug, "write", async () => {
      if (await optionalFile(this.file(slug)) !== undefined) throw new Error("Topic already exists; use memory_read and memory_patch.");
      if ((await this.slugs()).length >= 30) throw new Error("Scope has 30 topics. Update or remove an existing topic first.");
      if (content.length > 4000) throw new Error("Keep topic content at or below 4,000 characters.");
      await atomicWrite(this.file(slug), this.formatTopic(summary, content));
    });
    return slug;
  }

  async patch(input: string, oldText: string, newText: string, summary?: string): Promise<string> {
    const slug = topicSlug(input);
    if (!oldText) throw new Error("old_text is required.");
    await this.mutate(slug, "patch", async () => {
      const topic = await this.load(slug);
      if (!topic) throw new Error("Topic not found; use memory_read to list topics.");
      await atomicWrite(this.file(slug), this.applyPatch(topic, oldText, newText, summary, false));
    });
    return slug;
  }

  async delete(input: string): Promise<string> {
    const slug = topicSlug(input);
    await this.mutate(slug, "delete", async () => {
      try { await fs.unlink(this.file(slug)); }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        throw new Error("Topic not found; use memory_read to list topics.");
      }
    });
    return slug;
  }

  async bodies(): Promise<{ slug: string; content: string }[]> {
    return (await this.topics()).map(({ slug, content }) => ({ slug, content }));
  }

  async search(terms: string[]) {
    const matches = [];
    for (const { slug, summary, updated, content } of await this.topics()) {
      const norm = [slug, summary, content].map((s) => s.normalize("NFKC").toLowerCase());
      const scores = terms.map((t) => norm.reduce((n, f, i) => n + (f.includes(t) ? [6, 5, 2][i] : 0), 0));
      const coverage = scores.filter(Boolean).length;
      if (!coverage) continue;
      const at = Math.max(0, Math.min(...terms.map((t) => norm[2].indexOf(t)).filter((i) => i >= 0), content.length) - 40);
      matches.push({ slug, summary, updated, snippet: content.slice(at, at + 200).trim(), score: coverage * 20 + scores.reduce((a, b) => a + b, 0) });
    }
    return matches;
  }
}
