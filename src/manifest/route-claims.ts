// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Where each route answers (ADR-0002, amended 2026-12-24).
//
// A route's declared path is where it is mounted: it answers requests at that
// path or beneath it, segment by segment, and no others. What it answers there
// are its claims, each a set of requests: the ones for a tenant's host, or, at
// every other host, the ones its methods and its pathnames name, the pathnames
// written in URLPattern's syntax. A route matches a request by its claims
// (`claimMatcher`, src/router.ts), the router answers a request no route takes
// by the methods they name at its path, and `checkGateway` (./check.ts) reads
// the same claims: each lies at or beneath its route's path, and none is
// answered in full by the routes before it, since the router gives a request
// to the first route that matches it.
//
// A kind whose route serves a surface where a specification or a client looks
// for it is mounted there, and this file states its mount and its claims
// (`FIXED_MOUNTS`): the OCI distribution API at /v2, the well-known URIs that
// RFC 8615 places at a host's root, the MCP edge a run's shim forwards to. An
// httpProxy route takes all of its declared path (`beneath`), and each row of
// a tenantDispatch route claims what its mode matches (`tenantRowClaims`).
//
// It imports nothing that reaches a platform, so the CLI runs the check under
// Node, which has no URLPattern on every release cloister runs on. It reads a
// pattern as URLPattern reads the patterns it accepts (`claimSegments`), and a
// test holds the reading to URLPattern's (test/manifest/route-claims.test.ts).

import { parsedUrl } from "../wire/url.ts";
import { MCP_PATH, VAULT_PROXY_PATH, VAULT_PROXY_PREFIX } from "./route-paths.ts";
import type { Route, RouteKind, TenantDispatchRow } from "./types.ts";

/**
 * The methods a claim answers: every method, or the ones it names. A method
 * is case-sensitive (RFC 9110 §9.1), so a name is compared as written.
 */
export type ClaimMethods = "any" | readonly string[];

/**
 * A set of requests a route answers. One that names a host is a tenant's, and
 * takes every request for it: the Router gives its route each of them, before
 * it asks any claim that names none (ADR-0002, amended 2026-12-26). So one
 * that names none answers at every host but those.
 */
export type Claim = HostClaim | PathClaim;

/** Every request for one host. */
export interface HostClaim {
  readonly methods: "any";
  /** As a request URL's hostname reads. */
  readonly host: string;
  readonly pathname: "/*";
  readonly leased?: undefined;
}

/** Requests by some methods for some paths, at every host no claim names. */
export interface PathClaim {
  readonly methods: ClaimMethods;
  readonly host?: undefined;
  /**
   * The pathnames it answers, in URLPattern's syntax and in whole segments:
   * each segment a literal, `:name` (one segment, not empty), `:name+` (one
   * or more of those), or, last, `*` (the rest of the path: one or more
   * segments, any of them empty).
   */
  readonly pathname: string;
  /**
   * Set where a lease admits a request the claim takes (`gateAndVerify`,
   * src/routes/lease-middleware.ts): each one, or, of a claim that takes any
   * method, those of one of them.
   */
  readonly leased?: true;
}

/** Where a kind is mounted, and what its route answers there. */
export interface Mount {
  /** The path a route of the kind declares. */
  readonly path: string;
  readonly claims: readonly PathClaim[];
}

/** A route kind's name: the one key its declaration's `kind` union holds. */
export type KindName = RouteKind extends infer K ? (K extends unknown ? keyof K : never) : never;

/** The kinds whose route serves where this file mounts it, whatever a declaration names. */
export type FixedKind = Exclude<KindName, "httpProxy" | "tenantDispatch">;

// ── The fixed kinds ───────────────────────────────────────────────────────

/** The health route's path. */
export const HEALTH_PATH = "/health";

/** The interlace discovery document's path (ADR-0007). */
export const WELL_KNOWN_INTERLACE_PATH = "/.well-known/interlace/index.json";

/** A peer's disclosure stream (ADR-0007 §11). */
export const DISCLOSURE_PATH = "/interlace/peers/:fp";

/** What the notme identity proxy forwards: every path beneath /identity/. */
export const IDENTITY_PROXY_PATH = "/identity/*";

/**
 * The identity bridge's endpoints: OpenID Connect discovery and its JWK Set,
 * WebFinger (RFC 7033) and NIP-05, at the host's root as RFC 8615 places a
 * well-known URI, and the OAuth token endpoint (RFC 6749 §4.4).
 */
export const IDENTITY_BRIDGE_PATHS = {
  oidcDiscovery: "/.well-known/openid-configuration",
  jwks:          "/.well-known/jwks.json",
  webfinger:     "/.well-known/webfinger",
  nostr:         "/.well-known/nostr.json",
  oauthToken:    "/oauth/token",
} as const;

/**
 * The OCI distribution API's endpoints the registry serves (OCI Distribution
 * Spec v1.1). `:name+` is a repository name of one or more segments.
 */
export const OCI_REGISTRY_PATHS = {
  version:       "/v2/",
  // Some clients ask for the version check without its slash.
  versionBare:   "/v2",
  catalog:       "/v2/_catalog",
  tags:          "/v2/:name+/tags/list",
  manifest:      "/v2/:name+/manifests/:reference",
  blob:          "/v2/:name+/blobs/:digest",
  uploadBegin:   "/v2/:name+/blobs/uploads/",
  uploadSession: "/v2/:name+/blobs/uploads/:uuid",
} as const;

/** The MCP registry's server listing and a server's entry (ADR-0016). */
export const MCP_REGISTRY_PATHS = {
  list:   "/.well-known/mcp-registry/v0.1/servers",
  detail: "/.well-known/mcp-registry/v0.1/servers/:name+",
} as const;

/** The archival CA bundle's list and an epoch's bundle (RECEIPTS.md §2.3). */
export const CA_BUNDLE_PATHS = {
  list:  "/interlace/ca-bundle",
  epoch: "/interlace/ca-bundle/:epoch",
} as const;

/**
 * How a client reads what a path names: by GET, or by HEAD, which asks for
 * the GET's answer without its content (RFC 9110 §9.3.2). A route answers
 * both with the answer it writes for a GET. The runtime sends a HEAD's
 * without the content, and with the content's length.
 */
const READ = ["GET", "HEAD"] as const;
const claim = (methods: ClaimMethods, pathname: string): PathClaim => ({ methods, pathname });
const leasedClaim = (methods: ClaimMethods, pathname: string): PathClaim => ({ methods, pathname, leased: true });

/**
 * The requests of a push to the registry: the POST that begins an upload, each
 * request of that upload, and the PUT of a manifest. The registry admits each
 * of these by a lease that may write the repository it names, and signs a
 * receipt for its 2xx answer (ADR-0029); it answers any other request whoever
 * asks. The harness shim signs these alone (ADR-0040, amended three times
 * 2026-12-26).
 */
export const OCI_PUSH_CLAIMS = [
  leasedClaim(["PUT"], OCI_REGISTRY_PATHS.manifest),
  leasedClaim(["POST"], OCI_REGISTRY_PATHS.uploadBegin),
  leasedClaim([...READ, "PATCH", "PUT", "DELETE"], OCI_REGISTRY_PATHS.uploadSession),
] as const;

/** Where each fixed kind is mounted, and what its route answers there. */
export const FIXED_MOUNTS = {
  health: { path: HEALTH_PATH, claims: [claim(READ, HEALTH_PATH)] },
  // The edge answers every method at its path: POST, a preflight, and the 405
  // for the rest under the headers a page the operator names reads it by,
  // which the Router's lacks.
  mcp: { path: MCP_PATH, claims: [leasedClaim("any", MCP_PATH)] },
  serviceBindingProxy: { path: "/identity", claims: [claim("any", IDENTITY_PROXY_PATH)] },
  wellKnownInterlace: {
    path: WELL_KNOWN_INTERLACE_PATH,
    claims: [claim(READ, WELL_KNOWN_INTERLACE_PATH)],
  },
  // No HEAD: a disclosure is content a receipt is signed over (RECEIPTS.md
  // §2.1), and a HEAD's answer has none.
  disclosure: { path: "/interlace/peers", claims: [leasedClaim(["GET"], DISCLOSURE_PATH)] },
  // Mounted at the root, which holds every path it serves.
  wellKnownIdentityBridge: {
    path: "/",
    claims: [
      claim(READ, IDENTITY_BRIDGE_PATHS.oidcDiscovery),
      claim(READ, IDENTITY_BRIDGE_PATHS.jwks),
      claim(READ, IDENTITY_BRIDGE_PATHS.webfinger),
      claim(READ, IDENTITY_BRIDGE_PATHS.nostr),
      leasedClaim(["POST"], IDENTITY_BRIDGE_PATHS.oauthToken),
    ],
  },
  ociRegistry: {
    path: "/v2",
    claims: [
      claim(READ, OCI_REGISTRY_PATHS.version),
      claim(READ, OCI_REGISTRY_PATHS.versionBare),
      claim(READ, OCI_REGISTRY_PATHS.catalog),
      claim(READ, OCI_REGISTRY_PATHS.tags),
      claim(READ, OCI_REGISTRY_PATHS.manifest),
      claim(READ, OCI_REGISTRY_PATHS.blob),
      ...OCI_PUSH_CLAIMS,
    ],
  },
  wellKnownMcpRegistry: {
    path: "/.well-known/mcp-registry",
    claims: [claim(READ, MCP_REGISTRY_PATHS.list), claim(READ, MCP_REGISTRY_PATHS.detail)],
  },
  caBundle: {
    path: "/interlace/ca-bundle",
    claims: [claim(READ, CA_BUNDLE_PATHS.list), claim(READ, CA_BUNDLE_PATHS.epoch)],
  },
  vaultProxy: { path: VAULT_PROXY_PATH, claims: [leasedClaim("any", `${VAULT_PROXY_PREFIX}*`)] },
} as const satisfies Record<FixedKind, Mount>;

// ── A declared path ───────────────────────────────────────────────────────

/** The characters URLPattern's pattern syntax reads as other than themselves. */
const PATTERN_SYNTAX = new Set(["\\", ":", "*", "(", ")", "{", "}", "?", "+"]);

/**
 * Why `path` names no place a request reaches, or undefined when it names
 * one: it is `/` or whole segments, none empty, written as a URL parser
 * writes a pathname (WHATWG URL), since that is what the gateway reads of a
 * request. A route's path is read so, and a tenant row's prefix.
 */
export function pathProblem(path: string): string | undefined {
  if (parsedUrl(path, "https://gateway.invalid")?.pathname !== path) {
    return "a URL parser reads it as another path";
  }
  if (path !== "/" && path.slice(1).split("/").includes("")) return "it has an empty segment";
  return undefined;
}

/**
 * Why `host` names no host a request reaches, or undefined when it names
 * one: a request URL's hostname, as a URL parser writes it (lowercase, a
 * name of Unicode written in punycode). It is one host: a URL parser takes
 * `*` for a character of a name and keeps an empty label, and what holds
 * either was meant for the names beneath one, or is no name. (A name's last
 * dot is the root's, so `example.com.` is a host, and another one than
 * `example.com`.) A tenant's SNI value is read so, and each host the
 * gateway's settings name (src/routes/gateway-names.ts).
 */
export function hostProblem(host: string): string | undefined {
  if (parsedUrl(`https://${host}/`)?.hostname !== host) {
    return "a URL parser reads it as another host, or as no host";
  }
  if (host.includes("*")) return "it holds a \"*\", and it names one host, never a pattern";
  if (host.startsWith(".") || host.includes("..")) return "it has an empty label";
  return undefined;
}

/** The pattern that answers `path` alone, each character URLPattern reads as syntax escaped. */
function literalPattern(path: string): string {
  return path
    .split("/")
    .map((segment) => [...segment].map((c) => (PATTERN_SYNTAX.has(c) ? `\\${c}` : c)).join(""))
    .join("/");
}

/** The claims of a route that takes all of `path`: the path and every path beneath it. */
export function beneath(path: string): PathClaim[] {
  if (path === "/") return [claim("any", "/*")];
  const pattern = literalPattern(path);
  return [claim("any", pattern), claim("any", `${pattern}/*`)];
}

/**
 * What is left of a request's path once `prefix` is taken off, or undefined
 * when the path is neither `prefix` nor beneath it: a path `beneath(prefix)`
 * does not claim. Nothing is left of the prefix itself. The root holds every
 * path, and taking it off, or an empty prefix, leaves the path as it is.
 */
export function pathBeneath(pathname: string, prefix: string): string | undefined {
  const taken = prefix === "/" ? "" : prefix;
  return pathname === taken || pathname.startsWith(`${taken}/`) ? pathname.slice(taken.length) : undefined;
}

/**
 * What a tenantDispatch row answers (`matchTenant`, src/routes/tenant-dispatch.ts):
 * an SNI row every request to its host, a path-prefix row every request at its
 * prefix or beneath it.
 */
export function tenantRowClaims(row: TenantDispatchRow): Claim[] {
  return row.mode === "sni"
    ? [{ methods: "any", host: row.matchValue, pathname: "/*" }]
    : beneath(row.matchValue);
}

/** A route's kind. */
export function routeKind(route: Route): KindName {
  // The zod schema the declaration passed holds `kind` to one key of the union.
  return Object.keys(route.kind)[0] as KindName;
}

/** What answers a route's requests: the route, or each of its rows in the order it reads them. */
export interface RouteAnswerer {
  /** The tenantDispatch row that answers, when one does. */
  readonly row?: TenantDispatchRow;
  readonly claims: readonly Claim[];
}

/**
 * Who answers what of a route's requests. A route answers for itself, except
 * that each row of a tenantDispatch route answers for itself, in the order
 * `matchTenant` reads them: every SNI row, then each path-prefix row in turn.
 * A fixed kind answers its mount's claims, whatever path it declares; the
 * check holds the path to the mount.
 */
export function routeAnswerers(route: Route): RouteAnswerer[] {
  const k = route.kind;
  if ("tenantDispatch" in k) {
    const rows = k.tenantDispatch.tenants;
    return [...rows.filter((r) => r.mode === "sni"), ...rows.filter((r) => r.mode !== "sni")].map(
      (row) => ({ row, claims: tenantRowClaims(row) }),
    );
  }
  if ("httpProxy" in k) return [{ claims: beneath(route.path) }];
  return [{ claims: FIXED_MOUNTS[routeKind(route) as FixedKind].claims }];
}

// ── Reading a claim's pathnames ───────────────────────────────────────────

/** A segment of a claim's pattern, as URLPattern reads it. */
type Segment =
  | { readonly kind: "literal"; readonly text: string }
  | { readonly kind: "one" }
  | { readonly kind: "oneOrMore" }
  | { readonly kind: "rest" };

/** A parameter's name: the ASCII subset of what URLPattern takes. */
const NAME = /^[A-Za-z_$][\w$]*$/;

/**
 * A claim's pattern, segment by segment. It refuses, by name, URLPattern
 * syntax beyond whole segments (a group, a regular expression, a modifier
 * other than `+` on a whole `:name`, a `*` before the last segment), and an
 * escaped `/`, which would span segments.
 */
export function claimSegments(pathname: string): Segment[] {
  if (!pathname.startsWith("/")) {
    throw new TypeError(`the claim pattern ${JSON.stringify(pathname)} does not begin with "/"`);
  }
  const written = [""];
  for (let i = 1; i < pathname.length; i++) {
    const c = pathname[i];
    if (c === "/") written.push("");
    else if (c === "\\") {
      written[written.length - 1] += c + (pathname[i + 1] ?? "");
      i++;
    } else written[written.length - 1] += c;
  }
  return written.map((text, i) => segmentOf(text, i === written.length - 1, pathname));
}

function segmentOf(text: string, last: boolean, pathname: string): Segment {
  const refused = (why: string) =>
    new TypeError(`the claim pattern ${JSON.stringify(pathname)} ${why}`);
  if (text === "*") {
    if (!last) throw refused("has a * before its last segment");
    return { kind: "rest" };
  }
  if (text.startsWith(":")) {
    const oneOrMore = text.endsWith("+");
    if (!NAME.test(text.slice(1, oneOrMore ? -1 : undefined))) {
      throw refused(`has a segment that is no whole :name or :name+: ${JSON.stringify(text)}`);
    }
    return oneOrMore ? { kind: "oneOrMore" } : { kind: "one" };
  }
  let literal = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") {
      const escaped = text[i + 1];
      if (escaped === undefined || escaped === "/") {
        throw refused(`escapes ${escaped === undefined ? "nothing" : "a /"} in ${JSON.stringify(text)}`);
      }
      literal += escaped;
      i++;
    } else if (PATTERN_SYNTAX.has(c)) {
      throw refused(`writes ${c} unescaped in the literal segment ${JSON.stringify(text)}`);
    } else literal += c;
  }
  return { kind: "literal", text: literal };
}

/** Whether a pattern's segment takes a pathname's segment. */
function takes(segment: Segment, text: string): boolean {
  switch (segment.kind) {
    case "literal": return text === segment.text;
    case "one":
    case "oneOrMore": return text !== "";
    case "rest": return true;
  }
}

/**
 * The states a pattern is in after one more of a pathname's segments, from
 * each of `states`. State i has read the pattern's first i segments, so the
 * last state takes the pathname, and a `:name+` or a `*` takes more segments
 * in the state after it.
 */
function step(pattern: readonly Segment[], states: Iterable<number>, text: string): Set<number> {
  const next = new Set<number>();
  for (const state of states) {
    const at = pattern[state];
    if (at !== undefined && takes(at, text)) next.add(state + 1);
    const before = pattern[state - 1];
    if (before !== undefined && (before.kind === "rest" || (before.kind === "oneOrMore" && text !== ""))) {
      next.add(state);
    }
  }
  return next;
}

/** A pathname's segments: what follows its leading slash, split at each slash. */
function pathnameSegments(pathname: string): string[] {
  return pathname.slice(1).split("/");
}

function patternTakes(pattern: readonly Segment[], pathname: string): boolean {
  let states: Set<number> = new Set([0]);
  for (const text of pathnameSegments(pathname)) states = step(pattern, states, text);
  return states.has(pattern.length);
}

/** Whether `claim` answers a request by `method` to `url`, read as URLPattern reads its pattern. */
export function claimAnswers(claim: Claim, method: string, url: URL): boolean {
  return (
    (claim.methods === "any" || claim.methods.includes(method)) &&
    (claim.host === undefined || claim.host === url.hostname) &&
    patternTakes(claimSegments(claim.pathname), url.pathname)
  );
}

/** Whether every pathname a claim takes lies at `path` or beneath it, segment by segment. */
export function claimBeneath(claim: Claim, path: string): boolean {
  if (path === "/") return true;
  const mount = pathnameSegments(path);
  const pattern = claimSegments(claim.pathname);
  return mount.every((text, i) => {
    const at = pattern[i];
    return at !== undefined && at.kind === "literal" && at.text === text;
  });
}

// ── Which claims a request can reach ──────────────────────────────────────

/**
 * The segments that tell the patterns apart: each literal any of them writes,
 * the empty segment, and "/", which stands for every other segment. No
 * segment holds a slash, and a pattern takes every segment that is not empty
 * and is none of its literals alike.
 */
function alphabet(patterns: readonly (readonly Segment[])[]): string[] {
  const literals = patterns.flat().flatMap((s) => (s.kind === "literal" ? [s.text] : []));
  return [...new Set(["", "/", ...literals])];
}

/**
 * Whether every pathname `pattern` takes, one of `cover` takes too. It walks
 * the pattern's states with the set of states each of `cover` can be in, over
 * the segments they read alike, and finds a pathname the pattern takes and no
 * cover does, if one exists: the containment check of regular languages.
 */
function covered(pattern: readonly Segment[], cover: readonly (readonly Segment[])[]): boolean {
  const segments = alphabet([pattern, ...cover]);
  type Node = { readonly at: number; readonly covers: readonly ReadonlySet<number>[] };
  const key = (n: Node) =>
    `${n.at}|${n.covers.map((s) => [...s].sort((a, b) => a - b).join(",")).join("|")}`;
  const start: Node = { at: 0, covers: cover.map(() => new Set([0])) };
  const seen = new Set([key(start)]);
  const queue = [start];
  for (let i = 0; i < queue.length; i++) {
    const node = queue[i];
    for (const text of segments) {
      const covers = cover.map((c, j) => step(c, node.covers[j], text));
      for (const at of step(pattern, [node.at], text)) {
        if (at === pattern.length && !covers.some((s, j) => s.has(cover[j].length))) return false;
        const next: Node = { at, covers };
        const k = key(next);
        if (!seen.has(k)) {
          seen.add(k);
          queue.push(next);
        }
      }
    }
  }
  return true;
}

/** Whether some pathname both patterns take. */
function overlaps(a: readonly Segment[], b: readonly Segment[]): boolean {
  const segments = alphabet([a, b]);
  const seen = new Set(["0,0"]);
  const queue: [number, number][] = [[0, 0]];
  for (let i = 0; i < queue.length; i++) {
    const [sa, sb] = queue[i];
    for (const text of segments) {
      for (const na of step(a, [sa], text)) {
        for (const nb of step(b, [sb], text)) {
          if (na === a.length && nb === b.length) return true;
          if (!seen.has(`${na},${nb}`)) {
            seen.add(`${na},${nb}`);
            queue.push([na, nb]);
          }
        }
      }
    }
  }
  return false;
}

/** Whether every pathname `pathname` takes, one of `earlier` takes too. */
export function covers(earlier: readonly string[], pathname: string): boolean {
  return covered(claimSegments(pathname), earlier.map(claimSegments));
}

/** Something that answers requests, named as a refusal names it. */
export interface Answerer {
  readonly name: string;
  readonly claims: readonly Claim[];
}

/** A claim no request reaches, and the answerers before it that take its requests. */
export interface Unreachable {
  readonly answerer: Answerer;
  readonly claim: Claim;
  readonly before: readonly Answerer[];
}

/** Whether an earlier claim takes any of `method`'s requests to `host`, or, when that is undefined, to a host no claim names. */
function reaches(earlier: Claim, method: string, host: string | undefined): boolean {
  return (earlier.methods === "any" || earlier.methods.includes(method)) && earlier.host === host;
}

/**
 * The first claim, in the order a request reaches the answerers, whose every
 * request an answerer before it takes, or undefined when each claim answers
 * some request. An answerer's other claims don't count: they reach the same
 * answer.
 *
 * Methods and hosts are read as the claims name them: a method no claim names
 * is read once, as "", which no method is. A request for a host some claim
 * names goes to the claims that name it (src/router.ts), so a claim is taken by
 * earlier ones of its own host alone, and one with no host by those with none.
 */
export function unreachable(answerers: readonly Answerer[]): Unreachable | undefined {
  const named = [
    ...new Set(answerers.flatMap((a) => a.claims.flatMap((c) => (c.methods === "any" ? [] : c.methods)))),
  ];
  for (const [i, answerer] of answerers.entries()) {
    const earlier = answerers
      .slice(0, i)
      .flatMap((a) => a.claims.map((c) => ({ answerer: a, claim: c, pattern: claimSegments(c.pathname) })));
    for (const c of answerer.claims) {
      const pattern = claimSegments(c.pathname);
      const methods = c.methods === "any" ? [...named, ""] : c.methods;
      const taken = (method: string) =>
        covered(pattern, earlier.filter((e) => reaches(e.claim, method, c.host)).map((e) => e.pattern));
      if (methods.every(taken)) {
        const before = earlier
          .filter((e) => methods.some((m) => reaches(e.claim, m, c.host)) && overlaps(pattern, e.pattern))
          .map((e) => e.answerer);
        return { answerer, claim: c, before: [...new Set(before)] };
      }
    }
  }
  return undefined;
}
