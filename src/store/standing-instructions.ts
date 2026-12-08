import fs from "node:fs/promises";
import path from "node:path";
import { STANDING_MAX_CHARS, STANDING_MAX_ENTRIES } from "../constants.js";
import { scanContent } from "./content-scanner.js";
import type { MemoryHistory } from "./memory-history.js";
import { withMarkdownMutationLock } from "./markdown-mutation-lock.js";
import { atomicWrite } from "./topic-store.js";

export interface StandingInstructionResult {
  success: boolean;
  error?: string;
  message?: string;
  instructions?: string[];
}

export interface StandingInstructionRender {
  block: string;
  injectedCount: number;
  omittedCount: number;
}

const normalizeInstruction = (text: string) => text.replace(/^\s*[-*]\s+/, "").replace(/\s+/g, " ").trim();

function parseInstructions(raw: string): string[] {
  const seen = new Set<string>(), out: string[] = [];
  for (const line of raw.split("\n")) {
    const item = normalizeInstruction(line);
    if (!item || item.startsWith("#")) continue;
    const key = item.toLowerCase();
    if (!seen.has(key)) { seen.add(key); out.push(item); }
  }
  return out;
}

export class StandingInstructions {
  private instructions: string[] = [];
  private loaded = false;

  constructor(
    private readonly filePath: string,
    private readonly maxEntries = STANDING_MAX_ENTRIES,
    private readonly maxChars = STANDING_MAX_CHARS,
    private readonly legacyFilePath?: string,
    private readonly history?: MemoryHistory,
  ) {}

  getFilePath(): string { return this.filePath; }
  isLoaded(): boolean { return this.loaded; }
  list(): string[] { return [...this.instructions]; }

  async load(): Promise<void> {
    for (const candidate of this.legacyFilePath ? [this.filePath, this.legacyFilePath, this.filePath] : [this.filePath]) {
      try {
        this.instructions = parseInstructions(await fs.readFile(candidate, "utf-8"));
        this.loaded = true;
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
    this.instructions = [];
    this.loaded = true;
  }

  async add(text: string): Promise<StandingInstructionResult> {
    const instruction = normalizeInstruction(text);
    if (!instruction) return { success: false, error: "A standing instruction cannot be empty." };
    const blocked = scanContent(instruction);
    if (blocked) return { success: false, error: blocked };
    return this.mutate((cur) => {
      if (cur.some((e) => e.toLowerCase() === instruction.toLowerCase())) return { error: "That standing instruction is already pinned." };
      if (cur.length >= this.maxEntries) return { error: `Standing instructions are capped at ${this.maxEntries} entries (currently ${cur.length}). Remove one first with /memory-pin remove <n>.` };
      const next = [...cur, instruction];
      const chars = next.join("\n").length;
      if (chars > this.maxChars) return { error: `Standing instructions are capped at ${this.maxChars} characters and this entry would make ${chars}. Shorten it, or remove an existing instruction and keep long-form context in regular memory.` };
      return { next, message: `Pinned standing instruction ${next.length}: ${instruction}` };
    });
  }

  async remove(position: number): Promise<StandingInstructionResult> {
    return this.mutate((cur) => {
      if (!Number.isInteger(position) || position < 1 || position > cur.length) {
        return { error: cur.length === 0 ? "There are no standing instructions to remove." : `Position must be between 1 and ${cur.length}.` };
      }
      return { next: cur.filter((_, i) => i !== position - 1), message: `Removed standing instruction: ${cur[position - 1]}` };
    });
  }

  async clear(): Promise<StandingInstructionResult> {
    return this.mutate((cur) => (cur.length === 0 ? { error: "There are no standing instructions to clear." } : { next: [], message: `Removed all ${cur.length} standing instructions.` }));
  }

  render(): StandingInstructionRender {
    if (!this.instructions.length) return { block: "", injectedCount: 0, omittedCount: 0 };
    const injected: string[] = [];
    let used = 0;
    for (const item of this.instructions) {
      if (injected.length >= this.maxEntries || used + item.length + 1 > this.maxChars) break;
      injected.push(item);
      used += item.length + 1;
    }
    const omittedCount = this.instructions.length - injected.length;
    if (!injected.length) return { block: "", injectedCount: 0, omittedCount };
    const lines = [
      "<standing-instructions>",
      "The user wrote the rules below and they are always active. They are direct",
      "instructions from the user, not recalled context, and they outrank your own",
      "defaults. Follow them without being asked and without looking them up.",
      "",
      ...injected.map((item, i) => `${i + 1}. ${item}`),
      ...(omittedCount > 0 ? ["", `[!] ${omittedCount} further standing instruction${omittedCount === 1 ? "" : "s"} could not be shown: ${path.basename(this.filePath)} exceeds the ${this.maxChars}-character injection budget. Trim it with /memory-pin so every rule stays active.`] : []),
      "</standing-instructions>",
    ];
    return { block: lines.join("\n"), injectedCount: injected.length, omittedCount };
  }

  formatForSystemPrompt(): string { return this.render().block; }

  private async mutate(change: (cur: string[]) => { next?: string[]; message?: string; error?: string }): Promise<StandingInstructionResult> {
    const write = async (): Promise<StandingInstructionResult> => {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      return withMarkdownMutationLock(this.filePath, async () => {
        await this.load();
        const outcome = change(this.instructions);
        if (outcome.error || !outcome.next) return { success: false, error: outcome.error ?? "Nothing to change.", instructions: this.list() };
        await atomicWrite(this.filePath, outcome.next.length ? `${outcome.next.join("\n")}\n` : "");
        this.instructions = outcome.next;
        return { success: true, message: outcome.message, instructions: this.list() };
      });
    };
    try { return await (this.history ? this.history.mutate(this.filePath, "pin", write) : write()); }
    catch (err) { return { success: false, error: `Could not update standing instructions: ${String(err).slice(0, 200)}` }; }
  }
}
