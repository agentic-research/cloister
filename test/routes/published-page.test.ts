/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// The pages the gateway lets a cache keep (src/routes/published-page.ts). A
// cache that is told its copy is current goes on serving it, so a page's tag
// is its content's digest and a 304 answers that tag alone (ADR-0007, amended
// 2026-12-24). And the shipped gateway, asked at each path its routes claim:
// which answers are such pages, and that a HEAD is answered as its GET is
// (ADR-0002, amended 2026-12-24).

import { beforeAll, describe, expect, it } from "vitest";
import { createExecutionContext, env } from "cloudflare:test";
import {
  CA_BUNDLE_PATHS,
  claimSegments,
  FIXED_MOUNTS,
  IDENTITY_BRIDGE_PATHS,
  MCP_REGISTRY_PATHS,
  WELL_KNOWN_INTERLACE_PATH,
  type Claim,
} from "../../src/manifest/route-claims.ts";
import { instantiate } from "../../src/manifest/runtime.ts";
import { Router } from "../../src/router.ts";
import { publishedPage } from "../../src/routes/published-page.ts";
import { digestBytes } from "../../src/storage/canonical.ts";
import { trustStoreStub } from "../../src/trust-store.ts";
import type { Env } from "../../src/types.ts";
import { ACTOR_FINGERPRINT, ACTOR_KEY_B64 } from "../helpers/actor.ts";
import { shippedGateway } from "../helpers/shipped-gateway.ts";
import { withTrustStoreOfItsOwn } from "../helpers/trust-store.ts";

const URL_OF_PAGE = "https://gateway.test/page";
const asked = (ifNoneMatch?: string): Request =>
  new Request(URL_OF_PAGE, ifNoneMatch === undefined ? {} : { headers: { "if-none-match": ifNoneMatch } });
const headersOf = (response: Response): Record<string, string> => Object.fromEntries(response.headers);

/** The tag of `content`, as its digest writes it. */
async function tagOf(content: ArrayBuffer): Promise<string> {
  return `"sha256:${await digestBytes(new Uint8Array(content))}"`;
}

describe("publishedPage", () => {
  const BODY = { name: "a page", rows: [1, 2] };

  it("writes the body as JSON a cache may keep for five minutes, named by its digest", async () => {
    const page = await publishedPage(asked(), BODY);
    const content = await page.arrayBuffer();
    expect(page.status).toBe(200);
    expect(JSON.parse(new TextDecoder().decode(content))).toEqual(BODY);
    expect(headersOf(page)).toEqual({
      "cache-control": "public, max-age=300, must-revalidate",
      "content-type": "application/json; charset=utf-8",
      etag: await tagOf(content),
    });
  });

  it("writes the page's own media type, age and readers", async () => {
    const page = await publishedPage(asked(), BODY, {
      contentType: "application/jrd+json; charset=utf-8", maxAgeSeconds: 60, anyOrigin: true,
    });
    expect(headersOf(page)).toEqual({
      "access-control-allow-origin": "*",
      "cache-control": "public, max-age=60, must-revalidate",
      "content-type": "application/jrd+json; charset=utf-8",
      etag: await tagOf(await page.arrayBuffer()),
    });
  });

  it("answers a request that names the page with a 304: no content, and every field of the page's but its media type", async () => {
    const options = { maxAgeSeconds: 60, anyOrigin: true };
    const { "content-type": _type, ...fields } = headersOf(await publishedPage(asked(), BODY, options));
    const answer = await publishedPage(asked(fields.etag), BODY, options);
    expect(answer.status).toBe(304);
    expect(answer.body).toBeNull();
    expect(headersOf(answer)).toEqual(fields);
  });

  it("sends the page whole to a request that names another", async () => {
    const before = (await publishedPage(asked(), BODY)).headers.get("etag") ?? undefined;
    const changed = { ...BODY, rows: [1, 3] };
    const answer = await publishedPage(asked(before), changed);
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual(changed);
    expect(answer.headers.get("etag")).not.toBe(before);
  });
});

// ── The shipped gateway, asked at each path its routes claim ───────────────

/** Where a claim whose route finds a thing by its name is asked for one there is. The registry's is read from its listing. */
const NAMED = new Map<string, string>([
  [IDENTITY_BRIDGE_PATHS.webfinger, "/.well-known/webfinger?resource=acct:cluster@gateway.test"],
  [CA_BUNDLE_PATHS.epoch, "/interlace/ca-bundle/1"],
]);

/** The path a claim is asked at: a thing's there is, or its own with each parameter filled in. */
const pathFor = (pathname: string): string =>
  NAMED.get(pathname) ??
  `/${claimSegments(pathname).map((s) => (s.kind === "literal" ? s.text : "x")).join("/")}`;

const CLAIMS: readonly Claim[] = Object.values(FIXED_MOUNTS).flatMap((mount): readonly Claim[] => mount.claims);

const router = new Router(
  instantiate({ ...shippedGateway, actor: { ...shippedGateway.actor, fingerprint: ACTOR_FINGERPRINT } }),
);
let at: Env;
const ask = (method: "GET" | "HEAD", pathname: string, headers: Record<string, string> = {}): Promise<Response> =>
  router.handle(new Request(`https://gateway.test${pathFor(pathname)}`, { method, headers }), at, createExecutionContext());

beforeAll(async () => {
  // No NOTME_JWT: the JWKS publishes the actor's own key (the pool's stands in for a signer that refuses).
  at = withTrustStoreOfItsOwn(
    Object.assign({}, env, { INTERLACE_MASTER_PUBKEY: ACTOR_KEY_B64, NOTME_JWT: undefined }) as Env,
  );
  expect(await trustStoreStub(at).recordReceiptKey(1, new Uint8Array(32).fill(1))).toEqual({ recorded: true });
  const listing = await (await ask("GET", MCP_REGISTRY_PATHS.list)).json() as { servers: { server: { name: string } }[] };
  NAMED.set(MCP_REGISTRY_PATHS.detail, `${MCP_REGISTRY_PATHS.list}/${listing.servers[0].server.name}`);
});

// The runtime sends a HEAD's answer without its content, and with the
// content's length (gen/test/emit-workerd-code.test.mjs reads it off the
// wire), so a route answers one with the answer it writes for the GET.
describe("a HEAD is answered as its GET is", () => {
  const READS = CLAIMS.filter((claim) => claim.methods !== "any" && claim.methods.includes("HEAD")).map((claim) => claim.pathname);

  it.each(READS)("%s", async (pathname) => {
    const [get, head] = [await ask("GET", pathname), await ask("HEAD", pathname)];
    expect(head.status).toBe(get.status);
    expect(headersOf(head)).toEqual(headersOf(get));
  });
});

// Every GET a fixed kind's route answers. One that a cache may keep is a page,
// so a claim added for a page that is written another way is refused here.
describe("each answer the gateway lets a cache keep", () => {
  /** What a page says of itself beside its tag. */
  const PAGE = {
    "cache-control": "public, max-age=300, must-revalidate",
    "content-type": "application/json; charset=utf-8",
  };
  const EPOCHS = { ...PAGE, "cache-control": "public, max-age=60, must-revalidate" };
  const FOR_ANY_ORIGIN = { ...PAGE, "access-control-allow-origin": "*" };

  /** The claims whose answer is a page, and what each page says of itself. */
  const PAGES: ReadonlyMap<string, Readonly<Record<string, string>>> = new Map([
    [WELL_KNOWN_INTERLACE_PATH, PAGE],
    [IDENTITY_BRIDGE_PATHS.oidcDiscovery, PAGE],
    [IDENTITY_BRIDGE_PATHS.jwks, PAGE],
    // RFC 7033 §4.2's media type, and §5's cross-origin access.
    [IDENTITY_BRIDGE_PATHS.webfinger, { ...FOR_ANY_ORIGIN, "content-type": "application/jrd+json; charset=utf-8" }],
    [IDENTITY_BRIDGE_PATHS.nostr, FOR_ANY_ORIGIN],
    [CA_BUNDLE_PATHS.list, EPOCHS],
    [CA_BUNDLE_PATHS.epoch, EPOCHS],
    [MCP_REGISTRY_PATHS.list, PAGE],
    [MCP_REGISTRY_PATHS.detail, PAGE],
  ]);

  const GETS = CLAIMS
    .filter((claim) => claim.methods === "any" || claim.methods.includes("GET"))
    .map((claim) => claim.pathname);

  it("names only claims a GET reaches", () => {
    expect([...PAGES.keys()].filter((pathname) => !GETS.includes(pathname))).toEqual([]);
  });

  it.each(GETS)("GET %s", async (pathname) => {
    const answer = await ask("GET", pathname);
    const etag = await tagOf(await answer.arrayBuffer());
    const page = PAGES.get(pathname);
    if (page === undefined) {
      expect([null, "no-store"]).toContain(answer.headers.get("cache-control"));
      return;
    }
    expect(answer.status).toBe(200);
    expect(headersOf(answer)).toEqual({ ...page, etag });

    const held = await ask("GET", pathname, { "if-none-match": etag });
    const { "content-type": _type, ...fields } = page;
    expect(held.status).toBe(304);
    expect(headersOf(held)).toEqual({ ...fields, etag });
  });
});
