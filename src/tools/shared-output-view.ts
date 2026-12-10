import { keyHint, type ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import stripAnsi from "strip-ansi";
import { Text, sliceByColumn, truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";

type SharedStatus = "success" | "failure" | "empty";
interface SharedOutputView { summary: string; expandedText: string; status: SharedStatus; }
interface SharedOutputTheme { fg?: (color: any, text: string) => string; getBgAnsi?: (color: any) => string; }
type ToolCardBackground = "toolPendingBg" | "toolSuccessBg" | "toolErrorBg";

const rec = (v: unknown): Record<string, unknown> | null => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const sanitize = (text: string) => stripAnsi(text).replace(/[\p{Cc}\p{Cs}\uFFF9-\uFFFB]/gu, (c) => (c === "\n" || c === "\t" ? c : ""));
const firstLine = (text: string) => text.split(/\r?\n/).find((l) => l.trim())?.trim() ?? "";

function normalizeSharedOutputView(input: unknown): SharedOutputView {
  const result = rec(input), details = rec(result?.details);
  const blocks = Array.isArray(result?.content)
    ? result.content.flatMap((item) => { const b = rec(item); return b?.type === "text" && typeof b.text === "string" ? [b.text] : []; })
    : [];
  const expandedText = sanitize(blocks.join("\n"));
  const detailsReason = sanitize(([details?.error, details?.message, details?.reason].find((v) => typeof v === "string" && v.trim()) as string | undefined)?.trim() ?? "");
  const failure = result?.isError === true || details?.success === false || details?.isError === true;
  const status: SharedStatus = failure ? "failure" : expandedText.trim() ? "success" : "empty";
  const summary = failure ? (detailsReason || firstLine(expandedText) || "Error") : (firstLine(expandedText) || detailsReason || "No output");
  return { summary, expandedText, status };
}

export function searchResultView(result: unknown): SharedOutputView {
  const base = normalizeSharedOutputView(result), details = rec(rec(result)?.details);
  if (!details || details.success === false || typeof details.count !== "number") return base;
  return { ...base, summary: details.count === 1 ? "Found 1 result" : `Found ${details.count} results` };
}

function restoreBg(text: string, bg: ToolCardBackground, theme: SharedOutputTheme | undefined): string {
  if (typeof theme?.getBgAnsi !== "function") return text;
  const ansi = theme.getBgAnsi(bg);
  return text.replace(/\x1b\[[0-?]*[ -/]*m/g, `$&${ansi}`);
}

function compactSummary(summary: string, width: number, preserveTail: boolean): string {
  if (visibleWidth(summary) <= width) return summary;
  if (!preserveTail || width < 13) return truncateToWidth(summary, width, "…");
  const tailW = Math.max(6, Math.floor(width / 2)), headW = Math.max(3, width - tailW - 1), fullW = visibleWidth(summary);
  return `${sliceByColumn(summary, 0, headW, true)}…${sliceByColumn(summary, Math.max(0, fullW - tailW), tailW, true)}`;
}

export function createSharedToolResultRenderer(adapt: (result: unknown) => SharedOutputView = normalizeSharedOutputView) {
  return (result: unknown, options: ToolRenderResultOptions, theme: SharedOutputTheme, context?: { isError?: boolean }): Component => {
    const adapted = adapt(result);
    const view: SharedOutputView = {
      ...adapted,
      summary: sanitize(adapted.summary),
      expandedText: sanitize(adapted.expandedText),
      ...(context?.isError ? { status: "failure" as const } : {}),
    };
    const bg: ToolCardBackground = options.isPartial ? "toolPendingBg" : context?.isError ? "toolErrorBg" : "toolSuccessBg";
    if (options.expanded) return new Text(view.expandedText || view.summary, 0, 0, (line) => restoreBg(line, bg, theme));
    return {
      render(width: number): string[] {
        const w = Math.max(1, width);
        const full = `${options.isPartial && !/progress|partial|in progress|处理中/i.test(view.summary) ? "In progress: " : ""}${view.summary}`;
        const hint = view.expandedText.trim() !== view.summary.trim() ? ` (${keyHint("app.tools.expand", "to expand")})` : "";
        const visHint = visibleWidth(hint) < w ? hint : "";
        const summary = compactSummary(full, Math.max(1, w - visibleWidth(visHint)), view.status === "failure" || /warning/i.test(full));
        const color = options.isPartial ? "warning" : view.status === "failure" ? "error" : view.status === "empty" ? "muted" : "toolOutput";
        const line = typeof theme?.fg === "function" ? theme.fg(color, `${summary}${visHint}`) : `${summary}${visHint}`;
        return [restoreBg(line, bg, theme)];
      },
      invalidate(): void {},
    };
  };
}
