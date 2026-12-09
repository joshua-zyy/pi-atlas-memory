import { scanSecrets } from "../src/store/content-scanner.js";
import { redactKey } from "./model-settings.js";
import { type reportHeader, saveReport } from "./reporting.js";

export function llmRedactor(apiKey: string) {
  const jsonEscape = (text: string) => JSON.stringify(text).slice(1, -1);
  const escaped = jsonEscape(apiKey);
  // Raw HTTP responses can contain a JSON operation serialized inside a JSON string.
  const forms = [...new Set([apiKey, escaped, jsonEscape(escaped), encodeURIComponent(apiKey)])].filter(Boolean)
    .sort((a, b) => b.length - a.length);
  return (text: string) => {
    const cleaned = forms.reduce((value, form) => redactKey(value, form), text);
    // Variable names on their own are not secrets. Mask whole fields for unknown credentials.
    return scanSecrets(cleaned).some((match) => !match.startsWith("env_")) ? "[REDACTED: credential-bearing field]" : cleaned;
  };
}

export function saveLlmReport<R extends ReturnType<typeof reportHeader<"llm">>>(report: R, apiKey: string, dir?: string) {
  return saveReport(report, dir, llmRedactor(apiKey));
}
