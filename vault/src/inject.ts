// SPDX-License-Identifier: AGPL-3.0-or-later
//
// vault/src/inject.ts — the one place a credential is injected into an
// upstream request (ADR-0082).
//
// Given the declared service (its injection strategy and upstream base), the
// stored credential (the secret, and a username for Basic) and the caller's
// request, `injectCredential` computes the request the upstream receives. It
// does no I/O and uses no platform type, so the vault's Durable Object, the
// one path a credential takes (ADR-0082, amended 2026-12-23), and, later, the
// egress boundary's Wasm module (ADR-0082, "The north star") compute the same
// request. LLO's credential-isolation/v1 injection vectors are its acceptance
// test, run through the Durable Object in
// test/routes/credential-isolation-conformance.test.ts. `outboundRequest`
// makes that request, and `returnedResponse` says what of an answer returns.
//
// An audit passthrough injects nothing and carries the caller's own
// credential (`passthroughRequest`). Its request is computed here too, from
// the same URL and the same headers, so every request the gateway makes to
// an upstream is one this file computes.
//
// Like the rest of vault/src, it imports nothing from src/.

import { connectionFields, relayedFields } from "./relayed-fields.ts";

/** How a declared service presents its credential upstream (credential-isolation/v1). */
export type Injection =
  | { kind: "authorizationBearer" }
  | { kind: "authorizationBasic" }
  | { kind: "headerNamed"; name: string }
  | { kind: "queryParam"; name: string }
  | { kind: "bodyField"; path: string };

/**
 * Headers of the caller's hop to the gateway, which no request to an
 * upstream carries, whatever the service's strategy, by lowercase name. The
 * fields that are any connection's own are `relayedFields`'s to leave out.
 */
export const HOP_HEADERS: readonly string[] = Object.freeze([
  // The caller's lease rides in `Authorization: Signet …`. A harness's own
  // `Authorization` reaches an upstream only as `X-Harness-Authorization`,
  // and only in an audit passthrough (`CALLER_CREDENTIAL_HEADERS`).
  "authorization",
  // What the platform, or a TLS terminator in front of the gateway, says of
  // the caller's hop: its address, location, route and client certificate.
  "cf-connecting-ip",
  "cf-ray",
  "cf-visitor",
  "cf-ipcountry",
  "cf-worker",
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-real-ip",
  "x-client-cert",
  // The URL names the upstream's host, and the length is the body's as sent,
  // which `bodyField` rewrites.
  "host",
  "content-length",
]);

/**
 * Header prefixes stripped the same way: the lease's signature headers
 * (`X-Signet-Sig`, `X-Signet-Ts`, `X-Signet-Nonce`) and Interlace's.
 * credential-isolation/v1 says the proxy MUST strip both.
 */
export const STRIPPED_PREFIXES: readonly string[] = Object.freeze(["x-signet-", "x-interlace-"]);

/**
 * The caller's own credentials toward an upstream, by lowercase name: its
 * cookies, a DPoP proof, and a harness's `Authorization`, which reaches the
 * gateway as `X-Harness-Authorization` because the lease holds the
 * `Authorization` of that hop. A request that carries the vault's credential
 * carries none of these: the upstream sees the identity the vault holds for
 * the service and no other. An audit passthrough carries them, since the
 * caller's own credential is the call's (credential-isolation/v1,
 * injection-strategies.md, `passthrough`).
 */
export const CALLER_CREDENTIAL_HEADERS: readonly string[] = Object.freeze([
  "cookie",
  "dpop",
  "x-harness-authorization",
]);

/**
 * Whose credential a request to an upstream carries: the one the vault holds
 * for the service, or the caller's own, in an audit passthrough. It decides
 * which of the caller's headers the request carries (`forwardedHeaders`) and
 * which of the upstream's the answer returns (`returnedResponse`).
 */
export type CarriedCredential = "vault" | "caller";

/**
 * The upstream's response fields that set state its client presents back as
 * who it is, by lowercase name: a cookie (RFC 6265 §4.1), and `Set-Cookie2`,
 * which RFC 6265 obsoletes and an older client still reads (RFC 2965).
 */
export const UPSTREAM_STATE_HEADERS: readonly string[] = Object.freeze([
  "set-cookie",
  "set-cookie2",
]);

/**
 * What the declaration says about the service a call is for (ADR-0082 §2).
 * The route passes it to the vault, which applies it to the credential it holds.
 */
export interface DeclaredService {
  /** The service's declared injection strategy. */
  injection: Injection;
  /** The service's declared upstream base. A credential is only sent to the base it was stored for. */
  upstreamBaseUrl: string;
  /** The path after `/vault/proxy/<service>`, as the route parsed it: "" or "/…". */
  upstreamPath: string;
  /**
   * The service's declared rate (`rateLimitPerMinute`): the calls a minute the
   * vault admits from each caller of it, 0 for no limit (`declaredRate`,
   * vault/src/rate-bucket.ts).
   */
  rateLimitPerMinute: number;
}

/** The caller's side of the request, as the route parsed it. */
export interface CallerRequest {
  method: string;
  /** The path after `/vault/proxy/<service>`: "" or "/…" (`parseVaultProxyPath`). */
  upstreamPath: string;
  /** The caller's query exactly as sent: "" or "?…". */
  search: string;
  headers: Iterable<[string, string]>;
}

/** The request the upstream receives. */
export interface Outbound {
  method: string;
  url: string;
  /** Lowercase names, in the caller's order, with an injected header last. */
  headers: Array<[string, string]>;
  /**
   * `bodyField` only: the body to send, computed from the caller's body text.
   * When absent, the caller's body is sent unchanged, streamed.
   */
  rewriteBody?: (callerBody: string) => string;
}

/**
 * A request this injection cannot serve, such as a `bodyField` call whose body
 * is not a JSON object. Its message is the reason the caller is told, in a 400,
 * so it says what is wrong with the request and nothing of the credential.
 */
export class InjectionRefused extends Error {
  override readonly name = "InjectionRefused";
}

/** An upstream base as the URL is built from it: trailing slashes trimmed. */
export function upstreamBase(base: string): string {
  return base.replace(/\/+$/, "");
}

/**
 * Whether two upstream bases name the same upstream. The comparison is of
 * the bases as written, which is sound because a base is written one way
 * (`upstreamBaseRefusal`).
 */
export function sameUpstream(a: string, b: string): boolean {
  return upstreamBase(a) === upstreamBase(b);
}

/**
 * Why `base` cannot be an upstream base, or null when it can (ADR-0082,
 * amended 2026-12-20).
 *
 * An upstream base is an `https://` URL with no username or password, no
 * query and no fragment, written as a URL parser writes it.
 *
 *   - `https://`: a credential is sent there, so it goes over TLS or not at
 *     all.
 *   - No username or password: that is a credential written where nothing
 *     seals it, and a second way for one to reach an upstream beside the
 *     injection.
 *   - No `?` and no `#`: the URL of a call is this base with the call's path
 *     and query appended (`upstreamUrl`), and after either one the path
 *     would be read as a query or dropped as a fragment.
 *   - As a parser writes it: the URL is built from the base as written, and
 *     two bases are compared as written (`sameUpstream`). A base in another
 *     spelling, such as a host in capitals, a default port or a `..`
 *     segment, would be requested at one URL and compared as another.
 *
 * It says nothing of which addresses the host names. A name is looked up
 * where the request is made, so that is held there: under workerd, the
 * service the gateway's requests go to allows public addresses only
 * (lint:bundle-isolation Inv 22), applied to what the name resolves to, and
 * lint/test/workerd-outbound-addresses.test.mjs asks workerd for the ones
 * that are not. On Cloudflare the request is made on Cloudflare's network,
 * by its rules.
 *
 * The declaration's reader holds a declared base to this, and the vault a
 * base a credential is stored for, so the two cannot differ on what a base
 * is. A message repeats nothing of a base until it is known to be an
 * `https://` URL with no username and no password: one written with a
 * password, or with no scheme before one, would put it in a log.
 */
export function upstreamBaseRefusal(base: unknown): string | null {
  if (typeof base !== "string" || base === "") return "must be a non-empty string";
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return "is not a valid URL";
  }
  if (url.protocol !== "https:") return "must be an https:// URL, since a credential is sent to it";
  if (url.username !== "" || url.password !== "") return "must not hold a username or a password";
  if (base.includes("?") || base.includes("#")) {
    return "must not have a query string or fragment — they don't compose with the appended upstream path";
  }
  const written = `${url.origin}${url.pathname}`;
  if (upstreamBase(base) !== upstreamBase(written)) {
    return `is not written as a URL parser writes it: write ${JSON.stringify(upstreamBase(written))}`;
  }
  return null;
}

/**
 * The URL a call is made at: the upstream base, then the path and the query
 * the route parsed, as the caller sent them. Every request the gateway makes
 * to an upstream is at a URL built here, with a credential injected or with
 * none (the audit passthrough, an `httpProxy` route's).
 *
 * A caller chooses the path and the query, and nothing else: the path is
 * empty or begins with `/`, the query is empty or begins with `?`, and the
 * request is made at the base or beneath it. The last is asked of a URL
 * parser, since a parser is what reads the URL when the request is made: it
 * resolves a `..` segment however the segment is spelled, so a path that
 * climbs out of the base's own path is refused here and no spelling of one
 * is listed. The route's parse resolves those before a path reaches this.
 * Refusing here holds it of every caller of this function, and not by each
 * one's care.
 */
export function upstreamUrl(base: string, upstreamPath: string, search: string): string {
  if (upstreamPath !== "" && !upstreamPath.startsWith("/")) {
    throw new InjectionRefused("the upstream path is neither empty nor begins with /");
  }
  if (search !== "" && !search.startsWith("?")) {
    throw new InjectionRefused("the query is neither empty nor begins with ?");
  }
  const declared = upstreamBase(base);
  const url = `${declared}${upstreamPath}${search}`;
  let made: URL;
  try {
    made = new URL(url);
  } catch {
    throw new InjectionRefused("the upstream URL is not one a URL parser reads");
  }
  const at = `${made.origin}${made.pathname}`;
  if (at !== declared && !at.startsWith(`${declared}/`)) {
    throw new InjectionRefused("the upstream path leaves the declared base");
  }
  return url;
}

/**
 * The caller's headers that a request to an upstream carries: lowercase
 * names, in the caller's order. None of the caller's hop to the gateway is
 * carried: `HOP_HEADERS`, `STRIPPED_PREFIXES`, and the fields of the caller's
 * connection, which no relay hands on (`relayedFields`).
 *
 * Whose credential the request carries decides the rest. With the vault's,
 * none of the caller's own is carried (`CALLER_CREDENTIAL_HEADERS`). With the
 * caller's own, in an audit passthrough, its cookies and DPoP proof are
 * carried as sent, and `X-Harness-Authorization` as the `Authorization` it
 * is. Every request to an upstream takes its headers from here, so the two
 * strategies cannot differ on what a hop's field is.
 */
export function forwardedHeaders(
  headers: Iterable<[string, string]>,
  credential: CarriedCredential,
): Array<[string, string]> {
  const forwarded: Array<[string, string]> = [];
  for (const [name, value] of relayedFields(headers)) {
    if (HOP_HEADERS.includes(name)) continue;
    if (STRIPPED_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
    if (CALLER_CREDENTIAL_HEADERS.includes(name)) {
      if (credential === "vault") continue;
      forwarded.push([name === "x-harness-authorization" ? "authorization" : name, value]);
      continue;
    }
    forwarded.push([name, value]);
  }
  return forwarded;
}

/** What a server sent is an interim response (RFC 9110 §15.2), where its answer was asked for (`returnedResponse`). */
export class InterimResponse extends Error {
  override readonly name = "InterimResponse";
}

/**
 * The answer to a request the gateway makes for a caller, as the caller
 * receives it: as its server wrote it, but for the fields of the connection it
 * came on, which no relay hands on (`connectionFields`), and for the state the
 * server sets for the identity the request carried (`UPSTREAM_STATE_HEADERS`)
 * when that identity is the vault's. Every answer the gateway relays is read
 * here: an upstream's to the vault, and a peer's to a request handed on whole
 * (`relayed`, src/routes/relay.ts).
 *
 * A response below 200 is an interim one, which a server may send before its
 * answer. workerd's `fetch` gives a Worker the first response a server sends,
 * whichever it is, so an interim one is refused here and nothing of it returns.
 * The one response below 200 that is an answer opens a WebSocket (101), and the
 * runtime gives it with that.
 *
 * A cookie the upstream sets in answer to the vault's credential is its
 * session for that credential, and a caller that held it could act as the
 * credential with no vault between it and the upstream. The vault holds the
 * credential so that no caller does (ADR-0082 §2), so it returns none, as a
 * request with its credential carries none of the caller's cookies
 * (`forwardedHeaders`), and keeps none: each request authenticates with the
 * credential afresh. With the caller's own credential, in an audit
 * passthrough or a relayed request, the state is the caller's.
 */
export async function returnedResponse(response: Response, credential: CarriedCredential): Promise<Response> {
  if (response.status < 200 && !response.webSocket) {
    await response.body?.cancel();
    throw new InterimResponse(`the server's first response is an interim one, ${response.status}`);
  }
  const withheld = connectionFields(response.headers);
  if (credential === "vault") {
    for (const name of UPSTREAM_STATE_HEADERS) if (response.headers.has(name)) withheld.add(name);
  }
  if (withheld.size === 0) return response;
  const returned = new Response(response.body, response);
  for (const name of withheld) returned.headers.delete(name);
  return returned;
}

/**
 * The request an audit passthrough makes (credential-isolation/v1,
 * injection-strategies.md, `passthrough`; ADR-0040 as amended): the caller's
 * own request at the URL a call to the declared base is made at
 * (`upstreamUrl`), carrying the caller's own credential (`forwardedHeaders`).
 * The vault holds no credential for the service, so none is injected: the
 * call is audited, not held.
 */
export function passthroughRequest(input: { upstreamBase: string; request: CallerRequest }): Outbound {
  const { request } = input;
  return {
    method: request.method,
    url: upstreamUrl(input.upstreamBase, request.upstreamPath, request.search),
    headers: forwardedHeaders(request.headers, "caller"),
  };
}

/** Compute the upstream request (ADR-0082 §1). */
export function injectCredential(input: {
  injection: Injection;
  credential: string;
  /** For `authorizationBasic`: the stored username, else the service's name. */
  username: string;
  upstreamBase: string;
  request: CallerRequest;
}): Outbound {
  const { injection, credential, request } = input;
  const headers = forwardedHeaders(request.headers, "vault");
  // An injected header overwrites one the caller sent: the caller never
  // controls the credential field (injection-collision.json). A line break in
  // the value would end the header, so it is refused rather than sent. The
  // vault holds a secret to `secretRefusal` before it injects one, so this is
  // a broken invariant, never the caller's request: an Error, and never an
  // `InjectionRefused`, whose reason a caller is told.
  const setHeader = (name: string, value: string): void => {
    if (/[\r\n\0]/.test(value)) {
      throw new Error("the credential holds a CR, LF or NUL, which a header cannot carry");
    }
    const lower = name.toLowerCase();
    for (let i = headers.length - 1; i >= 0; i--) if (headers[i][0] === lower) headers.splice(i, 1);
    headers.push([lower, value]);
  };
  let url = upstreamUrl(input.upstreamBase, request.upstreamPath, request.search);
  const method = request.method;

  switch (injection.kind) {
    case "authorizationBearer":
      setHeader("authorization", `Bearer ${credential}`);
      break;
    case "authorizationBasic":
      setHeader("authorization", `Basic ${base64Utf8(`${input.username}:${credential}`)}`);
      break;
    case "headerNamed":
      setHeader(injection.name, credential);
      break;
    case "queryParam":
      // Appended, never replacing a parameter the caller sent: two entries are
      // visible in an audit, and the vector pins it (injection-collision.json).
      url += `${request.search === "" ? "?" : "&"}${encodeURIComponent(injection.name)}=${encodeURIComponent(credential)}`;
      break;
    case "bodyField": {
      if (method === "GET" || method === "HEAD") {
        throw new InjectionRefused(`bodyField: a ${method} request has no body to carry the credential`);
      }
      const path = injection.path;
      return { method, url, headers, rewriteBody: (body) => setJsonField(body, path, credential) };
    }
    default: {
      // The declaration's reader admits no other kind, so this is a broken
      // invariant too, not the caller's request.
      const unknown: never = injection;
      throw new Error(`unknown injection ${JSON.stringify(unknown)}`);
    }
  }
  return { method, url, headers };
}

/**
 * The `Request` for an `Outbound`: the caller's body streamed as it is, or
 * rewritten for `bodyField`. Throws `InjectionRefused` when a `bodyField` body
 * is not a JSON object.
 *
 * The request follows no redirect (ADR-0082, amended 2026-12-21). A 3xx is
 * the upstream's response, which the caller receives as a reverse proxy
 * relays one, and may follow itself. A credential is sent to the upstream it
 * was stored for and to no other address (§2), and a redirect followed here
 * would send it to the address the upstream names: a header's credential
 * with the request made there, and after a 307 or 308 the body as well, with
 * a `bodyField` credential in it. A passthrough's request carries the
 * caller's own credential, which goes to the declared upstream alone in the
 * same way.
 */
export async function outboundRequest(out: Outbound, caller: Request): Promise<Request> {
  const init: RequestInit & { duplex?: "half" } = {
    method: out.method,
    headers: out.headers,
    redirect: "manual",
    signal: caller.signal,
  };
  if (out.rewriteBody !== undefined) {
    init.body = out.rewriteBody(await caller.text());
  } else if (out.method !== "GET" && out.method !== "HEAD" && caller.body !== null) {
    init.body = caller.body;
    init.duplex = "half";
  }
  return new Request(out.url, init);
}

/**
 * Why a dotted path is not one a `bodyField` injection sets, or null when it
 * is: a segment that is empty, which would set a field named "", or one that
 * is `__proto__`, `constructor` or `prototype`, which reaches an object's
 * prototype rather than a field of it. The declaration's reader holds a
 * declared path to it, and the injection again before it sets a field, so the
 * two cannot differ on what a path is.
 */
export function bodyFieldPathRefusal(path: string): string | null {
  const segments = path.split(".");
  if (segments.some((segment) => segment === "")) {
    return "must not contain empty dotted segments (split on '.' yields no empty parts)";
  }
  if (segments.some((segment) => PROTOTYPE_SEGMENTS.includes(segment))) {
    return `must not name ${PROTOTYPE_SEGMENTS.join(", ")}, which reach an object's prototype rather than a field`;
  }
  return null;
}

/** The segments that reach an object's prototype through a property access. */
const PROTOTYPE_SEGMENTS: readonly string[] = Object.freeze(["__proto__", "constructor", "prototype"]);

/**
 * Set the field at a dotted `path` in a JSON object body, creating missing
 * intermediate objects, and serialize it with sorted keys. LLO's vectors pin
 * sorted keys (injection-fixtures.json, injection-collision.json), although
 * the spec's prose asks for the original order; ADR-0082 §5 follows the
 * vectors. An empty body is an empty object.
 */
function setJsonField(body: string, path: string, value: string): string {
  let doc: unknown;
  if (body.trim() === "") {
    doc = {};
  } else {
    try {
      doc = JSON.parse(body, refuseInexactNumber);
    } catch (e) {
      if (e instanceof InjectionRefused) throw e;
      throw new InjectionRefused("bodyField: the request body is not JSON");
    }
  }
  if (!isObject(doc)) throw new InjectionRefused("bodyField: the request body is not a JSON object");
  // The declaration's reader holds a declared path to `bodyFieldPathRefusal`,
  // so a path it refuses here is a broken invariant, never the caller's
  // request, whose reason a caller would be told.
  const refusal = bodyFieldPathRefusal(path);
  if (refusal !== null) throw new Error(`bodyField: the path ${JSON.stringify(path)} ${refusal}`);
  const segments = path.split(".");
  let cursor = doc;
  for (const segment of segments.slice(0, -1)) {
    const next = cursor[segment];
    if (!isObject(next)) cursor[segment] = {};
    cursor = cursor[segment] as Record<string, unknown>;
  }
  cursor[segments[segments.length - 1]] = value;
  return sortedJson(doc);
}

/**
 * A JSON.parse reviver that refuses an integer a double cannot hold exactly,
 * rather than send the upstream a different number than the caller wrote.
 * Reads the number's source text where the runtime provides it.
 */
function refuseInexactNumber(_key: string, value: unknown, context?: { source?: string }): unknown {
  if (typeof value === "number" && !Number.isSafeInteger(value) && context?.source !== undefined
    && /^-?\d+$/.test(context.source)) {
    throw new InjectionRefused("bodyField: the body holds an integer too large to carry exactly");
  }
  return value;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** JSON text with every object's keys sorted, and no whitespace. */
function sortedJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(",")}]`;
  if (isObject(value)) {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${sortedJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Base64 (RFC 4648 §4, padded) of a string's UTF-8 bytes. */
function base64Utf8(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
}
