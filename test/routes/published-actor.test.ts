/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// published-actor — what the gateway publishes of itself. The routes that
// publish it hold what it publishes (test/routes/well-known.test.ts,
// test/routes/ca-bundle.test.ts); this holds `runMisconfigured` to answering
// only a run's misconfiguration.
import { describe, it, expect, vi } from "vitest";
import { runMisconfigured } from "../../src/routes/published-actor.ts";

/** What `run` throws, or a failure when it returns. */
function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("it answered");
}

describe("runMisconfigured", () => {
  it.each([
    ["a TypeError", () => new TypeError("not a setting")],
    ["an Error of no class of its own", () => new Error("not a setting")],
    ["a value that is no Error", () => "not a setting"],
  ])("throws %s again, as no run's misconfiguration, and logs nothing", (_what, make) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const thrown = make();
      expect(thrownBy(() => runMisconfigured(thrown, "well_known"))).toBe(thrown);
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });
});
