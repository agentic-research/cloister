/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// The authority a request through a connection names (ADR-0075 §18).
//
// workerd sends a request's URL authority as its `Host`, whatever the Worker
// sets, so the gateway addresses each request through a binding to the
// authority its host dials that binding at. The placement that starts the
// host gives it as CLOISTER_AUTHORITIES, a JSON object from binding name to
// authority, written as a URL writes one (`authorityOf`,
// cli/lib/cluster/worker-connections.mjs). `dialledAuthorities` reads it and
// refuses anything else, naming the binding and never the text; `addressed`
// builds the URL. The workerd entry reads it when it starts, which
// gen/test/emit-workerd-code.test.mjs runs on the built gateway.

import { describe, expect, it } from "vitest";
import { UNADDRESSED_AUTHORITY, addressed, dialledAuthorities, type CoreEnv } from "../src/core-env.ts";

const envWith = (authorities?: string | null) => ({ CLOISTER_AUTHORITIES: authorities } as unknown as CoreEnv);

describe("dialledAuthorities", () => {
  it("reads nothing where nothing sets it, as on Cloudflare", () => {
    expect(dialledAuthorities(undefined).size).toBe(0);
    expect(dialledAuthorities(null).size).toBe(0);
    expect(dialledAuthorities("{}").size).toBe(0);
  });

  it("reads each binding's authority as the placement writes it", () => {
    const read = dialledAuthorities(JSON.stringify({ NOTME: "notme-identity:8788", MACHE_MCP: "127.0.0.1:7532", KNATIVE: "notme.notme.svc.cluster.local", V6: "[::1]:9000", SOCKET: "localhost" }));
    expect(Object.fromEntries(read)).toEqual({
      NOTME: "notme-identity:8788",
      MACHE_MCP: "127.0.0.1:7532",
      KNATIVE: "notme.notme.svc.cluster.local",
      V6: "[::1]:9000",
      SOCKET: "localhost",
    });
  });

  it("refuses text that is not a JSON object, saying what it is and not what it holds", () => {
    expect(() => dialledAuthorities("notme:8788")).toThrow(/^CLOISTER_AUTHORITIES is not JSON \(SyntaxError\)/);
    expect(() => dialledAuthorities("notme:8788")).not.toThrow(/notme/);
    expect(() => dialledAuthorities("[]")).toThrow(/^CLOISTER_AUTHORITIES is an array/);
    expect(() => dialledAuthorities("null")).toThrow(/^CLOISTER_AUTHORITIES is null/);
    expect(() => dialledAuthorities('"notme:8788"')).toThrow(/^CLOISTER_AUTHORITIES is a string/);
  });

  // An authority is written as a URL writes it: the host in lowercase, and
  // the port left out when it is HTTP's own. Anything else is not what a
  // placement wrote, and a request named so would carry it as its Host.
  it.each([
    ["an upper-case host", "Notme:8788"],
    ["HTTP's own port, which a URL leaves out", "notme:80"],
    ["user information", "user@notme:8788"],
    ["a path", "notme:8788/mcp"],
    ["a query", "notme:8788?x"],
    ["a scheme", "http://notme:8788"],
    ["a port that is no number", "notme:port"],
    ["a port out of range", "notme:99999"],
    ["an empty text", ""],
    ["a number", 8788],
  ])("refuses %s, naming the binding and not the value", (_, value) => {
    const text = JSON.stringify({ NOTME: value });
    expect(() => dialledAuthorities(text)).toThrow(/^CLOISTER_AUTHORITIES gives binding "NOTME" something that is not an authority as a URL writes it/);
    if (typeof value === "string" && value !== "") {
      expect(() => dialledAuthorities(text)).not.toThrow(value);
    }
  });
});

describe("addressed", () => {
  it("addresses a path to the authority the host dials the binding at", () => {
    const env = envWith(JSON.stringify({ NOTME: "notme-identity:8788" }));
    expect(addressed(env, "NOTME", "/.well-known/ca-bundle.json")).toBe("http://notme-identity:8788/.well-known/ca-bundle.json");
    expect(addressed(env, "NOTME", "/x?y=1&z=2")).toBe("http://notme-identity:8788/x?y=1&z=2");
  });

  it("addresses a binding the placement gives no address to localhost", () => {
    expect(UNADDRESSED_AUTHORITY).toBe("localhost");
    expect(addressed(envWith(JSON.stringify({ NOTME: "notme-identity:8788" })), "MACHE_MCP", "/mcp")).toBe("http://localhost/mcp");
    expect(addressed(envWith(undefined), "NOTME", "/mcp")).toBe("http://localhost/mcp");
  });

  it("refuses a path that does not start with a slash: it would change the authority", () => {
    const env = envWith("{}");
    for (const path of ["mcp", "@evil.example/mcp", ".evil.example/mcp", ""]) {
      expect(() => addressed(env, "NOTME", path)).toThrow(/is addressed to a path, which starts with "\/"/);
    }
  });

  it("refuses an environment whose authorities no placement writes", () => {
    expect(() => addressed(envWith("[]"), "NOTME", "/mcp")).toThrow(/^CLOISTER_AUTHORITIES is an array/);
  });
});
