/// <reference types="@cloudflare/vitest-pool-workers/types" />
// A peer checks a receipt with what the gateway publishes (RECEIPTS.md
// §2.2.1): the actor and its current epoch from the discovery index (steps 6
// and 7), and that epoch's key from the CA bundle (step 8). So a receipt names
// the actor the index names, whichever key signs it (ADR-0007, amended
// 2026-12-24).
//
// The gateway is built from a declaration as it is when it starts
// (`gatewayHandler`): the shipped declaration's routes, and an actor whose
// master key is another than the key the gateway signs with. Each route that
// signs its answers is asked, and the peer here holds the request it sent, the
// answer it got and what the gateway publishes, and nothing else of the test's.

import { createExecutionContext, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import declaration from "../../gateway/gateway.json";
import { gatewayHandler } from "../../src/gateway.ts";
import type { Env } from "../../src/types.ts";
import { _resetPreAuthBuckets } from "../../src/routes/pre-auth-budget.ts";
import { _resetCache } from "../../src/storage/ca-bundle-cache.ts";
import { base64Encode, base64UrlDecode } from "../../src/wire/base64.ts";
import { hexDecode } from "../../src/wire/hex.ts";
import { canonicalRequestBytes } from "../../src/wire/lease-envelope.ts";
import { verifyReceiptPLive } from "../../src/wire/receipt-verify.ts";
import { INTERLACE_RECEIPT_HEADER, sha256 } from "../../src/wire/receipts.ts";
import { ACTOR_FINGERPRINT, ACTOR_KEY } from "../helpers/actor.ts";
import { testAuthority, windowAt } from "../helpers/lease-cert.ts";
import { receiptKey } from "../helpers/receipt-key.ts";
import { signedMcpRequest, signedRequest, type SignedRequestResult } from "../helpers/signed-request.ts";
import { withTrustStoreOfItsOwn } from "../helpers/trust-store.ts";

const BASE = "https://cloister.test";
const LIFETIME_SECONDS = 600;
/** The peer the certificate names, whose own page it asks the disclosure endpoint for. */
const PEER_FP = `sha256:${"ab".repeat(32)}`;
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

/** A route of the shipped declaration that signs its answers, and a request it answers with a 2xx. */
interface SigningRoute {
  /** The route's kind, as the declaration names it. */
  readonly kind: string;
  /** The status it answers the request with. */
  readonly status: number;
  request(certB64: string, tsMs: number): Promise<SignedRequestResult>;
}

const ROUTES: readonly SigningRoute[] = [
  {
    kind: "mcp", status: 200,
    request: (certB64, tsMs) => signedMcpRequest({ method: "ping", url: `${BASE}/mcp`, tsMs, certB64 }),
  },
  {
    kind: "disclosure", status: 200,
    request: (certB64, tsMs) => signedRequest({
      method: "GET", url: `${BASE}/interlace/peers/${PEER_FP}`, body: new Uint8Array(0), tsMs, certB64,
    }),
  },
  {
    kind: "ociRegistry", status: 202,
    request: (certB64, tsMs) => signedRequest({
      url: `${BASE}/v2/published-receipts/probe/blobs/uploads/`, body: new Uint8Array(0), tsMs, certB64,
    }),
  },
  {
    kind: "wellKnownIdentityBridge", status: 200,
    request: (certB64, tsMs) => signedRequest({
      url: `${BASE}/oauth/token`,
      body: utf8("grant_type=client_credentials&scope=tool%3Abead_create%3A%2A"),
      headers: { "content-type": "application/x-www-form-urlencoded" },
      tsMs, certB64,
    }),
  },
];

/** Where a gateway's settings name its actor (`resolveActorFingerprint`). */
const NAMED_BY = [
  ["the declaration", { declared: ACTOR_FINGERPRINT, bound: "" }],
  ["INTERLACE_ACTOR_FP", { declared: "", bound: ACTOR_FINGERPRINT }],
] as const;

/** A token signer that signs every token it is asked to, so the token endpoint answers one. */
const signingTokens = {
  async signJwt() { return { ok: true, signature: new Uint8Array(64), kid: "published-receipts" }; },
  async issuerPublicKey() { return { ok: false, code: "unused", message: "unused" }; },
} as unknown as Env["NOTME_JWT"];

/** What a peer reads of the gateway's actor, its epoch and the epoch's key, by asking the gateway. */
async function published(ask: (request: Request) => Promise<Response>) {
  const index = await (await ask(new Request(`${BASE}/.well-known/interlace/index.json`))).json() as {
    actor: { fingerprint: string };
    current_epoch: number;
  };
  const entry = await (await ask(new Request(`${BASE}/interlace/ca-bundle/${index.current_epoch}`))).json() as {
    signing_key_pubkey: string;
  };
  return {
    actorFp: hexDecode(index.actor.fingerprint.slice("sha256:".length)),
    epoch: index.current_epoch,
    key: base64UrlDecode(entry.signing_key_pubkey),
  };
}

/** The bytes `sent`'s lease signs (interlace-spec 0.1.0 §3.2), from the request as it was sent. */
function requestCanonOf({ request, body }: SignedRequestResult): Uint8Array {
  const ts = request.headers.get("x-signet-ts")!;
  const nonce = base64UrlDecode(request.headers.get("x-signet-nonce")!);
  return canonicalRequestBytes(request.method, request.url, ts, nonce, body);
}

describe("a peer verifies a route's receipt with the actor, epoch and key the gateway publishes", () => {
  beforeEach(() => {
    _resetCache();
    _resetPreAuthBuckets();
  });

  it("the shipped declaration serves each of these routes", () => {
    const kinds = declaration.routes.map((route) => Object.keys(route.kind)[0]);
    for (const route of ROUTES) expect(kinds).toContain(route.kind);
  });

  const cases = ROUTES.flatMap((route) => NAMED_BY.map(([by, named]) => [route.kind, by, route, named] as const));
  it.each(cases)("%s, whose gateway's actor %s names", async (_kind, _by, route, named) => {
    const key = await receiptKey();
    const authority = await testAuthority();
    const bundle = await authority.caBundle();
    const gateway = gatewayHandler({
      ...declaration,
      actor: { ...declaration.actor, fingerprint: named.declared },
      policy: { maxCertLifetimeSeconds: LIFETIME_SECONDS },
    });
    const bindings = withTrustStoreOfItsOwn(Object.assign({}, env, {
      CLOISTER_MODE: "prod",
      INTERLACE_ACTOR_FP: named.bound,
      INTERLACE_DISCLOSURE_HMAC_KEY: base64Encode(crypto.getRandomValues(new Uint8Array(32))),
      INTERLACE_ROOT_PUBKEY: authority.masterPubkeyB64Std,
      NOTME: { fetch: async () => Response.json(bundle) } as unknown as Env["NOTME"],
      NOTME_JWT: signingTokens,
      NOTME_RECEIPTS: undefined,
      RECEIPT_EPOCH: "4",
      RECEIPT_SIGNING_KEY: key.setting,
    }) as Env);
    const ask = async (request: Request): Promise<Response> =>
      gateway.fetch!(request as Request<unknown, IncomingRequestCfProperties>, bindings, createExecutionContext());

    const nowMs = Date.now();
    const certB64 = await authority.mint({ scope: "*", peerFp: PEER_FP }, windowAt(nowMs, LIFETIME_SECONDS));
    const sent = await route.request(certB64, nowMs);
    const answer = await ask(sent.request);
    const responseBody = new Uint8Array(await answer.arrayBuffer());
    expect(answer.status).toBe(route.status);

    const actor = await published(ask);
    expect(await verifyReceiptPLive({
      headerValue: answer.headers.get(INTERLACE_RECEIPT_HEADER) ?? "",
      expectedActorFp: actor.actorFp,
      currentEpoch: actor.epoch,
      resolvePubkey: (epoch) => (epoch === actor.epoch ? actor.key : null),
      requestCanon: requestCanonOf(sent),
      responseBody,
      responseHeaders: answer.headers,
      responseStatus: answer.status,
      nowMs: Date.now(),
    })).toMatchObject({ ok: true });

    // The actor is the one the settings name, and the epoch's key is the
    // gateway's own, which is not that actor's master key.
    expect(actor.actorFp).toEqual(await sha256(ACTOR_KEY));
    expect(actor.epoch).toBe(4);
    expect(actor.key).toEqual(key.publicKey);
  });
});
