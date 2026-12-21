/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { afterEach, describe, expect, it, vi } from "vitest";
import { CAUSE_DEPTH, describeError, logEvent, redactSecrets, REDACTED, UNREADABLE, type ErrorDescription } from "../src/obs/log.ts";

// cloister-bd7e51: the structured operational-log helper. These tests pin the
// three properties the trust surface relies on: a stable {target,op,outcome}
// spine, secret-material redaction, and level→sink routing.

afterEach(() => {
  vi.restoreAllMocks();
});

describe("redactSecrets", () => {
  it("redacts secret-material field names (case-insensitive, substring)", () => {
    const out = redactSecrets({
      authToken: "abc",
      masterKek: "k",
      apiSecret: "s",
      db_password: "p",
      privateKey: "pk",
    });
    expect(out).toEqual({
      authToken: REDACTED,
      masterKek: REDACTED,
      apiSecret: REDACTED,
      db_password: REDACTED,
      privateKey: REDACTED,
    });
  });

  it("leaves public crypto material untouched", () => {
    // pubkey / signature / fingerprint / kid / epoch are NOT secrets — logging
    // them is often necessary for triage and must survive redaction verbatim.
    const fields = {
      pubkey: "ed25519:AAAA",
      signature: "sig",
      fingerprint: "fp",
      kid: "k1",
      epoch: 7,
      status: 503,
    };
    expect(redactSecrets(fields)).toEqual(fields);
  });

  it("does not mutate its input", () => {
    const input = { token: "x", ok: true };
    const copy = { ...input };
    redactSecrets(input);
    expect(input).toEqual(copy);
  });
});

describe("logEvent", () => {
  it("emits one JSON line with target/op/outcome leading the object", () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    logEvent("warn", { target: "ca_bundle", op: "fetch", outcome: "unavailable", reason: "notme_down" });
    expect(spy).toHaveBeenCalledTimes(1);
    const arg = spy.mock.calls[0]![0] as string;
    // Single parseable JSON object, not a prose string.
    const parsed = JSON.parse(arg);
    expect(parsed).toEqual({ target: "ca_bundle", op: "fetch", outcome: "unavailable", reason: "notme_down" });
    // Spine leads the serialized key order.
    expect(Object.keys(parsed).slice(0, 3)).toEqual(["target", "op", "outcome"]);
  });

  it("redacts secret-material extra fields before emit", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    logEvent("error", { target: "vault", op: "vend", outcome: "fail", authToken: "leak-me", subject_fp: "fp1" });
    const parsed = JSON.parse(spy.mock.calls[0]![0] as string);
    expect(parsed.authToken).toBe(REDACTED);
    expect(parsed.subject_fp).toBe("fp1");
  });

  it("routes level to the matching console sink", () => {
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    logEvent("info", { target: "t", op: "o", outcome: "ok" });
    logEvent("warn", { target: "t", op: "o", outcome: "degraded" });
    logEvent("error", { target: "t", op: "o", outcome: "fail" });
    expect(info).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("writes err as describeError does, whatever was thrown", () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    logEvent("warn", { target: "t", op: "o", outcome: "threw", err: new TypeError("boom") });
    logEvent("warn", { target: "t", op: "o", outcome: "threw", err: "text" });
    logEvent("warn", { target: "t", op: "o", outcome: "threw", err: undefined });
    expect(spy.mock.calls.map(([line]) => JSON.parse(line as string).err)).toEqual([
      { type: "TypeError", message: "boom" },
      { type: "string", message: "text" },
      { type: "undefined", message: "undefined" },
    ]);
  });

  it("writes an Error in any other field, at any depth, as describeError does, where JSON would write {}", () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(JSON.stringify(new RangeError("r"))).toBe("{}");
    logEvent("warn", { target: "t", op: "o", outcome: "threw", error: new RangeError("r"), context: { inner: [new Error("x")] } });
    const parsed = JSON.parse(spy.mock.calls[0]![0] as string);
    expect(parsed.error).toEqual({ type: "RangeError", message: "r" });
    expect(parsed.context).toEqual({ inner: [{ type: "Error", message: "x" }] });
  });

  it("does not throw on a value whose reading throws", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    logEvent("error", { target: "t", op: "o", outcome: "threw", err: Object.create(null) });
    expect(JSON.parse(spy.mock.calls[0]![0] as string).err).toEqual({ type: "object", message: UNREADABLE });
  });
});

describe("describeError", () => {
  it("writes an Error's name and message, and its class's name where it sets one", () => {
    class Refused extends Error {
      override readonly name = "Refused";
    }
    expect(describeError(new TypeError("boom"))).toEqual({ type: "TypeError", message: "boom" });
    expect(describeError(new Refused("no"))).toEqual({ type: "Refused", message: "no" });
    expect(describeError(new Error())).toEqual({ type: "Error", message: "" });
  });

  it("reads name and message as Error.prototype.toString does: no name is Error, no message is empty", () => {
    const unnamed = new Error("m");
    Object.defineProperty(unnamed, "name", { value: undefined });
    const silent = new Error("m");
    Object.defineProperty(silent, "message", { value: undefined });
    expect(describeError(unnamed)).toEqual({ type: "Error", message: "m" });
    expect(describeError(silent)).toEqual({ type: "Error", message: "" });
    expect(Error.prototype.toString.call(unnamed)).toBe("Error: m");
    expect(Error.prototype.toString.call(silent)).toBe("Error");
  });

  it("writes the platform's DOMException by its name", () => {
    expect(describeError(new DOMException("stopped", "AbortError"))).toEqual({ type: "AbortError", message: "stopped" });
  });

  it("writes nothing else of an Error: no stack and none of its own properties", () => {
    const error = Object.assign(new Error("m"), { token: "leak-me", status: 503 });
    expect(describeError(error)).toEqual({ type: "Error", message: "m" });
  });

  it("writes a cause, an Error or not, the same way", () => {
    const outer = new Error("outer", { cause: new TypeError("inner", { cause: "why" }) });
    expect(describeError(outer)).toEqual({
      type: "Error",
      message: "outer",
      cause: { type: "TypeError", message: "inner", cause: { type: "string", message: "why" } },
    });
    expect(describeError(new Error("m", { cause: undefined }))).toEqual({
      type: "Error",
      message: "m",
      cause: { type: "undefined", message: "undefined" },
    });
  });

  it("leaves out a cause already written above, so a cycle ends", () => {
    const self = new Error("self");
    self.cause = self;
    const a = new Error("a");
    const b = new Error("b", { cause: a });
    a.cause = b;
    expect(describeError(self)).toEqual({ type: "Error", message: "self" });
    expect(describeError(a)).toEqual({ type: "Error", message: "a", cause: { type: "Error", message: "b" } });
  });

  it("goes CAUSE_DEPTH causes deep, and cuts a longer chain there", () => {
    let error = new Error("0");
    for (let i = 1; i <= CAUSE_DEPTH + 5; i++) error = new Error(String(i), { cause: error });
    let depth = 0;
    for (let d: ErrorDescription | undefined = describeError(error).cause; d; d = d.cause) depth++;
    expect(depth).toBe(CAUSE_DEPTH);
  });

  it("writes a value that is not an Error as its kind and its text", () => {
    expect(describeError("boom")).toEqual({ type: "string", message: "boom" });
    expect(describeError(42)).toEqual({ type: "number", message: "42" });
    expect(describeError(10n)).toEqual({ type: "bigint", message: "10" });
    expect(describeError(null)).toEqual({ type: "null", message: "null" });
    expect(describeError(undefined)).toEqual({ type: "undefined", message: "undefined" });
    expect(describeError(Symbol("s"))).toEqual({ type: "symbol", message: "Symbol(s)" });
    expect(describeError({ code: 7 })).toEqual({ type: "object", message: "[object Object]" });
  });

  it("never throws: where reading the value throws, it keeps the kind and says the rest was unreadable", () => {
    const named = new Error("m");
    Object.defineProperty(named, "name", { get() { throw new Error("getter"); } });
    const cause = new Error("m");
    Object.defineProperty(cause, "cause", { get() { throw new Error("getter"); } });
    const trap = new Proxy({}, { getPrototypeOf() { throw new Error("trap"); } });
    const textless = { toString() { throw new Error("toString"); } };
    expect(describeError(Object.create(null))).toEqual({ type: "object", message: UNREADABLE });
    expect(describeError(textless)).toEqual({ type: "object", message: UNREADABLE });
    expect(describeError(named)).toEqual({ type: "object", message: UNREADABLE });
    expect(describeError(cause)).toEqual({ type: "object", message: UNREADABLE });
    expect(describeError(trap)).toEqual({ type: "object", message: UNREADABLE });
    expect(describeError(new Error("outer", { cause: Object.create(null) }))).toEqual({
      type: "Error",
      message: "outer",
      cause: { type: "object", message: UNREADABLE },
    });
  });
});
