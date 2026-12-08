import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { Box, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { createSharedToolResultRenderer } from "../../src/tools/shared-output-view.js";
import { searchResultView } from "../../src/tools/tool-result-views.js";

initTheme();

const fakeTheme = () => ({ fg: (_c: string, text: string) => text, getBgAnsi: () => "" }) as any;
const stripAnsi = (text: string) => text.replace(/\x1b\[[0-?]*[ -/]*m/g, "");
const renderPlain = (c: Component, width = 120) => c.render(width).map((r) => stripAnsi(r).trimEnd()).join("\n");
const result = (text: string, details: Record<string, unknown> = { success: true }) => ({ content: [{ type: "text", text }], details });
const render = (r: ReturnType<typeof result>, expanded: boolean, width = 120) =>
  renderPlain(createSharedToolResultRenderer()(r, { expanded, isPartial: false }, fakeTheme(), { isError: false }), width);

function assertRowKeepsBackground(row: string): void {
  let bg = false;
  for (let i = 0; i < row.length;) {
    const sgr = row.slice(i).match(/^\x1b\[([0-9;]*)m/);
    if (sgr) {
      if (sgr[1] === "" || sgr[1] === "0" || sgr[1] === "49") bg = false;
      else if (sgr[1].split(";")[0] === "48") bg = true;
      i += sgr[0].length;
      continue;
    }
    assert.equal(bg, true, `background cleared before ${JSON.stringify(row.slice(i))}`);
    i++;
  }
}

describe("shared tool-result view", () => {
  it("collapses to one line, expands to full text, and never mutates input", () => {
    const r = result("Found 2 memories matching auth:\n\nfirst\nsecond", { success: true, count: 2, nested: { keep: true } });
    const before = structuredClone(r);
    const collapsed = render(r, false);
    assert.equal(collapsed.split("\n").length, 1);
    assert.match(collapsed, /Found 2 memories matching auth.*expand/);
    assert.doesNotMatch(collapsed, /second/);
    assert.equal(render(r, true), r.content[0].text);
    assert.deepEqual(r, before);
  });

  it("sanitizes hostile ANSI/control sequences in rendered copy only and keeps failure reasons", () => {
    const hostile = [
      "safe 世界 \x1b]52;c;YXR0YWNr\x07 after OSC",
      "styled \x1b[31mred\x1b[0m moved \x1b[2J after CSI",
      "private \x1bPdanger\x1b\\ after DCS",
      "linked \x1b]8;;https://evil.example\x1b\\label\x1b]8;;\x1b\\ after ST",
      "carriage\rreturn binary\x00\x08\x7f end",
    ].join("\n");
    const r = result(hostile, { success: false, message: "query \x1b]52;c;YXR0YWNr\x07 is required\x00" });
    const before = structuredClone(r);
    const collapsed = render(r, false), expanded = render(r, true);
    for (const s of [collapsed, expanded]) assert.doesNotMatch(s, /\x1b|\x07|\x00|\x08|\x7f|\r/);
    assert.match(collapsed, /query .* is required/);
    assert.match(expanded, /safe 世界[\s\S]*styled red moved  after CSI[\s\S]*carriagereturn binary end/);
    assert.deepEqual(r, before);
  });

  it("preserves tool-card background across ANSI, CJK, partial, and expanded wrapped rows", () => {
    const bg = "\x1b[48;2;40;50;40m";
    const theme = { fg: (_c: string, t: string) => `\x1b[38;2;145;148;145m${t}\x1b[39m`, getBgAnsi: () => bg } as any;
    const partialBox = new Box(1, 1, (t) => `${bg}${t}\x1b[49m`);
    partialBox.addChild(createSharedToolResultRenderer()(result("处理中 世界世界世界世界 \x1b[1mvery long partial output\x1b[0m"), { expanded: false, isPartial: true }, theme, { isError: false }));
    const pRows = partialBox.render(34);
    assert.equal(pRows.length, 3);
    assert.equal(visibleWidth(pRows[1]), 34);
    assert.match(stripAnsi(pRows[1]), /处理中|In progress/);
    assertRowKeepsBackground(pRows[1]);

    const expBox = new Box(1, 1, (t) => `${bg}${t}\x1b[49m`);
    expBox.addChild(createSharedToolResultRenderer()(result("第一行 世界世界世界\x1b[0m继续\n第二行 \x1b[49m背景保留"), { expanded: true, isPartial: false }, { fg: (_c: string, t: string) => t, getBgAnsi: () => bg } as any, { isError: false }));
    const eRows = expBox.render(18);
    for (const row of eRows) { assert.equal(visibleWidth(row), 18); assertRowKeepsBackground(row); }
    assert.deepEqual(eRows.slice(1, -1).map((r) => stripAnsi(r).trim()), ["第一行 世界世界", "世界继续", "第二行 背景保留"]);
  });

  it("maps Pi shell state to card background and logical status to foreground", () => {
    const cases = [
      { partial: true, isError: false, success: false, bg: "toolPendingBg", fg: "warning" },
      { partial: false, isError: true, success: true, bg: "toolErrorBg", fg: "error" },
      { partial: false, isError: false, success: true, bg: "toolSuccessBg", fg: "toolOutput" },
      { partial: false, isError: false, success: false, bg: "toolSuccessBg", fg: "error" },
    ] as const;
    for (const c of cases) {
      const bgs: string[] = [], fgs: string[] = [];
      const theme = { fg: (col: string, t: string) => (fgs.push(col), t), getBgAnsi: (col: string) => (bgs.push(col), "") } as any;
      const r = result(c.success ? "done" : "query is required", { success: c.success, message: c.success ? "done" : "query is required" });
      const renderer = createSharedToolResultRenderer();
      const collapsed = renderPlain(renderer(r, { expanded: false, isPartial: c.partial }, theme, { isError: c.isError }));
      renderPlain(renderer(r, { expanded: true, isPartial: c.partial }, theme, { isError: c.isError }));
      assert.deepEqual(bgs, [c.bg, c.bg]);
      assert.deepEqual(fgs, [c.fg]);
      if (!c.success) assert.match(collapsed, /query is required/);
    }
  });

  it("searchResultView summarizes match counts without altering expanded text", () => {
    const text = "Found 3 results:\nfirst\nsecond\nthird";
    const view = searchResultView(result(text, { success: true, count: 3 }));
    assert.equal(view.summary, "Found 3 results");
    assert.equal(view.expandedText, text);
    assert.equal(searchResultView(result("one", { success: true, count: 1 })).summary, "Found 1 result");
  });
});
