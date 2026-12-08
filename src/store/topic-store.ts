import fs from "node:fs/promises";
import path from "node:path";
import { scanContent } from "./content-scanner.js";
import type { BatchFileWrite, MemoryHistory } from "./memory-history.js";
import { withMarkdownMutationLock } from "./markdown-mutation-lock.js";

const SLUG = /^(?=.{1,80}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;
const HEADER = /^---\r?\nsummary: (.*?)\r?\nupdated: (\d{4}-\d{2}-\d{2})\r?\n---\r?\n/;

interface Topic { slug: string; summary: string; updated: string; content: string; raw: string }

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
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function atomicWrite(file: string, text: string): Promise<void> {
  const dir = await fs.mkdtemp(path.join(path.dirname(file), ".tmp-topic-"));
  const temp = path.join(dir, "write.tmp");
  try {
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
    if (lines.length + 2 > 100 || chars + line.length + omitted.length + 2 > 3000) {
      lines.push(omitted);
      break;
    }
    lines.push(line);
    chars += line.length + 1;
  }
  return `${lines.join("\n")}\n`;
}

export function searchTerms(query: string): string[] {
  const segments = query.normalize("NFKC").toLowerCase().match(/\p{Script=Han}+|[^\s\p{Script=Han}]+/gu) ?? [];
  const terms = [...new Set(segments.flatMap(segment => {
    const chars = [...segment];
    if (chars.length < 3 || !/^\p{Script=Han}/u.test(segment)) return [segment];
    return [segment, ...chars.slice(1).map((char, i) => chars[i] + char)];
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
      const entries = await fs.readdir(this.topicsDir, { withFileTypes: true });
      return entries.filter(e => e.isFile() && e.name.endsWith(".md"))
        .map(e => e.name.slice(0, -3)).filter(s => SLUG.test(s) && !RESERVED.test(s)).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return [];
    }
  }

  private async load(slug: string): Promise<Topic | undefined> {
    const raw = await optionalFile(this.file(slug));
    if (raw === undefined) return;
    const header = HEADER.exec(raw);
    if (!header) throw new Error(`Invalid topic header in ${slug}.md`);
    const summary = header[1].startsWith('"') ? JSON.parse(header[1]) : header[1];
    if (typeof summary !== "string") throw new Error(`Invalid summary in ${slug}.md`);
    return { slug, summary: checkSummary(summary), updated: header[2], content: raw.slice(header[0].length), raw };
  }

  private async topics(): Promise<Topic[]> {
    return (await Promise.all((await this.slugs()).map(slug => this.load(slug)))).filter(topic => topic !== undefined);
  }

  async index(): Promise<string> {
    const topics = await this.topics();
    const saved = await optionalFile(this.indexFile);
    if (!topics.length && saved === undefined) return "";
    const current = formatIndex(topics);
    if (current === saved) return topics.length ? current : "";
    // The generated mirror can lag after manual edits or an interrupted write.
    return withMarkdownMutationLock(this.indexFile, async () => {
      const latest = await this.topics();
      const index = formatIndex(latest);
      await atomicWrite(this.indexFile, index);
      return latest.length ? index : "";
    });
  }

  async read(input: string): Promise<string> {
    const slug = topicSlug(input);
    const topic = await this.load(slug);
    if (topic) return topic.raw;
    const slugs = await this.slugs();
    throw new Error(`Topic "${slug}" not found. Available: ${slugs.join(", ") || "(none)"}.`);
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
    const header = ["---", `summary: ${JSON.stringify(normalized)}`, `updated: ${new Date().toISOString().slice(0, 10)}`, "---", ""].join(eol);
    return header + content;
  }

  private async save(slug: string, summary: string, content: string, eol = "\n"): Promise<void> {
    await atomicWrite(this.file(slug), this.formatTopic(summary, content, eol));
  }

  async planBatch(operations: TopicBatchOperation[]): Promise<BatchFileWrite[]> {
    if (operations.length > 5) throw new Error("Auto-Dream allows at most 5 topic operations per batch.");
    const existingSlugs = new Set(await this.slugs());
    const seen = new Set<string>();
    const writes: BatchFileWrite[] = [];
    let finalCount = existingSlugs.size;
    for (const op of operations) {
      const slug = topicSlug(op.topic);
      if (seen.has(slug)) throw new Error(`Duplicate topic "${slug}" in Dream batch.`);
      seen.add(slug);
      if (op.action === "write") {
        if (existingSlugs.has(slug) || await optionalFile(this.file(slug)) !== undefined) {
          throw new Error(`Topic "${slug}" already exists; use patch instead of write.`);
        }
        finalCount++;
        if (finalCount > 30) throw new Error("Scope would exceed 30 topics.");
        if (op.content.length > 4000) throw new Error("Keep topic content at or below 4,000 characters.");
        writes.push({ file: this.file(slug), content: this.formatTopic(op.summary, op.content) });
      } else {
        if (!op.oldText) throw new Error("old_text is required.");
        const topic = await this.load(slug);
        if (!topic) throw new Error(`Topic "${slug}" not found.`);
        const eol = topic.raw.startsWith("---\r\n") ? "\r\n" : "\n";
        const body = topic.content.replaceAll("\r\n", "\n");
        const oldFragment = op.oldText.replaceAll("\r\n", "\n");
        const replacement = op.newText.replaceAll("\r\n", "\n");
        const at = body.indexOf(oldFragment);
        if (at < 0) throw new Error(`old_text did not match in "${slug}".`);
        if (body.indexOf(oldFragment, at + 1) >= 0) throw new Error(`old_text matched more than once in "${slug}".`);
        const content = body.slice(0, at) + replacement + body.slice(at + oldFragment.length);
        if (content.length > 4000 && content.length > body.length) throw new Error("Keep topic content at or below 4,000 characters.");
        writes.push({ file: this.file(slug), content: this.formatTopic(op.summary ?? topic.summary, content.replaceAll("\n", eol), eol) });
      }
    }
    return writes;
  }

  async create(input: string, summary: string, content: string): Promise<string> {
    const slug = topicSlug(input);
    await this.mutate(slug, "write", async () => {
      if (await optionalFile(this.file(slug)) !== undefined) throw new Error("Topic already exists; use memory_read and memory_patch.");
      const count = (await this.slugs()).length;
      if (count >= 30) throw new Error("Scope has 30 topics. Update or remove an existing topic first.");
      if (content.length > 4000) throw new Error("Keep topic content at or below 4,000 characters.");
      await this.save(slug, summary, content);
    });
    return slug;
  }

  async patch(input: string, oldText: string, newText: string, summary?: string): Promise<string> {
    const slug = topicSlug(input);
    if (!oldText) throw new Error("old_text is required.");
    await this.mutate(slug, "patch", async () => {
      const topic = await this.load(slug);
      if (!topic) throw new Error("Topic not found; use memory_read to list topics.");
      const eol = topic.raw.startsWith("---\r\n") ? "\r\n" : "\n";
      const body = topic.content.replaceAll("\r\n", "\n");
      const oldFragment = oldText.replaceAll("\r\n", "\n");
      const replacement = newText.replaceAll("\r\n", "\n");
      const at = body.indexOf(oldFragment);
      if (at < 0) throw new Error("old_text did not match; read the current topic and retry.");
      if (body.indexOf(oldFragment, at + 1) >= 0) throw new Error("old_text matched more than once; provide more context.");
      const content = body.slice(0, at) + replacement + body.slice(at + oldFragment.length);
      if (content.length > 4000 && content.length > body.length) throw new Error("Keep topic content at or below 4,000 characters.");
      await this.save(slug, summary ?? topic.summary, content.replaceAll("\n", eol), eol);
    });
    return slug;
  }

  async delete(input: string): Promise<string> {
    const slug = topicSlug(input);
    await this.mutate(slug, "delete", async () => {
      try { await fs.unlink(this.file(slug)); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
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
      const normalized = [slug, summary, content].map(s => s.normalize("NFKC").toLowerCase());
      const weights = [6, 5, 2];
      const scores = terms.map(term => normalized.reduce((n, field, i) => n + (field.includes(term) ? weights[i] : 0), 0));
      const coverage = scores.filter(Boolean).length;
      if (!coverage) continue;
      const body = normalized[2];
      const at = Math.max(0, Math.min(...terms.map(t => body.indexOf(t)).filter(i => i >= 0), content.length) - 40);
      matches.push({ slug, summary, updated, snippet: content.slice(at, at + 200).trim(), score: coverage * 20 + scores.reduce((a,b) => a+b, 0) });
    }
    return matches;
  }
}
