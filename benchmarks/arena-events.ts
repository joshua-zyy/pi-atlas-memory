interface PiMessage {
  role?: string;
  content?: unknown;
  sections?: Record<string, unknown>;
  stopReason?: string;
  errorMessage?: string;
  usage?: { input: number; cacheRead: number; cacheWrite: number };
}

function textBlocks(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) => block?.type === "text" && typeof block.text === "string" ? [block.text] : []);
}

/** Inspect model-facing Pi output, not the user question, tool arguments or tool metadata. */
export function observePiEvents(stdout: string) {
  const assistants: PiMessage[] = [];
  const exposed = new Set<string>();
  let sessionSeen = false, invalidJson = false;
  const expose = (content: unknown) => {
    const text = textBlocks(content).join("\n");
    if (text) exposed.add(text);
  };
  const collect = (message?: PiMessage) => {
    if (message?.role === "toolResult" || message?.role === "custom" || message?.role === "system") {
      expose(message.content);
      if (message.role === "system") {
        for (const section of Object.values(message.sections ?? {})) if (typeof section === "string") exposed.add(section);
      }
    }
  };
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line) as {
        type?: string; message?: PiMessage; messages?: PiMessage[]; result?: { content?: unknown };
      } | null;
      if (typeof event?.type !== "string") { invalidJson = true; continue; }
      if (event.type === "session") sessionSeen = true;
      if (event.type === "message_end") {
        if (event.message?.role === "assistant") assistants.push(event.message);
        else collect(event.message);
      } else if (event.type === "agent_end" && Array.isArray(event.messages)) {
        for (const message of event.messages) collect(message);
      } else if (event.type === "tool_execution_end") {
        expose(event.result?.content);
      }
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      invalidJson = true;
    }
  }
  for (const message of assistants.slice(0, -1)) expose(message.content);
  const final = assistants.at(-1);
  return { sessionSeen, invalidJson, assistants, final, answerText: textBlocks(final?.content).join(""), exposedTexts: [...exposed] };
}
