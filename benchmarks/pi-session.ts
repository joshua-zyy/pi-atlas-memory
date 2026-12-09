export interface PiFixtureMessage {
  role: "user" | "assistant";
  content: string;
}

/** Pi v3, with deterministic IDs and no invented message-level dates or model usage. */
export function piSessionJsonl(id: string, cwd: string, date: Date, messages: readonly PiFixtureMessage[]): string {
  const timestamp = date.toISOString();
  const header = { type: "session", version: 3, id, cwd, timestamp };
  // Pi links entry trees per session, but the SQLite index keys messages across sessions.
  const entryId = (i: number) => `${id}-m${i}`;
  const entries = messages.map(({ role, content }, i) => ({
    type: "message",
    id: entryId(i + 1),
    parentId: i === 0 ? null : entryId(i),
    timestamp,
    message: role === "user"
      ? { role, content, timestamp: date.getTime() }
      : {
        role, content: [{ type: "text", text: content }], timestamp: date.getTime(), stopReason: "stop",
        api: "openai-completions", provider: "fixture", model: "fixture",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      },
  }));
  return `${[header, ...entries].map((row) => JSON.stringify(row)).join("\n")}\n`;
}
