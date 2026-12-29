/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// Where each route answers (src/manifest/route-claims.ts; ADR-0002, amended
// 2026-12-24). A route matches a request by its claims, and `checkGateway`
// reads the same claims with a reading of URLPattern's patterns that runs
// where URLPattern does not (the CLI, under Node). These tests hold that
// reading to URLPattern, each route's match to its claims, the containment the
// check decides to a count over every pathname up to a length, and the
// check's refusals.

import { describe, expect, it } from "vitest";
import {
  beneath,
  claimAnswers,
  claimBeneath,
  claimSegments,
  FIXED_MOUNTS,
  hostProblem,
  pathBeneath,
  pathProblem,
  routeAnswerers,
  unreachable,
  type Answerer,
  type Claim,
} from "../../src/manifest/route-claims.ts";
import { instantiate } from "../../src/manifest/runtime.ts";
import type { Gateway, Route, TenantDispatchRow } from "../../src/manifest/types.ts";
import { ROUTE_KINDS } from "../helpers/route-claims.ts";
import { shippedGateway } from "../helpers/shipped-gateway.ts";

// ── Helpers ────────────────────────────────────────────────────────────────

/** What each gateway here declares besides its routes (as test/manifest/runtime.test.ts). */
const IDENTITY: Omit<Gateway, "routes"> = {
  metadata: { name: "t", version: "0.0.0" },
  actor:    { fingerprint: "", algorithm: "ed25519", pubkeyBinding: "", attestationRepo: "", tunnelEndpoint: "" },
  policy:   { maxCertLifetimeSeconds: 300, requireInterlock: false, minAlgorithm: "ed25519" },
};

const gateway = (...routes: Route[]): Gateway => ({ ...IDENTITY, routes });
const proxyAt = (path: string): Route => ({ path, kind: { httpProxy: { urlBinding: "U", stripPrefix: "" } } });
const tenantsAt = (path: string, ...tenants: TenantDispatchRow[]): Route => ({
  path,
  kind: { tenantDispatch: { tenants } },
});
const sni = (name: string, host: string): TenantDispatchRow => ({ name, mode: "sni", matchValue: host, binding: "T" });
const prefix = (name: string, path: string): TenantDispatchRow => ({
  name,
  mode: "path-prefix",
  matchValue: path,
  binding: "T",
});
const any = (pathname: string): Claim => ({ methods: "any", pathname });

/** Every pathname of one to `length` segments, each segment one of `segments`. */
function pathnames(segments: readonly string[], length: number): string[] {
  const out: string[] = [];
  let level: string[][] = [[]];
  for (let n = 1; n <= length; n++) {
    level = level.flatMap((written) => segments.map((s) => [...written, s]));
    out.push(...level.map((written) => `/${written.join("/")}`));
  }
  return out;
}

/**
 * The segments that tell a claim's pathnames apart: each literal it writes,
 * the empty segment, and "x", which it writes nowhere and so stands for every
 * other segment.
 */
function segmentsOf(claim: Claim): string[] {
  const literals = claimSegments(claim.pathname).flatMap((s) => (s.kind === "literal" ? [s.text] : []));
  return [...new Set(["", "x", ...literals])];
}

/** The pathnames a claim's reading is tried on: one segment longer than its pattern, so a `+` or `*` takes two. */
const triedPathnames = (claim: Claim): string[] =>
  pathnames(segmentsOf(claim), claimSegments(claim.pathname).length + 1);

const ORIGIN = "https://gateway.test";

// ── The fixed kinds ────────────────────────────────────────────────────────

describe("FIXED_MOUNTS", () => {
  // Written out here, not imported, so a path that moves in the module fails
  // a test rather than moving every test that reads it with it.
  it("mounts each kind where its specification, or the clients that call it, look for it", () => {
    const READ = ["GET", "HEAD"];
    expect(FIXED_MOUNTS).toEqual({
      health: { path: "/health", claims: [{ methods: READ, pathname: "/health" }] },
      mcp: { path: "/mcp", claims: [{ methods: "any", pathname: "/mcp", leased: true }] },
      serviceBindingProxy: { path: "/identity", claims: [{ methods: "any", pathname: "/identity/*" }] },
      wellKnownInterlace: {
        path: "/.well-known/interlace/index.json",
        claims: [{ methods: READ, pathname: "/.well-known/interlace/index.json" }],
      },
      disclosure: { path: "/interlace/peers", claims: [{ methods: ["GET"], pathname: "/interlace/peers/:fp", leased: true }] },
      wellKnownIdentityBridge: {
        path: "/",
        claims: [
          { methods: READ, pathname: "/.well-known/openid-configuration" },
          { methods: READ, pathname: "/.well-known/jwks.json" },
          { methods: READ, pathname: "/.well-known/webfinger" },
          { methods: READ, pathname: "/.well-known/nostr.json" },
          { methods: ["POST"], pathname: "/oauth/token", leased: true },
        ],
      },
      ociRegistry: {
        path: "/v2",
        claims: [
          { methods: READ, pathname: "/v2/" },
          { methods: READ, pathname: "/v2" },
          { methods: READ, pathname: "/v2/_catalog" },
          { methods: READ, pathname: "/v2/:name+/tags/list" },
          { methods: READ, pathname: "/v2/:name+/manifests/:reference" },
          { methods: READ, pathname: "/v2/:name+/blobs/:digest" },
          // A push's (OCI_PUSH_CLAIMS).
          { methods: ["PUT"], pathname: "/v2/:name+/manifests/:reference", leased: true },
          { methods: ["POST"], pathname: "/v2/:name+/blobs/uploads/", leased: true },
          { methods: [...READ, "PATCH", "PUT", "DELETE"], pathname: "/v2/:name+/blobs/uploads/:uuid", leased: true },
        ],
      },
      wellKnownMcpRegistry: {
        path: "/.well-known/mcp-registry",
        claims: [
          { methods: READ, pathname: "/.well-known/mcp-registry/v0.1/servers" },
          { methods: READ, pathname: "/.well-known/mcp-registry/v0.1/servers/:name+" },
        ],
      },
      caBundle: {
        path: "/interlace/ca-bundle",
        claims: [
          { methods: READ, pathname: "/interlace/ca-bundle" },
          { methods: READ, pathname: "/interlace/ca-bundle/:epoch" },
        ],
      },
      vaultProxy: { path: "/vault/proxy", claims: [{ methods: "any", pathname: "/vault/proxy/*", leased: true }] },
    });
  });

  // RFC 9110 §9.1 has a server support both. A disclosure is content a
  // receipt is signed over, and a HEAD's answer has none.
  it("answers a HEAD wherever it answers a GET, but for a disclosure", () => {
    const getAlone = Object.entries(FIXED_MOUNTS)
      .flatMap(([kind, mount]) => (mount.claims as readonly Claim[]).map((claim) => [kind, claim.methods] as const))
      .filter(([, methods]) => methods !== "any" && methods.includes("GET") && !methods.includes("HEAD"))
      .map(([kind]) => kind);
    expect(getAlone).toEqual(["disclosure"]);
  });

  it.each(Object.entries(FIXED_MOUNTS))("%s is mounted where requests reach, and answers only beneath it", (_kind, mount) => {
    expect(pathProblem(mount.path)).toBeUndefined();
    for (const claim of mount.claims) expect(claimBeneath(claim, mount.path)).toBe(true);
  });
});

// ── The reading of a pattern ───────────────────────────────────────────────

/** Claims besides the fixed kinds': the shapes an httpProxy route and a tenant row claim, and each kind of segment. */
const OTHER_CLAIMS: readonly Claim[] = [
  ...beneath("/"),
  ...beneath("/a"),
  ...beneath("/t/bob"),
  // Each character URLPattern reads as syntax that a URL's path writes as itself, escaped.
  ...beneath("/a:b(c)*d+e"),
  any("/a/:p+/b"),
  any("/:p"),
  any("/:p+"),
  any("/a/*"),
  any("/"),
  any("/a/"),
  any("//a"),
];

const EVERY_CLAIM: readonly Claim[] = [...Object.values(FIXED_MOUNTS).flatMap((m) => m.claims), ...OTHER_CLAIMS];

describe("claimAnswers reads a claim's pathname as URLPattern does", () => {
  it.each(EVERY_CLAIM.map((claim) => [claim.pathname, claim] as const))("%s", (_pathname, claim) => {
    const pattern = new URLPattern({ pathname: claim.pathname });
    const disagree = triedPathnames(claim).filter(
      (p) => pattern.test(ORIGIN + p) !== claimAnswers(any(claim.pathname), "GET", new URL(ORIGIN + p)),
    );
    expect(disagree).toEqual([]);
  });

  it("reads the methods and the host a claim names", () => {
    const url = new URL("https://alice.example/a");
    expect(claimAnswers({ methods: ["GET"], pathname: "/a" }, "GET", url)).toBe(true);
    expect(claimAnswers({ methods: ["GET"], pathname: "/a" }, "get", url)).toBe(false);
    expect(claimAnswers({ methods: ["GET"], pathname: "/a" }, "POST", url)).toBe(false);
    expect(claimAnswers({ methods: "any", host: "alice.example", pathname: "/*" }, "PATCH", url)).toBe(true);
    expect(claimAnswers({ methods: "any", host: "bob.example", pathname: "/*" }, "PATCH", url)).toBe(false);
  });

  it.each([
    ["a", 'the claim pattern "a" does not begin with "/"'],
    ["/*/a", 'the claim pattern "/*/a" has a * before its last segment'],
    ["/:p?", 'the claim pattern "/:p?" has a segment that is no whole :name or :name+: ":p?"'],
    ["/:p*", 'the claim pattern "/:p*" has a segment that is no whole :name or :name+: ":p*"'],
    ["/a:p", 'the claim pattern "/a:p" writes : unescaped in the literal segment "a:p"'],
    ["/(a|b)", 'the claim pattern "/(a|b)" writes ( unescaped in the literal segment "(a|b)"'],
    ["/{a}", 'the claim pattern "/{a}" writes { unescaped in the literal segment "{a}"'],
    ["/a\\", 'the claim pattern "/a\\\\" escapes nothing in "a\\\\"'],
    ["/a\\/b", 'the claim pattern "/a\\\\/b" escapes a / in "a\\\\/b"'],
  ])("refuses %s, which is not whole segments", (pathname, message) => {
    expect(() => claimSegments(pathname)).toThrow(new TypeError(message));
  });
});

// ── Each route's match ─────────────────────────────────────────────────────

/** Gateways that build a route of every kind, each as the gateway builds it. */
const GATEWAYS: readonly Gateway[] = [
  shippedGateway,
  gateway(proxyAt("/a:b(c)"), proxyAt("/x/y"), proxyAt("/")),
  gateway(tenantsAt("/", prefix("bob", "/t/bob"), sni("alice", "alice.example"), prefix("rest", "/"))),
  gateway(tenantsAt("/t", prefix("bob", "/t/bob"), prefix("carol", "/t/carol/inner"))),
];

const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
const HOSTS = ["gateway.test", "alice.example"];

describe("each route matches a request when one of its claims answers it", () => {
  const cases = GATEWAYS.flatMap((g) => {
    const built = instantiate(g);
    return g.routes.map((route, i) => [`${Object.keys(route.kind)[0]} at ${route.path}`, route, built[i]] as const);
  });

  it("builds a route of every kind", () => {
    expect(new Set(cases.map(([, route]) => Object.keys(route.kind)[0]))).toEqual(ROUTE_KINDS);
  });

  it.each(cases)("%s", (_name, route, edge) => {
    const claims = routeAnswerers(route).flatMap((a) => a.claims);
    // The ones the Router names methods from are the ones the check reads.
    expect(edge.claims).toEqual(claims);
    const tried = new Set(claims.flatMap(triedPathnames));
    const disagree: string[] = [];
    for (const host of HOSTS) {
      for (const p of tried) {
        const url = new URL(`https://${host}${p}`);
        // Which claims take the pathname, read once; a claim that does is
        // asked again with each method and the host.
        const takes = claims.filter((c) => claimAnswers({ methods: "any", pathname: c.pathname }, "GET", url));
        for (const method of METHODS) {
          const answered = takes.some((c) => claimAnswers(c, method, url));
          if (edge.match(new Request(url, { method })) !== answered) disagree.push(`${method} ${url.href}`);
        }
      }
    }
    expect(disagree).toEqual([]);
  });
});

// ── Which claims a request reaches ─────────────────────────────────────────

const answerer = (name: string, ...claims: Claim[]): Answerer => ({ name, claims });

/** Whether `earlier` take every pathname `pathname` takes, so that no request reaches a claim to it after theirs. */
const covers = (earlier: readonly string[], pathname: string): boolean =>
  unreachable([answerer("earlier", ...earlier.map(any)), answerer("later", any(pathname))]) !== undefined;

describe("a claim the ones before it cover", () => {
  it.each([
    [["/*"], "/a", true],
    [["/a", "/a/*"], "/a/:p", true],
    [["/a", "/a/*"], "/a/:p+", true],
    [["/:p"], "/a", true],
    [["/a", "/b"], "/:p", false], // "/x": a segment neither names
    [["/:p+"], "/a/b", true],
    [["/a/:p"], "/a/*", false],   // "/a/" and "/a/x/x"
    [["/:p+"], "/*", false],      // "/", whose one segment is empty
    [["/:p+", "/"], "/*", false], // "//"
    [["/a/*"], "/a", false],
    [[], "/a", false],
    [["/v2/:name+/blobs/:digest"], "/v2/:name+/blobs/uploads/", false],
    [["/v2/:name+/blobs/:digest"], "/v2/:name+/blobs/uploads", true],
  ] as const)("%j covers %s: %s", (earlier, pathname, expected) => {
    expect(covers(earlier, pathname)).toBe(expected);
  });

  // The decision against a count: a pattern is covered when every pathname it
  // takes, of up to five segments, a cover takes too. Patterns of up to three
  // segments, each a literal, `:p`, `:p+`, or last `*`, over the segments that
  // tell them apart.
  it("agrees with a count over every pathname of up to five segments", () => {
    const random = seeded(0x5eed);
    const SEGMENTS = ["a", "b", "", ":p", ":p+"];
    const pattern = (): string => {
      const length = 1 + Math.floor(random() * 3);
      const written = Array.from({ length }, () => SEGMENTS[Math.floor(random() * SEGMENTS.length)]);
      if (random() < 0.3) written[length - 1] = "*";
      return `/${written.join("/")}`;
    };
    const tried = pathnames(["a", "b", "", "x"], 5).map((p) => new URL(ORIGIN + p));
    const takes = (p: string) => tried.map((url) => claimAnswers(any(p), "GET", url));
    const disagree: string[] = [];
    for (let n = 0; n < 300; n++) {
      const covered = pattern();
      const earlier = Array.from({ length: Math.floor(random() * 4) }, pattern);
      const counted = takes(covered);
      const coverTakes = earlier.map(takes);
      const byCount = counted.every((taken, i) => !taken || coverTakes.some((c) => c[i]));
      if (covers(earlier, covered) !== byCount) disagree.push(`${JSON.stringify(earlier)} covers ${covered}: ${byCount}`);
    }
    expect(disagree).toEqual([]);
  });
});

describe("unreachable", () => {
  it("finds a claim an earlier answerer takes in full, and names who takes it", () => {
    const first = answerer("first", { methods: ["GET"], pathname: "/a" });
    const second = answerer("second", { methods: ["GET"], pathname: "/a" });
    expect(unreachable([first, second])).toEqual({ answerer: second, claim: second.claims[0], before: [first] });
  });

  it("reads each answerer's claims apart: one taken in full is found among others that are not", () => {
    const first = answerer("first", any("/a"));
    const second = answerer("second", any("/b"), any("/a"));
    expect(unreachable([first, second])).toEqual({ answerer: second, claim: any("/a"), before: [first] });
  });

  it("takes a claim in full only with every method it answers", () => {
    const get = answerer("get", { methods: ["GET"], pathname: "/a" });
    expect(unreachable([get, answerer("any", any("/a"))])).toBeUndefined();
    expect(unreachable([answerer("any", any("/a")), get])).toEqual({ answerer: get, claim: get.claims[0], before: [expect.objectContaining({ name: "any" })] });
    // GET and POST between them leave every other method.
    const post = answerer("post", { methods: ["POST"], pathname: "/a" });
    expect(unreachable([get, post, answerer("any", any("/a"))])).toBeUndefined();
  });

  it("takes a claim in full only at every host it answers", () => {
    const at = (name: string, host: string) => answerer(name, { methods: "any", host, pathname: "/*" });
    const [alice, again] = [at("alice", "alice.example"), at("again", "alice.example")];
    expect(unreachable([alice, answerer("every host", any("/a"))])).toBeUndefined();
    expect(unreachable([alice, again])).toEqual({ answerer: again, claim: again.claims[0], before: [alice] });
    expect(unreachable([at("bob", "bob.example"), alice])).toBeUndefined();
    // A request for a host a claim names is that claim's, whatever comes before it.
    expect(unreachable([answerer("every host", any("/*")), alice])).toBeUndefined();
  });

  it("names each earlier answerer that takes part of the claim", () => {
    const exact = answerer("exact", any("/a"));
    const below = answerer("below", any("/a/*"));
    const elsewhere = answerer("elsewhere", any("/b"));
    const all = answerer("all", ...beneath("/a"));
    expect(unreachable([exact, elsewhere, below, all])).toEqual({ answerer: all, claim: any("/a"), before: [exact] });
    const later = answerer("later", any("/a/:p"));
    expect(unreachable([exact, elsewhere, below, later])?.before).toEqual([below]);
  });

  // The decision against a count over every request: each method a claim
  // names and one none does, each host a claim names and one none does, and
  // every pathname of up to four segments. A request for a host some claim
  // names is asked of the claims that name it alone, as the Router asks them.
  it("agrees with a count over every request of up to four segments", () => {
    const random = seeded(0xc1a1);
    const SEGMENTS = ["a", "b", "", ":p", ":p+"];
    const METHOD_SETS: Claim["methods"][] = ["any", ["GET"], ["POST"], ["GET", "POST"]];
    const HOST_CHOICES = [undefined, undefined, undefined, "h1", "h2"];
    const pick = <T>(of: readonly T[]): T => of[Math.floor(random() * of.length)];
    const claim = (): Claim => {
      const host = pick(HOST_CHOICES);
      if (host !== undefined) return { methods: "any", host, pathname: "/*" };
      const length = 1 + Math.floor(random() * 2);
      const written = Array.from({ length }, () => pick(SEGMENTS));
      if (random() < 0.3) written[length - 1] = "*";
      return { methods: pick(METHOD_SETS), pathname: `/${written.join("/")}` };
    };
    const paths = pathnames(["a", "b", "", "x"], 4);
    const pathUrls = paths.map((p) => new URL(ORIGIN + p));
    const requests = ["h1", "h2", "other"].flatMap((host) =>
      paths.flatMap((p, path) =>
        ["GET", "POST", "DELETE"].map((method) => ({ host, path, method, url: new URL(`https://${host}${p}`) })),
      ),
    );
    // Which requests a claim takes, among claims that name `hosts`: its
    // pathnames read once, then each request at one of them asked with its
    // method and host.
    const takenBy = (c: Claim, hosts: ReadonlySet<string | undefined>): boolean[] => {
      const pathTaken = pathUrls.map((url) => claimAnswers(any(c.pathname), "GET", url));
      return requests.map((r) => pathTaken[r.path] && claimAnswers(c, r.method, r.url) && (c.host !== undefined || !hosts.has(r.host)));
    };
    const disagree: string[] = [];
    for (let n = 0; n < 150; n++) {
      const answerers = Array.from({ length: 2 + Math.floor(random() * 3) }, (_, i) =>
        answerer(`a${i}`, ...Array.from({ length: 1 + Math.floor(random() * 2) }, claim)),
      );
      const hosts = new Set(answerers.flatMap((a) => a.claims.map((c) => c.host)));
      const taken = new Map(answerers.flatMap((a) => a.claims.map((c) => [c, takenBy(c, hosts)] as const)));
      let byCount: { answerer: Answerer; claim: Claim } | undefined;
      search: for (const [i, a] of answerers.entries()) {
        const earlier = answerers.slice(0, i).flatMap((e) => e.claims.map((c) => taken.get(c)!));
        for (const c of a.claims) {
          if (taken.get(c)!.every((t, r) => !t || earlier.some((e) => e[r]))) {
            byCount = { answerer: a, claim: c };
            break search;
          }
        }
      }
      const found = unreachable(answerers);
      if (found?.answerer !== byCount?.answerer || found?.claim !== byCount?.claim) {
        disagree.push(JSON.stringify(answerers));
      }
    }
    expect(disagree).toEqual([]);
  });
});

/** A seeded generator of numbers in [0, 1) (mulberry32), so a failure repeats. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ── A declared path and host ───────────────────────────────────────────────

describe("pathProblem", () => {
  it.each(["/", "/a", "/a/b", "/.well-known", "/%7e", "/A", "/a:b"])("%s names a place a request reaches", (path) => {
    expect(pathProblem(path)).toBeUndefined();
  });

  it.each([
    ["/a/", "it has an empty segment"],
    ["/a//b", "it has an empty segment"],
    ["//a", "a URL parser reads it as another path"],
    ["a", "a URL parser reads it as another path"],
    ["", "a URL parser reads it as another path"],
    ["/a?b", "a URL parser reads it as another path"],
    ["/a#b", "a URL parser reads it as another path"],
    ["/a b", "a URL parser reads it as another path"],
    ["/a\\b", "a URL parser reads it as another path"],
    ["/a/../b", "a URL parser reads it as another path"],
    ["/\\\\[", "a URL parser reads it as another path"],
  ])("%j names none: %s", (path, problem) => {
    expect(pathProblem(path)).toBe(problem);
  });
});

describe("pathBeneath", () => {
  // The paths up to four segments, each the prefixes' own, one a prefix is
  // the start of, or empty.
  const paths = pathnames(["a", "b", "ab", "a:b", ""], 4);

  it.each(["/", "/a", "/a/b", "/a:b", "/b/a/b"])("leaves something of a path exactly where the claims beneath %s take it", (at) => {
    const claims = beneath(at);
    for (const path of paths) {
      const left = pathBeneath(path, at);
      expect(left !== undefined, path).toBe(claims.some((c) => claimAnswers(c, "GET", new URL(ORIGIN + path))));
      if (left !== undefined) expect(`${at === "/" ? "" : at}${left}`).toBe(path);
    }
  });

  it("leaves nothing of the prefix itself, and every path whole of an empty prefix", () => {
    expect(pathBeneath("/a/b", "/a/b")).toBe("");
    for (const path of paths) expect(pathBeneath(path, "")).toBe(path);
  });
});

describe("hostProblem", () => {
  it.each(["alice.example", "alice.example.", "127.0.0.1", "[::1]", "xn--bcher-kva.example"])("%s names a host", (host) => {
    expect(hostProblem(host)).toBeUndefined();
  });

  it.each(["Alice.example", "alice.example:443", "user@alice.example", "alice.example/a", "a b", "0x7f.0.0.1", "bücher.example", ""])(
    "%j names none",
    (host) => {
      expect(hostProblem(host)).toBe("a URL parser reads it as another host, or as no host");
    },
  );

  // A URL parser keeps each of these as it is written.
  it.each([
    ["*", 'it holds a "*", and it names one host, never a pattern'],
    ["*.alice.example", 'it holds a "*", and it names one host, never a pattern'],
    ["alice.*", 'it holds a "*", and it names one host, never a pattern'],
    [".alice.example", "it has an empty label"],
    ["alice..example", "it has an empty label"],
    [".", "it has an empty label"],
  ])("%j is no one host's name", (host, problem) => {
    expect(new URL(`https://${host}/`).hostname).toBe(host);
    expect(hostProblem(host)).toBe(problem);
  });
});

// ── The check ──────────────────────────────────────────────────────────────

describe("checkGateway: where each route answers", () => {
  const refused = (g: Gateway, message: string) => expect(() => instantiate(g)).toThrow(new TypeError(message));

  it.each([
    ["disclosure", { disclosure: null }, "/interlace/peers/:fp", "/interlace/peers"],
    ["wellKnownIdentityBridge", { wellKnownIdentityBridge: null }, "/.well-known/identity-bridge", "/"],
    ["serviceBindingProxy", { serviceBindingProxy: { binding: "NOTME", stripPrefix: "" } }, "/id", "/identity"],
    ["ociRegistry", { ociRegistry: null }, "/v3", "/v2"],
    ["vaultProxy", { vaultProxy: { bundleIdName: "" } }, "/vault", "/vault/proxy"],
  ] as const)("holds a %s route to where its kind is mounted", (kind, routeKind, path, mount) => {
    refused(gateway({ path, kind: routeKind } as Route), `manifest: ${kind} route must have path "${mount}"; got "${path}"`);
  });

  it.each([
    ["/a/", "it has an empty segment"],
    ["a", "a URL parser reads it as another path"],
    ["/a?b", "a URL parser reads it as another path"],
  ])("refuses a route mounted at %j", (path, problem) => {
    refused(gateway(proxyAt(path)), `manifest: route 1 (httpProxy at ${JSON.stringify(path)}) is mounted where no request reaches: ${problem}`);
  });

  it.each([
    ["httpProxy", "/proxy", (stripPrefix: string) => ({ httpProxy: { urlBinding: "U", stripPrefix } }), ["", "/", "/proxy"], ["/pro", "/proxy/", "/proxy/a", "proxy", "/other"]],
    ["httpProxy", "/a/b", (stripPrefix: string) => ({ httpProxy: { urlBinding: "U", stripPrefix } }), ["", "/", "/a", "/a/b"], ["/b", "/a/b/c", "a/b"]],
    ["serviceBindingProxy", "/identity", (stripPrefix: string) => ({ serviceBindingProxy: { binding: "NOTME", stripPrefix } }), ["", "/", "/identity"], ["/id", "/identity/", "/identity/a", "identity"]],
  ] as const)("holds the prefix a %s route at %s strips to its path or one above it", (kind, path, stripping, taken, others) => {
    for (const stripPrefix of taken) {
      expect(() => instantiate(gateway({ path, kind: stripping(stripPrefix) })), stripPrefix).not.toThrow();
    }
    for (const stripPrefix of others) {
      refused(
        gateway({ path, kind: stripping(stripPrefix) }),
        `manifest: ${kind} route at "${path}" has the stripPrefix ${JSON.stringify(stripPrefix)}, which is neither that path nor a path above it`,
      );
    }
  });

  it("refuses a route the routes before it answer in full", () => {
    refused(
      gateway(proxyAt("/v2"), { path: "/v2", kind: { ociRegistry: null } }),
      'manifest: route 2 (ociRegistry at "/v2") can answer no GET or HEAD request to /v2/: route 1 (httpProxy at "/v2") answers each one first',
    );
    refused(
      gateway(proxyAt("/.well-known"), { path: "/", kind: { wellKnownIdentityBridge: null } }),
      'manifest: route 2 (wellKnownIdentityBridge at "/") can answer no GET or HEAD request to /.well-known/openid-configuration: route 1 (httpProxy at "/.well-known") answers each one first',
    );
    // One endpoint taken is enough: the catalog would never be served.
    refused(
      gateway(proxyAt("/v2/_catalog"), { path: "/v2", kind: { ociRegistry: null } }),
      'manifest: route 2 (ociRegistry at "/v2") can answer no GET or HEAD request to /v2/_catalog: route 1 (httpProxy at "/v2/_catalog") answers each one first',
    );
    refused(
      gateway(proxyAt("/a"), proxyAt("/a")),
      'manifest: route 2 (httpProxy at "/a") can answer no request to /a: route 1 (httpProxy at "/a") answers each one first',
    );
  });

  it("serves two routes at one path, or one beneath another, while each answers a request", () => {
    expect(() => instantiate(gateway({ path: "/", kind: { wellKnownIdentityBridge: null } }, proxyAt("/.well-known")))).not.toThrow();
    expect(() => instantiate(gateway({ path: "/", kind: { wellKnownIdentityBridge: null } }, proxyAt("/")))).not.toThrow();
    expect(() => instantiate(gateway(proxyAt("/a/b"), proxyAt("/a")))).not.toThrow();
    expect(() =>
      instantiate(gateway(tenantsAt("/", sni("alice", "alice.example")), { path: "/", kind: { wellKnownIdentityBridge: null } })),
    ).not.toThrow();
    // A tenant's host is its row's, whatever a route before it takes (ADR-0002, amended 2026-12-26).
    expect(() => instantiate(gateway(proxyAt("/"), tenantsAt("/", sni("alice", "alice.example"))))).not.toThrow();
  });

  it("refuses a second route that names a tenant's host, so each host is one route's", () => {
    refused(
      gateway(tenantsAt("/", sni("alice", "alice.example")), tenantsAt("/", sni("bob", "bob.example"), sni("carol", "alice.example"))),
      'manifest: row "carol" of route 2 (tenantDispatch at "/") can answer no request to /* at alice.example: row "alice" of route 1 (tenantDispatch at "/") answers each one first',
    );
  });

  it("holds each tenant row to its route's path", () => {
    refused(
      gateway(tenantsAt("/t", sni("alice", "alice.example"))),
      'manifest: row "alice" of route 1 (tenantDispatch at "/t") answers a request to /* at alice.example, which is not at or beneath the route\'s path',
    );
    refused(
      gateway(tenantsAt("/t", prefix("bob", "/u/bob"))),
      'manifest: row "bob" of route 1 (tenantDispatch at "/t") answers a request to /u/bob, which is not at or beneath the route\'s path',
    );
    expect(() => instantiate(gateway(tenantsAt("/t", prefix("bob", "/t/bob"))))).not.toThrow();
  });

  it("refuses a tenant row the rows before it answer in full, in the order the table reads them", () => {
    refused(
      gateway(tenantsAt("/", prefix("a-outer", "/t/a"), prefix("a-inner", "/t/a/sub"))),
      'manifest: row "a-inner" of route 1 (tenantDispatch at "/") can answer no request to /t/a/sub: row "a-outer" of route 1 (tenantDispatch at "/") answers each one first',
    );
    expect(() => instantiate(gateway(tenantsAt("/", prefix("a-inner", "/t/a/sub"), prefix("a-outer", "/t/a"))))).not.toThrow();
    // SNI rows are read first, whatever their place in the table.
    refused(
      gateway(tenantsAt("/", prefix("rest", "/"), sni("alice", "alice.example"), prefix("bob", "/t/bob"))),
      'manifest: row "bob" of route 1 (tenantDispatch at "/") can answer no request to /t/bob: row "rest" of route 1 (tenantDispatch at "/") answers each one first',
    );
  });
});
