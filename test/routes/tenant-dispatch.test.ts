// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Unit tests for the per-tenant dispatch route (ADR-0030 §A2 /
// cloister-0f144c).
//
// Properties pinned (the router's half of threat model §13.7.1 and §13.7.6;
// gen/test/emit-workerd-code.test.mjs runs two tenants behind it):
//   - SNI mode: exact host-header match (O(1) hash-table lookup)
//   - Path-prefix mode: starts-with match with separator-aware
//     boundary (`/t/alice` matches `/t/alice/foo` but NOT `/t/alice-bar`)
//   - Path-prefix mode strips the prefix before forwarding (tenant
//     sees the inner path)
//   - Unknown tenant → constant-time 404 (no peer-existence oracle
//     per threat-model §13.7.1)
//   - Compile-time rejections: empty fields, unknown mode, duplicate
//     names, duplicate SNI hosts, a value no request names
//   - Misconfigured binding (declared but not wired) → 404, not 500
//     (preserves the constant-time invariant under operator misconfig)

import { describe, expect, it } from "vitest";

import {
  TenantDispatchRoute,
  compileDispatchTable,
  matchTenant,
} from "../../src/routes/tenant-dispatch.ts";
import type { TenantDispatchSpec } from "../../src/manifest/types.ts";
import type { Env } from "../../src/types.ts";
import { NOT_FOUND, wholeAnswer } from "../helpers/whole-answer.ts";

// ── Test fixtures ────────────────────────────────────────────────────────

function makeSpec(tenants: TenantDispatchSpec["tenants"]): TenantDispatchSpec {
  return { tenants };
}

function makeRequest(url: string): Request {
  return new Request(url, { method: "GET" });
}

/**
 * Stub Fetcher that captures the inbound request URL + returns a 200
 * with the URL in the body. Lets the test assert what URL was
 * forwarded.
 */
function makeStubFetcher(): { fetcher: Fetcher; lastUrl: () => string | null } {
  let lastUrl: string | null = null;
  const fetcher: Fetcher = {
    async fetch(req: RequestInfo | URL): Promise<Response> {
      const r = req instanceof Request ? req : new Request(req);
      lastUrl = r.url;
      return new Response(`forwarded ${r.url}`, { status: 200 });
    },
  } as unknown as Fetcher;
  return { fetcher, lastUrl: () => lastUrl };
}

// ── compileDispatchTable: validation rejections ──────────────────────────

describe("compileDispatchTable: validation", () => {
  it("rejects empty name", () => {
    expect(() =>
      compileDispatchTable(makeSpec([
        { name: "", mode: "sni", matchValue: "x.example", binding: "T1" },
      ])),
    ).toThrow(/empty tenant name/);
  });

  it("rejects empty matchValue", () => {
    expect(() =>
      compileDispatchTable(makeSpec([
        { name: "alice", mode: "sni", matchValue: "", binding: "T1" },
      ])),
    ).toThrow(/empty matchValue/);
  });

  it("rejects empty binding", () => {
    expect(() =>
      compileDispatchTable(makeSpec([
        { name: "alice", mode: "sni", matchValue: "x.example", binding: "" },
      ])),
    ).toThrow(/empty binding/);
  });

  it("rejects unknown mode", () => {
    expect(() =>
      compileDispatchTable(makeSpec([
        { name: "alice", mode: "lol-mode", matchValue: "x", binding: "T1" },
      ])),
    ).toThrow(/unknown mode/);
  });

  it("rejects duplicate tenant name across rows", () => {
    expect(() =>
      compileDispatchTable(makeSpec([
        { name: "alice", mode: "sni", matchValue: "a.example", binding: "T1" },
        { name: "alice", mode: "path-prefix", matchValue: "/t/alice", binding: "T1" },
      ])),
    ).toThrow(/duplicate tenant name/);
  });

  it("rejects duplicate SNI matchValue", () => {
    expect(() =>
      compileDispatchTable(makeSpec([
        { name: "alice", mode: "sni", matchValue: "shared.example", binding: "T1" },
        { name: "bob",   mode: "sni", matchValue: "shared.example", binding: "T2" },
      ])),
    ).toThrow(new TypeError('tenantDispatch: duplicate SNI matchValue "shared.example" (tenants "alice" and "bob")'));
  });

  it.each(["Alice.example", "alice.example:443", "user@alice.example", "a b", "bücher.example"])(
    "rejects the SNI value %j, which no request names",
    (host) => {
      expect(() => compileDispatchTable(makeSpec([{ name: "alice", mode: "sni", matchValue: host, binding: "T1" }]))).toThrow(
        new TypeError(
          `tenantDispatch: tenant "alice" has the SNI value ${JSON.stringify(host)}, which no request names: ` +
            "a URL parser reads it as another host, or as no host",
        ),
      );
    },
  );

  it.each([
    ["t/bob", "a URL parser reads it as another path"],
    ["/t/bob/", "it has an empty segment"],
    ["/t//bob", "it has an empty segment"],
    ["/t/bob?x", "a URL parser reads it as another path"],
  ])("rejects the path prefix %j, which no request reaches", (prefix, problem) => {
    expect(() => compileDispatchTable(makeSpec([{ name: "bob", mode: "path-prefix", matchValue: prefix, binding: "T1" }]))).toThrow(
      new TypeError(`tenantDispatch: tenant "bob" has the path prefix ${JSON.stringify(prefix)}, which no request reaches: ${problem}`),
    );
  });

  it("permits duplicate path-prefix matchValues (table-order precedence handles them)", () => {
    // Operators can layer specific prefixes over general ones. A row the
    // rows before it answer in full is refused by checkGateway, which reads
    // the table in this order (test/manifest/route-claims.test.ts).
    expect(() =>
      compileDispatchTable(makeSpec([
        { name: "alice-staging", mode: "path-prefix", matchValue: "/t/alice-staging", binding: "T1" },
        { name: "alice",         mode: "path-prefix", matchValue: "/t/alice",         binding: "T2" },
      ])),
    ).not.toThrow();
  });

  it("accepts mixed-mode tables (some SNI, some path-prefix)", () => {
    const table = compileDispatchTable(makeSpec([
      { name: "alice", mode: "sni",         matchValue: "a.example", binding: "T1" },
      { name: "bob",   mode: "path-prefix", matchValue: "/t/bob",    binding: "T2" },
    ]));
    expect(table.sni.size).toBe(1);
    expect(table.pathPrefix.length).toBe(1);
  });
});

// ── matchTenant: SNI mode ────────────────────────────────────────────────

describe("matchTenant: SNI mode", () => {
  const table = compileDispatchTable(makeSpec([
    { name: "alice", mode: "sni", matchValue: "alice.cluster.example", binding: "T_ALICE" },
    { name: "bob",   mode: "sni", matchValue: "bob.cluster.example",   binding: "T_BOB" },
  ]));

  it("matches exact host", () => {
    const r = matchTenant(table, makeRequest("https://alice.cluster.example/x"));
    expect(r?.row.name).toBe("alice");
    expect(r?.strippedPath).toBe("/x"); // SNI mode does not strip path
  });

  it("does not match a similar but different host", () => {
    const r = matchTenant(table, makeRequest("https://alice.different.example/x"));
    expect(r).toBe(null);
  });

  it("does not match a substring of the host", () => {
    const r = matchTenant(table, makeRequest("https://alice.cluster.example.com/x"));
    expect(r).toBe(null); // hostname differs
  });

  it("does not match a path-prefix-shaped request when SNI rows are declared", () => {
    const r = matchTenant(table, makeRequest("https://other.example/t/alice"));
    expect(r).toBe(null);
  });
});

// ── matchTenant: path-prefix mode ────────────────────────────────────────

describe("matchTenant: path-prefix mode", () => {
  const table = compileDispatchTable(makeSpec([
    { name: "alice", mode: "path-prefix", matchValue: "/t/alice", binding: "T_ALICE" },
    { name: "bob",   mode: "path-prefix", matchValue: "/t/bob",   binding: "T_BOB" },
  ]));

  it("matches exact prefix → strips to '/'", () => {
    const r = matchTenant(table, makeRequest("https://router.example/t/alice"));
    expect(r?.row.name).toBe("alice");
    expect(r?.strippedPath).toBe("/");
  });

  it("matches prefix with trailing slash → strips to '/'", () => {
    const r = matchTenant(table, makeRequest("https://router.example/t/alice/"));
    expect(r?.row.name).toBe("alice");
    expect(r?.strippedPath).toBe("/");
  });

  it("matches prefix with inner path → strips correctly", () => {
    const r = matchTenant(table, makeRequest("https://router.example/t/alice/mcp"));
    expect(r?.row.name).toBe("alice");
    expect(r?.strippedPath).toBe("/mcp");
  });

  it("does NOT match a similar prefix that isn't separator-bound", () => {
    // Key invariant: /t/alice prefix MUST NOT match /t/alice-bar
    const r = matchTenant(table, makeRequest("https://router.example/t/alice-bar"));
    expect(r).toBe(null);
  });

  it("first-match precedence: specific prefix wins over general", () => {
    const layered = compileDispatchTable(makeSpec([
      { name: "alice-staging", mode: "path-prefix", matchValue: "/t/alice-staging", binding: "TS" },
      { name: "alice",         mode: "path-prefix", matchValue: "/t/alice",         binding: "TA" },
    ]));
    const r = matchTenant(layered, makeRequest("https://router.example/t/alice-staging/x"));
    expect(r?.row.name).toBe("alice-staging");
    expect(r?.strippedPath).toBe("/x");
  });

  it("no match → null", () => {
    const r = matchTenant(table, makeRequest("https://router.example/no/such/prefix"));
    expect(r).toBe(null);
  });
});

describe("matchTenant: the root prefix holds every path, and strips nothing", () => {
  const table = compileDispatchTable(makeSpec([
    { name: "bob",  mode: "path-prefix", matchValue: "/t/bob", binding: "T_BOB" },
    { name: "rest", mode: "path-prefix", matchValue: "/",      binding: "T_REST" },
  ]));

  it.each([
    ["https://router.example/", "rest", "/"],
    ["https://router.example/mcp", "rest", "/mcp"],
    ["https://router.example/a/b/", "rest", "/a/b/"],
    ["https://router.example//x", "rest", "//x"],
    ["https://router.example/t/bob/x", "bob", "/x"],
  ])("%s goes to %s at %s", (url, name, stripped) => {
    const r = matchTenant(table, makeRequest(url));
    expect(r?.row.name).toBe(name);
    expect(r?.strippedPath).toBe(stripped);
  });
});

// ── TenantDispatchRoute: end-to-end ──────────────────────────────────────

describe("TenantDispatchRoute: end-to-end", () => {
  // The tenant is chosen by the client's host or path, and the request it is
  // sent names the authority the gateway's host dials its binding at, which
  // the placement gives as CLOISTER_AUTHORITIES, or localhost for a binding
  // given no address (ADR-0075 §18).
  it("forwards an SNI-matched request's path and query to the authority the host dials the tenant at", async () => {
    const { fetcher, lastUrl } = makeStubFetcher();
    const route = new TenantDispatchRoute(makeSpec([
      { name: "alice", mode: "sni", matchValue: "alice.cluster.example", binding: "T_ALICE" },
    ]));
    const req = () => makeRequest("https://alice.cluster.example/foo/bar?x=1");
    expect(route.match(req())).toBe(true);
    const unaddressed = await route.handle(req(), { T_ALICE: fetcher } as unknown as Env);
    expect(unaddressed.status).toBe(200);
    expect(lastUrl()).toBe("http://localhost/foo/bar?x=1");
    const env = { T_ALICE: fetcher, CLOISTER_AUTHORITIES: JSON.stringify({ T_ALICE: "alice-app:8080" }) } as unknown as Env;
    const addressedTo = await route.handle(req(), env);
    expect(addressedTo.status).toBe(200);
    expect(lastUrl()).toBe("http://alice-app:8080/foo/bar?x=1");
  });

  it("forwards a path-prefix-matched request with its prefix stripped", async () => {
    const { fetcher, lastUrl } = makeStubFetcher();
    const route = new TenantDispatchRoute(makeSpec([
      { name: "alice", mode: "path-prefix", matchValue: "/t/alice", binding: "T_ALICE" },
    ]));
    const env = { T_ALICE: fetcher, CLOISTER_AUTHORITIES: JSON.stringify({ T_ALICE: "alice-app:8080" }) } as unknown as Env;
    const req = makeRequest("https://router.example/t/alice/mcp");
    expect(route.match(req)).toBe(true);
    const res = await route.handle(req, env);
    expect(res.status).toBe(200);
    expect(lastUrl()).toBe("http://alice-app:8080/mcp");
  });

  it("unknown tenant → match() returns false (router falls through)", () => {
    const route = new TenantDispatchRoute(makeSpec([
      { name: "alice", mode: "sni", matchValue: "alice.cluster.example", binding: "T_ALICE" },
    ]));
    const req = makeRequest("https://carol.cluster.example/x");
    expect(route.match(req)).toBe(false);
  });

  it("matched tenant with unbound binding → 404 (not 500); preserves constant-time invariant", async () => {
    const route = new TenantDispatchRoute(makeSpec([
      { name: "alice", mode: "sni", matchValue: "alice.cluster.example", binding: "T_ALICE" },
    ]));
    // env doesn't have T_ALICE wired (operator misconfig). The answer is the
    // gateway's one 404, which the Router gives a request no tenant takes and
    // a tenant's own disclosure gives a peer it does not answer for, so none
    // of the three can be told from another (threat model §13.7.1;
    // test/routes/not-found.test.ts asks for all three).
    const env = {} as Env;
    const req = makeRequest("https://alice.cluster.example/x");
    expect(route.match(req)).toBe(true);
    expect(await wholeAnswer(await route.handle(req, env))).toEqual(NOT_FOUND);
  });
});

// ── cloister-92e846 / §13.7.6(b), (c): what a scan of the table reads ────

/**
 * Path-prefix rows that write each read of their prefix into `read`. A
 * compiled table keeps the rows it is given, so what a scan reads of the
 * table is counted here, with no clock.
 */
function rowsThatCount(...prefixes: string[]): { read: string[]; tenants: TenantDispatchSpec["tenants"] } {
  const read: string[] = [];
  return {
    read,
    tenants: prefixes.map((prefix) => ({
      name: `tenant at ${prefix}`,
      mode: "path-prefix",
      get matchValue() {
        read.push(prefix);
        return prefix;
      },
      binding: "T_ANY",
    })),
  };
}

describe("§13.7.6(b): path-prefix scan does not early-break (cloister-92e846)", () => {
  // A scan that stopped at the row it matched would read fewer rows for a
  // tenant declared early, and the time a request takes would say where in
  // the table its tenant is.
  it.each([
    ["the first row matches", "/t/alice/x", "tenant at /t/alice"],
    ["a row between two others matches", "/t/bob/x", "tenant at /t/bob"],
    ["the last row matches", "/t/carol/x", "tenant at /t/carol"],
    ["no row matches", "/t/dave/x", undefined],
  ])("reads every row once, in the table's order, when %s", (_, path, tenant) => {
    const { read, tenants } = rowsThatCount("/t/alice", "/t/bob", "/t/carol");
    const table = compileDispatchTable(makeSpec(tenants));
    read.length = 0;
    expect(matchTenant(table, makeRequest(`https://router.example${path}`))?.row.name).toBe(tenant);
    expect(read).toEqual(["/t/alice", "/t/bob", "/t/carol"]);
  });

  it("first-match precedence preserved even when subsequent rows would also match", () => {
    // Both prefixes hold the request's path, and the table names /t/a first.
    const table = compileDispatchTable(makeSpec([
      { name: "a-outer",  mode: "path-prefix", matchValue: "/t/a",     binding: "T_OUTER" },
      { name: "a-inner",  mode: "path-prefix", matchValue: "/t/a/sub", binding: "T_INNER" },
    ]));
    const r = matchTenant(table, makeRequest("https://router.example/t/a/sub/x"));
    expect(r?.row.name).toBe("a-outer");
    expect(r?.strippedPath).toBe("/sub/x");
  });
});

describe("§13.7.6(c): match() and handle() share a per-request scan cache (cloister-92e846)", () => {
  it("a request matched and then handled is scanned once, and each request for itself", async () => {
    const { read, tenants } = rowsThatCount("/t/alice", "/t/bob");
    const { fetcher, lastUrl } = makeStubFetcher();
    const route = new TenantDispatchRoute(makeSpec(tenants));
    for (const path of ["/t/bob/x", "/t/alice/y"]) {
      const request = makeRequest(`https://router.example${path}`);
      read.length = 0;
      expect(route.match(request)).toBe(true);
      expect((await route.handle(request, { T_ANY: fetcher } as unknown as Env)).status).toBe(200);
      expect(new URL(lastUrl()!).pathname).toBe(path.slice(-2));
      expect(read, path).toEqual(["/t/alice", "/t/bob"]);
    }
  });

  it("a request no row takes is scanned once, whether match() is asked first or handle() alone", async () => {
    const { read, tenants } = rowsThatCount("/t/alice", "/t/bob");
    const route = new TenantDispatchRoute(makeSpec(tenants));
    for (const asked of [true, false]) {
      const request = makeRequest("https://router.example/t/dave/x");
      read.length = 0;
      if (asked) expect(route.match(request)).toBe(false);
      expect((await route.handle(request, {} as Env)).status).toBe(404);
      expect(read, `match() asked first: ${asked}`).toEqual(["/t/alice", "/t/bob"]);
    }
  });
});

// ── cloister-9339c0 (C3 / §13.7.6): unwired-binding emit is throttled + redacted ─

describe("§13.7.6 contract: unwired-binding warn does not enumerate tenants (cloister-9339c0)", () => {
  it("emit fires AT MOST ONCE per binding over route lifetime", async () => {
    const route = new TenantDispatchRoute(makeSpec([
      { name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_ALICE" },
    ]));
    const warnCalls: unknown[] = [];
    const orig = console.warn;
    console.warn = ((...args: unknown[]) => { warnCalls.push(args); });
    try {
      for (let i = 0; i < 5; i++) {
        await route.handle(makeRequest("https://alice.example/x"), {} as Env);
      }
    } finally {
      console.warn = orig;
    }
    // Five misconfigured-tenant probes → exactly one emit. Repeated probes
    // can no longer enumerate the tenant table via log channel.
    expect(warnCalls.length).toBe(1);
  });

  it("emit is structured JSON and OMITS the tenant name (only binding leaks, deploy-static)", async () => {
    const route = new TenantDispatchRoute(makeSpec([
      { name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_ALICE_SECRET_NAME" },
    ]));
    const warnArgs: string[] = [];
    const orig = console.warn;
    console.warn = ((arg: string) => { warnArgs.push(arg); });
    try {
      await route.handle(makeRequest("https://alice.example/x"), {} as Env);
    } finally {
      console.warn = orig;
    }
    expect(warnArgs.length).toBe(1);
    const emit = JSON.parse(warnArgs[0]!);
    expect(emit.event).toBe("tenant_dispatch.unwired_binding");
    expect(emit.binding).toBe("T_ALICE_SECRET_NAME");
    expect(emit.bead).toBe("cloister-9339c0");
    // CRITICAL: tenant row.name MUST NOT appear in the emit payload.
    // The binding name above is deliberately distinct from "alice" so a
    // substring search on the serialized JSON would catch any leak.
    expect(warnArgs[0]).not.toContain("alice");
    // No `name` field in the payload (defense against future regression
    // where someone re-adds row.name as a "for ops triage" convenience).
    expect(emit.name).toBeUndefined();
    expect(emit.tenant).toBeUndefined();
  });

  it("distinct bindings each get their own one-shot emit (still O(N) tenants over process lifetime)", async () => {
    const route = new TenantDispatchRoute(makeSpec([
      { name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_ALICE" },
      { name: "bob",   mode: "sni", matchValue: "bob.example",   binding: "T_BOB" },
    ]));
    const warnCalls: string[] = [];
    const orig = console.warn;
    console.warn = ((arg: string) => { warnCalls.push(arg); });
    try {
      // Two probes per tenant; expect 2 distinct one-shot emits.
      await route.handle(makeRequest("https://alice.example/x"), {} as Env);
      await route.handle(makeRequest("https://alice.example/x"), {} as Env);
      await route.handle(makeRequest("https://bob.example/x"),   {} as Env);
      await route.handle(makeRequest("https://bob.example/x"),   {} as Env);
    } finally {
      console.warn = orig;
    }
    expect(warnCalls.length).toBe(2);
    const bindings = warnCalls.map((s) => JSON.parse(s).binding).sort();
    expect(bindings).toEqual(["T_ALICE", "T_BOB"]);
    // Tenant names still absent.
    for (const arg of warnCalls) {
      expect(arg).not.toContain("alice");
      expect(arg).not.toContain("bob");
    }
  });
});
