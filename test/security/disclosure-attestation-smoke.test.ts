/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// End-to-end smoke test for the production cross-DO bead_create
// orchestrator (cloister-492c08) and the disclosure endpoint, on the gateway
// as it is declared (gateway/gateway.json).
//
// Wire-shape:
//   1. POST /mcp with a signed envelope, tools/call bead_create
//      → orchestrator runs (BlobStore.put of the request and of the bead →
//        BeadStore.writeBead → TrustStore.applyAttestation)
//   2. GET /interlace/peers/<actor_fp>, asked by a third party under a
//      lease of its own whose scope is that peer's disclosure
//      → JSONL stream: the peer's lease counter and its attestation chain,
//        under the gateway's receipt
//   3. What the third party establishes from the page and the two keys it
//      holds, the authority's master and the gateway's receipt key:
//      - the page is the gateway's: its receipt signs the page's bytes
//      - the row is the peer's (interlace-spec 0.2.0-draft DISCLOSURE.md
//        §5): its certificate verifies under the master, its signature
//        covers the request the row carries, and that request is the call
//        the peer made
//      - the row names the request the peer's own receipt for the call
//        commits to (DISCLOSURE.md §2)
//      - the counter row is the chain's first step, for that request (§3)
//      - content_hash links the row ↔ BlobStore's canonical bytes ↔ the
//        bead row in BeadStore
//
// This is the "load-bearing in production at runtime" smoke test the
// threat model §13.4 calls for after cloister-492c08.

import { env, createExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { blobStoreStub } from "../../src/blob-store.ts";
import { _resetCache } from "../../src/storage/ca-bundle-cache.ts";
import { asDigest } from "../../src/storage/types.ts";
import type { Env } from "../../src/types.ts";
import { base64Decode } from "../../src/wire/base64.ts";
import { hexEncode } from "../../src/wire/hex.ts";
import { sha256 } from "../../src/wire/receipts.ts";
import { storedBead } from "../helpers/bead-store.ts";
import { checkAttestationRecord } from "../helpers/disclosure-check.ts";
import { testAuthority, windowAt } from "../helpers/lease-cert.ts";
import { receiptKey, verifiedReceipt } from "../helpers/receipt-key.ts";
import { shippedDisclosureRoute, shippedGateway, shippedMcpRoute } from "../helpers/shipped-gateway.ts";
import { signedMcpRequest, signedRequest } from "../helpers/signed-request.ts";

// The peer fingerprint the test's certificate carries (extension OID
// 1.3.6.1.4.1.99999.42.1.5). That's what the orchestrator pulls from the
// VerifiedLease and writes to the peer_attestations row.
const ACTOR_FP_FROM_CERT = "sha256:abc123def456";

// The certificate's scope: the one tool, for the one repository the call
// names (SCOPES.md §4). The attestation row records it.
const CERT_SCOPE = "tool:bead_create:/repos/foo";

// The third party: a peer of its own, whose certificate lets it read the
// actor's page and nothing else. The scope writes the fingerprint as a scope
// value (SCOPES.md §2: its colon is %3A).
const AUDITOR_FP = "sha256:fedcba654321";
const AUDITOR_SCOPE = "disclosure:sha256%3Aabc123def456";

const HMAC_KEY_B64 = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";

type Line = Readonly<Record<string, unknown>>;

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const sha256Hex = async (bytes: Uint8Array): Promise<string> => hexEncode(await sha256(bytes));

function textOf(value: unknown): string {
  if (typeof value !== "string") throw new Error(`expected text, read ${JSON.stringify(value)}`);
  return value;
}

describe("disclosure → attestation smoke (cloister-492c08)", () => {
  it("a third party checks the row bead_create wrote from the peer's page: the page is the gateway's, the row's request is the call the peer signed, and content_hash links BlobStore ↔ BeadStore ↔ disclosure", async () => {
    _resetCache();
    // The cluster's authority, as notme is one: its master signs the
    // certificates and its own CA bundle, and the gateway pins it. The
    // gateway signs its answers with a receipt key of its own.
    const authority = await testAuthority();
    const receipts = await receiptKey();
    const bundle = await authority.caBundle();
    const gateway = Object.assign({}, env, {
      INTERLACE_ROOT_PUBKEY:         authority.masterPubkeyB64Std,
      INTERLACE_DISCLOSURE_HMAC_KEY: HMAC_KEY_B64,
      RECEIPT_SIGNING_KEY:           receipts.setting,
      NOTME: { fetch: async () => Response.json(bundle) } as unknown as Env["NOTME"],
    }) as Env;
    const lifetime = shippedGateway.policy.maxCertLifetimeSeconds;

    // ── Step 1: POST /mcp tools/call bead_create through the gate. ──
    // Its certificate is one the shipped gateway accepts at the clock: valid
    // from now for the longest the shipped declaration allows.
    const call = { name: "bead_create", arguments: { repo: "/repos/foo", title: "smoke-test-bead" } };
    const nowMs = Date.now();
    const { request: mcpReq, body: sent } = await signedMcpRequest({
      method: "tools/call",
      params: call,
      tsMs: nowMs,
      certB64: await authority.mint({ scope: CERT_SCOPE, peerFp: ACTOR_FP_FROM_CERT }, windowAt(nowMs, lifetime)),
    });
    const mcpRes = await shippedMcpRoute().handle(mcpReq, gateway, createExecutionContext());
    expect(mcpRes.status).toBe(200);
    // The receipt the peer is returned for its call, which it keeps.
    const kept = await verifiedReceipt(mcpRes, receipts);
    const mcpBody = await mcpRes.json() as {
      result?: { content?: { type: string; text: string }[] };
      error?: { code: number; message: string };
    };
    expect(mcpBody.error).toBeUndefined();
    const orchestratorResult = JSON.parse(mcpBody.result!.content![0]!.text) as {
      id:           string;
      title:        string;
      state:        string;
      content_hash: string;
    };
    expect(orchestratorResult.title).toBe("smoke-test-bead");
    expect(orchestratorResult.state).toBe("open");
    expect(orchestratorResult.content_hash).toMatch(/^[0-9a-f]{64}$/);

    const expectedDigest = asDigest(orchestratorResult.content_hash);
    const expectedBeadId = orchestratorResult.id;

    // ── Step 2: GET /interlace/peers/<actor_fp>, asked by the third party. ──
    const askedAt = Date.now();
    const { request: pageReq } = await signedRequest({
      method: "GET",
      body: new Uint8Array(0),
      url: `http://x/interlace/peers/${ACTOR_FP_FROM_CERT}`,
      tsMs: askedAt,
      certB64: await authority.mint({ scope: AUDITOR_SCOPE, peerFp: AUDITOR_FP }, windowAt(askedAt, lifetime)),
    });
    const pageRes = await shippedDisclosureRoute().handle(pageReq, gateway);
    expect(pageRes.status).toBe(200);

    // ── Step 3a: the page is the gateway's. Its receipt verifies under the
    //            gateway's key and signs the page's bytes, every record among
    //            them. ──
    const pageReceipt = await verifiedReceipt(pageRes, receipts);
    const page = new Uint8Array(await pageRes.arrayBuffer());
    expect(pageReceipt.bodyHash).toEqual(await sha256(page));

    const lines = new TextDecoder().decode(page).trimEnd().split("\n").map((line): Line => JSON.parse(line));
    expect(lines.map((line) => line["type"])).toEqual(["header", "lease_counter", "attestation"]);
    const [header, counter, ours] = lines;
    if (header === undefined || counter === undefined || ours === undefined) throw new Error("the page holds fewer than three lines");
    // The header names the master the gateway verifies certificates under,
    // which is the key the third party holds.
    expect(header).toEqual({
      type:              "header",
      version:           "v1",
      peer_fingerprint:  ACTOR_FP_FROM_CERT,
      master_public_key: authority.masterPubkeyB64Std,
    });

    // ── Step 3b: the row is the peer's, checked with the master the third
    //            party holds and no key from the page (DISCLOSURE.md §5). ──
    expect(ours).toMatchObject({ content_hash: expectedDigest, content_type: "bead/v1", scope: CERT_SCOPE, seq: 1 });
    const check = await checkAttestationRecord([authority.masterPubkeyB64Std], header, ours);
    if (check.outcome !== "passed") throw new Error(`the row did not pass: ${JSON.stringify(check)}`);
    expect(check.claims).toMatchObject({ peerFp: ACTOR_FP_FROM_CERT, scope: CERT_SCOPE });
    // The request its signature covers is the call the peer made: the bytes
    // it sent, to the URL it sent them to, at the time it signed.
    expect({ method: check.request.method, url: check.request.url, tsMs: check.request.tsMs })
      .toEqual({ method: "POST", url: mcpReq.url, tsMs: nowMs });
    expect(check.request.body).toEqual(sent);
    expect(JSON.parse(new TextDecoder().decode(check.request.body))).toMatchObject({ method: "tools/call", params: call });
    // And it is the request the peer's own receipt for the call commits to.
    expect(ours["request_hash"]).toBe(hexEncode(kept.requestHash));

    // ── Step 3c: the counter row is the chain's first step, for that
    //            request under that certificate (0.1.0 §4.1): the third
    //            party's own request counts on its own chain. ──
    const certFp = await sha256Hex(base64Decode(textOf(ours["cert_b64"])));
    expect(counter).toEqual({
      type:            "lease_counter",
      seq:             1,
      last_chain_hash: await sha256Hex(utf8(`${"0".repeat(64)}${certFp}${check.request.nonce}${check.request.tsMs}`)),
      last_cert_fp:    certFp,
      updated_at:      expect.any(Number),
    });

    // ── Step 3d: content_hash names bytes BlobStore holds, which are the
    //            bead the call made. ──
    const canonicalBytes = await blobStoreStub(env).get(expectedDigest);
    if (canonicalBytes === null) throw new Error("BlobStore holds no bytes under the row's content_hash");
    expect(await sha256Hex(canonicalBytes)).toBe(expectedDigest);

    // The canonical bytes should be valid JSON (per bead-canonical's
    // JSON-without-whitespace encoding) — sanity-check the shape.
    const decoded = JSON.parse(new TextDecoder().decode(canonicalBytes)) as Record<string, unknown>;
    expect(decoded["v"]).toBe(1);
    expect(decoded["type"]).toBe("bead");
    expect(decoded["title"]).toBe("smoke-test-bead");
    expect(decoded["repo"]).toBe("/repos/foo");
    expect(decoded["id"]).toBe(expectedBeadId);

    // ── Step 3e: the bead row in BeadStore carries the same content_hash. ──
    const stored = await storedBead(env, "/repos/foo", expectedBeadId);
    expect(stored?.id).toBe(expectedBeadId);
    expect(stored?.title).toBe("smoke-test-bead");
    expect(stored?.content_hash).toBe(expectedDigest);
  });
});
