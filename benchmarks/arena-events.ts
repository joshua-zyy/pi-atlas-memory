interface PiMessage {
  role?: string;
  content?: unknown;
  sections?: Record<string, unknown>;
  stopReason?: string;
  errorMessage?: string;
  usage?: { input: number; cacheRead: number; cacheWrite: number };
}

export type ToolCallKind = "read" | "write" | "other";
export interface ObservedToolCall {
  name: string;
  kind: ToolCallKind;
}

const READ_TOOL_NAME = /(?:^|[_-])(read|search|query|find|get|list|lookup|recall|fetch|view|show|inspect|status|check|stats|browse|history)(?:$|[_-])/i;
const WRITE_TOOL_NAME = /(?:^|[_-])(write|add|save|store|create|put|set|insert|upsert|patch|replace|edit|update|delete|remove|forget|prune|consolidate|merge|retire|pin|append|record|remember|commit|import|restore|clear)(?:$|[_-])/i;
const READ_ACTION = /^(?:read|search|query|find|get|list|lookup|recall|fetch|view|show|inspect|status|check|stats|browse)$/i;
const WRITE_ACTION = /^(?:write|add|save|store|create|put|set|insert|upsert|patch|replace|edit|update|delete|remove|forget|prune|consolidate|merge|retire|pin|append|record|remember|import|restore|move|clear)$/i;

export function classifyToolCall(name: string, args?: unknown): ToolCallKind {
  if (args && typeof args === "object" && !Array.isArray(args)) {
    const record = args as Record<string, unknown>;
    const action = [record.action, record.operation, record.command, record.mode].find((v) => typeof v === "string") as string | undefined;
    if (action) {
      if (WRITE_ACTION.test(action.trim())) return "write";
      if (READ_ACTION.test(action.trim())) return "read";
    }
  }
  if (WRITE_TOOL_NAME.test(name)) return "write";
  if (READ_TOOL_NAME.test(name)) return "read";
  return "other";
}

function textBlocks(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) => block?.type === "text" && typeof block.text === "string" ? [block.text] : []);
}

function assistantToolCalls(content: unknown): ObservedToolCall[] {
  if (!Array.isArray(content)) return [];
  const calls: ObservedToolCall[] = [];
  for (const block of content) {
    if (block?.type === "toolCall" && typeof block.name === "string" && block.name.trim()) {
      calls.push({ name: block.name, kind: classifyToolCall(block.name, block.arguments) });
    }
  }
  return calls;
}

/** Inspect model-facing Pi output, not the user question, tool arguments or tool metadata. */
export function observePiEvents(stdout: string) {
  const assistants: PiMessage[] = [];
  const exposed = new Set<string>();
  const toolCallsFromMessages: ObservedToolCall[] = [];
  const toolCallsFromExecutions: ObservedToolCall[] = [];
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
        type?: string; toolName?: string; args?: unknown;
        message?: PiMessage; messages?: PiMessage[]; result?: { content?: unknown };
      } | null;
      if (typeof event?.type !== "string") { invalidJson = true; continue; }
      if (event.type === "session") sessionSeen = true;
      if (event.type === "message_end") {
        if (event.message?.role === "assistant") {
          assistants.push(event.message);
          toolCallsFromMessages.push(...assistantToolCalls(event.message.content));
        } else {
          collect(event.message);
        }
      } else if (event.type === "agent_end" && Array.isArray(event.messages)) {
        for (const message of event.messages) collect(message);
      } else if (event.type === "tool_execution_start" && typeof event.toolName === "string" && event.toolName.trim()) {
        toolCallsFromExecutions.push({ name: event.toolName, kind: classifyToolCall(event.toolName, event.args) });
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
  const toolCalls = toolCallsFromMessages.length ? toolCallsFromMessages : toolCallsFromExecutions;
  const toolTurns = assistants.filter((message) => assistantToolCalls(message.content).length > 0).length;
  const readCalls = toolCalls.filter((call) => call.kind === "read").length;
  const writeCalls = toolCalls.filter((call) => call.kind === "write").length;
  const otherCalls = toolCalls.length - readCalls - writeCalls;
  return {
    sessionSeen, invalidJson, assistants, final,
    answerText: textBlocks(final?.content).join(""),
    exposedTexts: [...exposed],
    toolCalls, toolTurns, readCalls, writeCalls, otherCalls,
  };
}
