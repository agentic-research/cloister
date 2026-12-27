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
//   4. The same for each change of the bead, which the shipped declaration
//      has the gateway attest around the call (`[[routes.mcp.attests]]`): of
//      its two rows, one names what the peer asked and the other what it was
//      answered, by the two digests its receipt commits to.
//
// This is the "load-bearing in production at runtime" smoke test the
// threat model §13.4 calls for after cloister-492c08.

import { env, createExecutionContext } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { blobStoreStub } from "../../src/blob-store.ts";
import { _resetCache } from "../../src/storage/ca-bundle-cache.ts";
import { asDigest } from "../../src/storage/types.ts";
import { trustStoreStub } from "../../src/trust-store.ts";
import type { Env } from "../../src/types.ts";
import { base64Decode } from "../../src/wire/base64.ts";
import { hexEncode } from "../../src/wire/hex.ts";
import { sha256 } from "../../src/wire/receipts.ts";
import { storedBead } from "../helpers/bead-store.ts";
import { checkAttestationRecord } from "../helpers/disclosure-check.ts";
import { testAuthority, windowAt } from "../helpers/lease-cert.ts";
import { randomBytes } from "../helpers/random-bytes.ts";
import { receiptKey, verifiedReceipt } from "../helpers/receipt-key.ts";
import { shippedDisclosureRoute, shippedGateway, shippedMcpRoute } from "../helpers/shipped-gateway.ts";
import { signedMcpRequest, signedRequest } from "../helpers/signed-request.ts";

// The peer fingerprint the test's certificate carries (extension OID
// 1.3.6.1.4.1.99999.42.1.5). That's what the orchestrator pulls from the
// VerifiedLease and writes to the peer_attestations row.
const ACTOR_FP_FROM_CERT = "sha256:abc123def456";

// The repository every call here names.
const REPO = "/repos/foo";

// The scope of a certificate for one call: the one tool, for the one
// repository it names (SCOPES.md §4). The call's attestation rows record it.
const scopeOf = (tool: string): string => `tool:${tool}:${REPO}`;

// The third party: a peer of its own, whose certificate lets it read one
// peer's page and nothing else. The scope writes the fingerprint as a scope
// value (SCOPES.md §2: its colon is %3A).
const AUDITOR_FP = "sha256:fedcba654321";
const auditorScope = (peerFp: string): string => `disclosure:${encodeURIComponent(peerFp)}`;

const HMAC_KEY_B64 = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";

type Line = Readonly<Record<string, unknown>>;

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const sha256Hex = async (bytes: Uint8Array): Promise<string> => hexEncode(await sha256(bytes));

function textOf(value: unknown): string {
  if (typeof value !== "string") throw new Error(`expected text, read ${JSON.stringify(value)}`);
  return value;
}

/** The JSON value a tool's answer holds, as the gateway's own store writes one: the text of its one block. */
function valueIn(answer: string): Readonly<Record<string, unknown>> {
  const { result, error } = JSON.parse(answer) as {
    result?: { content?: { type: string; text: string }[] };
    error?:  { code: number; message: string };
  };
  expect(error).toBeUndefined();
  return JSON.parse(result!.content![0]!.text) as Readonly<Record<string, unknown>>;
}

/** A cluster whose gateway serves the shipped declaration, and what a peer and a third party do with it. */
async function cluster() {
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
  // A certificate the shipped gateway accepts at the clock: valid from now for
  // the longest the shipped declaration allows.
  const certificate = (scope: string, peerFp: string, nowMs: number): Promise<string> =>
    authority.mint({ scope, peerFp }, windowAt(nowMs, shippedGateway.policy.maxCertLifetimeSeconds));

  return {
    /** The master key the third party holds. */
    master: authority.masterPubkeyB64Std,

    /** The peer's call of a tool: what it sent, what it was answered, and the receipt it was returned, which it keeps. */
    async call(peerFp: string, params: { name: string; arguments: Record<string, unknown> }) {
      const nowMs = Date.now();
      const { request, body } = await signedMcpRequest({
        method: "tools/call",
        params,
        tsMs: nowMs,
        nonce: randomBytes(16),
        certB64: await certificate(scopeOf(params.name), peerFp, nowMs),
      });
      const response = await shippedMcpRoute().handle(request, gateway, createExecutionContext());
      expect(response.status).toBe(200);
      const kept = await verifiedReceipt(response, receipts);
      return { url: request.url, sent: body, nowMs, kept, answer: await response.text() };
    },

    /**
     * The peer's page, asked for by the third party: its lines, once its
     * receipt verifies under the gateway's key and signs the page's bytes,
     * every record among them.
     */
    async page(peerFp: string): Promise<readonly Line[]> {
      const nowMs = Date.now();
      const { request } = await signedRequest({
        method: "GET",
        body: new Uint8Array(0),
        url: `http://x/interlace/peers/${peerFp}`,
        tsMs: nowMs,
        nonce: randomBytes(16),
        certB64: await certificate(auditorScope(peerFp), AUDITOR_FP, nowMs),
      });
      const response = await shippedDisclosureRoute().handle(request, gateway);
      expect(response.status).toBe(200);
      const receipt = await verifiedReceipt(response, receipts);
      const page = new Uint8Array(await response.arrayBuffer());
      expect(receipt.bodyHash).toEqual(await sha256(page));
      return new TextDecoder().decode(page).trimEnd().split("\n").map((line): Line => JSON.parse(line));
    },
  };
}

/** A page's record, as a third party that holds `master` checks it (DISCLOSURE.md §5): what the check read of it. */
async function passed(master: string, header: Line, record: Line) {
  const check = await checkAttestationRecord([master], header, record);
  if (check.outcome !== "passed") throw new Error(`the row did not pass: ${JSON.stringify(check)}`);
  return check;
}

describe("disclosure → attestation smoke (cloister-492c08)", () => {
  // One gateway, which both tests ask: it records the key its receipts verify
  // under, and signs with no other at that epoch.
  let gateway: Awaited<ReturnType<typeof cluster>>;
  beforeAll(async () => {
    gateway = await cluster();
  });

  it("a third party checks the row bead_create wrote from the peer's page: the page is the gateway's, the row's request is the call the peer signed, and content_hash links BlobStore ↔ BeadStore ↔ disclosure", async () => {
    const { master, call, page } = gateway;

    // ── Step 1: POST /mcp tools/call bead_create through the gate. ──
    const params = { name: "bead_create", arguments: { repo: REPO, title: "smoke-test-bead" } };
    const made = await call(ACTOR_FP_FROM_CERT, params);
    const bead = valueIn(made.answer);
    expect(bead).toEqual({
      id: expect.any(String), title: "smoke-test-bead", state: "open", content_hash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    const expectedDigest = asDigest(textOf(bead["content_hash"]));
    const expectedBeadId = textOf(bead["id"]);

    // ── Step 2, 3a: GET /interlace/peers/<actor_fp>, asked by the third
    //               party, who checks that the page is the gateway's. ──
    const lines = await page(ACTOR_FP_FROM_CERT);
    expect(lines.map((line) => line["type"])).toEqual(["header", "lease_counter", "attestation"]);
    const [header, counter, ours] = lines;
    if (header === undefined || counter === undefined || ours === undefined) throw new Error("the page holds fewer than three lines");
    // The header names the master the gateway verifies certificates under,
    // which is the key the third party holds.
    expect(header).toEqual({
      type:              "header",
      version:           "v1",
      peer_fingerprint:  ACTOR_FP_FROM_CERT,
      master_public_key: master,
    });

    // ── Step 3b: the row is the peer's, checked with the master the third
    //            party holds and no key from the page (DISCLOSURE.md §5). ──
    const scope = scopeOf("bead_create");
    expect(ours).toMatchObject({ content_hash: expectedDigest, content_type: "bead/v1", scope, seq: 1 });
    const check = await passed(master, header, ours);
    expect(check.claims).toMatchObject({ peerFp: ACTOR_FP_FROM_CERT, scope });
    // The request its signature covers is the call the peer made: the bytes
    // it sent, to the URL it sent them to, at the time it signed.
    expect({ method: check.request.method, url: check.request.url, tsMs: check.request.tsMs })
      .toEqual({ method: "POST", url: made.url, tsMs: made.nowMs });
    expect(check.request.body).toEqual(made.sent);
    expect(JSON.parse(new TextDecoder().decode(check.request.body))).toMatchObject({ method: "tools/call", params });
    // And it is the request the peer's own receipt for the call commits to.
    expect(ours["request_hash"]).toBe(hexEncode(made.kept.requestHash));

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
    expect(decoded["repo"]).toBe(REPO);
    expect(decoded["id"]).toBe(expectedBeadId);

    // ── Step 3e: the bead row in BeadStore carries the same content_hash. ──
    const stored = await storedBead(env, REPO, expectedBeadId);
    expect(stored?.id).toBe(expectedBeadId);
    expect(stored?.title).toBe("smoke-test-bead");
    expect(stored?.content_hash).toBe(expectedDigest);
  });

  it("a third party checks each change of a bead from the peer's page: one row's content is the call the peer signed, the other's is the answer its receipt commits to, and the bead's audit finds its creation and each change", async () => {
    const { master, call, page } = gateway;
    const peerFp = "sha256:0a1b2c3d4e5f";
    const made = valueIn((await call(peerFp, { name: "bead_create", arguments: { repo: REPO, title: "a bead" } })).answer);
    const id = textOf(made["id"]);
    const changes = [];
    for (const [name, change] of [["bead_update", { title: "a bead, renamed" }], ["bead_comment", { body: "seen" }], ["bead_close", {}]] as const) {
      changes.push({ name, ...await call(peerFp, { name, arguments: { repo: REPO, id, ...change } }) });
    }

    const lines = await page(peerFp);
    const header = lines[0]!;
    const rows = lines.filter((line) => line["type"] === "attestation");
    expect(rows.map((row) => row["content_type"])).toEqual(["bead/v1", ...changes.flatMap(() => ["request/v1", "answer/v1"])]);
    for (const [at, { name, url, sent, nowMs, kept, answer }] of changes.entries()) {
      const [asked, answered] = [rows[1 + 2 * at]!, rows[2 + 2 * at]!];
      // Both rows are of the call the peer made (DISCLOSURE.md §5), under the
      // certificate it made it with.
      for (const row of [asked, answered]) {
        const { request, claims } = await passed(master, header, row);
        expect({ method: request.method, url: request.url, tsMs: request.tsMs }).toEqual({ method: "POST", url, tsMs: nowMs });
        expect(request.body).toEqual(sent);
        expect(claims).toMatchObject({ peerFp, scope: scopeOf(name) });
        expect(row["request_hash"]).toBe(hexEncode(kept.requestHash));
      }
      // Their contents are the two its receipt commits to, and BlobStore holds
      // the answer it was sent.
      expect([asked["content_hash"], answered["content_hash"]]).toEqual([hexEncode(kept.requestHash), hexEncode(kept.bodyHash)]);
      const held = await blobStoreStub(env).get(asDigest(textOf(answered["content_hash"])));
      expect(held && new TextDecoder().decode(held)).toBe(answer);
      expect(valueIn(answer)["id"]).toBe(id);
    }

    const about = await trustStoreStub(env).attestationsForBead(id);
    expect(about.map((row) => [row.content_type, row.content_hash])).toEqual([
      ["bead/v1", made["content_hash"]],
      ...changes.map(({ kept }) => ["answer/v1", hexEncode(kept.bodyHash)]),
    ]);
  });
});
