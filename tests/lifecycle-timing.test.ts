import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { measureLifecycleSync } from "../src/lifecycle-timing.js";

describe("lifecycle timing", () => {
  it("stays silent when disabled, logs labeled durations when PI_TIMING=1, and rethrows errors", () => {
    const lines: string[] = [];
    const opts = (times: number[], enabled?: boolean) => ({
      ...(enabled === undefined ? {} : { enabled }),
      now: () => { const v = times.shift(); assert.notEqual(v, undefined); return v; },
      log: (l: string) => lines.push(l),
    });

    assert.equal(measureLifecycleSync("skip", () => 42, opts([], false)), 42);
    assert.deepEqual(lines, []);

    const prev = process.env.PI_TIMING;
    process.env.PI_TIMING = "1";
    try {
      assert.equal(measureLifecycleSync("database.open", () => "ok", opts([10, 22])), "ok");
    } finally {
      if (prev === undefined) delete process.env.PI_TIMING; else process.env.PI_TIMING = prev;
    }

    const err = new Error("sync failure");
    assert.throws(() => measureLifecycleSync("backfill.callback", () => { throw err; }, opts([1, 3], true)), err);
    assert.deepEqual(lines, ["[pi-hermes-memory timing] database.open: 12ms", "[pi-hermes-memory timing] backfill.callback: 2ms"]);
  });
});
