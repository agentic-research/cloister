/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env, runInDurableObject } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CONSTANT_TIME_ERROR_BODY_LEN,
  DisclosureRoute,
} from "../../src/routes/disclosure.ts";

// ── Helpers ──────────────────────────────────────────────────────────────

const PEER  = "sha256:peer-disclosure-test";
const PEER2 = "sha256:other-peer";
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_C = "c".repeat(64);

const HMAC_KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";  // 32 bytes
const MASTER_PUBKEY = "ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8=";

function makeEnv(over: Partial<typeof env> = {}): typeof env {
  // Default: gate OFF — the worker tests run in dev mode with no authority
  // (vitest.config.ts; ADR-0053 rule 3) — so the disclosure-logic tests
  // (JSONL shape, cursor signing, constant-time errors) exercise the
  // post-auth code path. Tests that exercise the auth gate opt in through
  // the override: an INTERLACE_ROOT_PUBKEY, or a mode other than dev.
  return Object.assign({}, env, {
    INTERLACE_DISCLOSURE_HMAC_KEY: HMAC_KEY,
    // INTERLACE_ROOT_PUBKEY intentionally absent here; set by gate-on tests
    ...over,
  }) as typeof env;
}

const baseAttestation = (over: Record<string, unknown> = {}) => ({
  peerFingerprint: PEER,
  contentHash:     HASH_A,
  contentType:     "bead/v1",
  scope:           "tool:bead_create:/r/foo",
  cert:            new Uint8Array([0xCA, 0xFE]),
  sig:             new Uint8Array([0xBA, 0xBE]),
  prevSelfRef:     null as string | null,
  prevPeerRef:     null as string | null,
  nowMs:           1_000,
  ...over,
});

function trustStub() {
  return env.TRUST_STORE.get(env.TRUST_STORE.idFromName("cluster"));
}

// Each test resets the singleton's tables so the disclosure read
// returns only what THIS test populated.
beforeEach(async () => {
  const stub = env.TRUST_STORE.get(env.TRUST_STORE.idFromName("cluster"));
  await runInDurableObject(stub, async (_, state) => {
    state.storage.sql.exec("DELETE FROM peer_attestations");
    state.storage.sql.exec("DELETE FROM pending_attestations");
  });
});

function makeReq(path: string): Request {
  return new Request(`http://x${path}`, { method: "GET" });
}

async function readJsonl(res: Response): Promise<unknown[]> {
  const text = await res.text();
  return text.trim().split("\n").map(l => JSON.parse(l));
}

// ── match() ──────────────────────────────────────────────────────────────

describe("DisclosureRoute.match", () => {
  it("matches GET /interlace/peers/<fp>", () => {
    const route = new DisclosureRoute(GOLDEN_POLICY);
    expect(route.match(makeReq(`/interlace/peers/${PEER}`))).toBe(true);
  });

  it("does not match other methods", () => {
    const route = new DisclosureRoute(GOLDEN_POLICY);
    expect(
      route.match(new Request(`http://x/interlace/peers/${PEER}`, { method: "POST" })),
    ).toBe(false);
  });

  it("does not match other paths", () => {
    const route = new DisclosureRoute(GOLDEN_POLICY);
    expect(route.match(makeReq("/health"))).toBe(false);
    expect(route.match(makeReq("/.well-known/interlace/index.json"))).toBe(false);
    expect(route.match(makeReq("/mcp"))).toBe(false);
  });

  it("URLPattern shape: rejects subpaths under /interlace/peers/", () => {
    const route = new DisclosureRoute(GOLDEN_POLICY);
    // /interlace/peers/<fp>/divergence is a sibling endpoint (per
    // ADR-0007 §6.4) — must NOT match this route. URLPattern's
    // segment-match prevents the "swallow everything" bug startsWith
    // would have.
    expect(route.match(makeReq(`/interlace/peers/${PEER}/divergence`))).toBe(false);
    expect(route.match(makeReq(`/interlace/peers/${PEER}/anything`))).toBe(false);
  });

  it("URLPattern shape: rejects empty fp segment", () => {
    const route = new DisclosureRoute(GOLDEN_POLICY);
    expect(route.match(makeReq("/interlace/peers/"))).toBe(false);
  });

  it("URLPattern shape: rejects bare /interlace or /interlace/peers", () => {
    const route = new DisclosureRoute(GOLDEN_POLICY);
    expect(route.match(makeReq("/interlace"))).toBe(false);
    expect(route.match(makeReq("/interlace/peers"))).toBe(false);
  });
});

// ── Happy path: chain reconstruction ─────────────────────────────────────

describe("DisclosureRoute.handle — happy path", () => {
  it("returns header + attestation rows for a known peer (JSONL)", async () => {
    await trustStub().applyAttestation(baseAttestation({ contentHash: HASH_A, prevSelfRef: null }));
    await trustStub().applyAttestation(baseAttestation({ contentHash: HASH_B, prevSelfRef: HASH_A }));

    // Give the route the master pubkey it publishes, so the test sets it
    // WITHOUT setting INTERLACE_ROOT_PUBKEY, which turns the lease gate on.
    // This test is about response shape, not auth.
    const route = new DisclosureRoute(GOLDEN_POLICY, () => MASTER_PUBKEY);
    const res = await route.handle(makeReq(`/interlace/peers/${PEER}`), makeEnv());

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/jsonl/);
    expect(res.headers.get("cache-control")).toBe("no-store");

    const rows = await readJsonl(res);
    expect(rows[0]).toMatchObject({
      type: "header",
      version: "v1",
      peer_fingerprint: PEER,
      master_public_key: MASTER_PUBKEY,
    });
    expect(rows[1]).toMatchObject({ type: "attestation", seq: 1, content_hash: HASH_A });
    expect(rows[2]).toMatchObject({ type: "attestation", seq: 2, content_hash: HASH_B, prev_self_ref: HASH_A });
  });

  it("encodes cert + sig as base64-standard for offline verification", async () => {
    const cert = new Uint8Array([1, 2, 3, 4, 0xFF]);
    const sig  = new Uint8Array([0xDE, 0xAD, 0xBE, 0xEF]);
    await trustStub().applyAttestation(baseAttestation({
      contentHash: HASH_A, prevSelfRef: null,
      cert, sig,
    }));

    const route = new DisclosureRoute(GOLDEN_POLICY);
    const res = await route.handle(makeReq(`/interlace/peers/${PEER}`), makeEnv());
    const rows = await readJsonl(res);
    const att = rows[1] as { cert_b64: string; sig_b64: string };

    // Round-trip via atob → bytes → match.
    const certBytes = Uint8Array.from(atob(att.cert_b64), c => c.charCodeAt(0));
    const sigBytes  = Uint8Array.from(atob(att.sig_b64),  c => c.charCodeAt(0));
    expect(Array.from(certBytes)).toEqual(Array.from(cert));
    expect(Array.from(sigBytes)).toEqual(Array.from(sig));
  });

  it("includes pending rows after the attestation chain", async () => {
    await trustStub().applyAttestation(baseAttestation({ contentHash: HASH_A, prevSelfRef: null }));
    await trustStub().enqueuePendingAttestation({
      peerFp: PEER, contentHash: HASH_B, scope: "tool:bead_create:/r/bar",
      cert: new Uint8Array([0xAA]), sig: new Uint8Array([0xBB]),
      nowMs: 5_000,
    });

    const route = new DisclosureRoute(GOLDEN_POLICY);
    const res = await route.handle(makeReq(`/interlace/peers/${PEER}`), makeEnv());
    const rows = await readJsonl(res);

    // [header, attestation, pending]
    expect(rows.length).toBe(3);
    expect((rows[2] as { type: string }).type).toBe("pending");
    expect(rows[2]).toMatchObject({
      type:         "pending",
      content_hash: HASH_B,
      scope:        "tool:bead_create:/r/bar",
      attempts:     0,
      exhausted:    false,
    });
  });

  it("flags exhausted pending rows (attempts == MAX_RETRY_ATTEMPTS)", async () => {
    await trustStub().enqueuePendingAttestation({
      peerFp: PEER, contentHash: HASH_A, scope: "tool:bead_create:/r/foo",
      cert: new Uint8Array([0xAA]), sig: new Uint8Array([0xBB]),
      nowMs: 1_000,
    });
    // Hammer through the backoff schedule.
    for (let i = 0; i < 10; i++) {
      await trustStub().recordPendingFailedAttempt(PEER, HASH_A, 1_000 + (i + 1) * 1_000_000);
    }

    const route = new DisclosureRoute(GOLDEN_POLICY);
    const res = await route.handle(makeReq(`/interlace/peers/${PEER}`), makeEnv());
    const rows = await readJsonl(res);
    expect((rows[1] as { type: string; exhausted: boolean }).exhausted).toBe(true);
  });
});

// ── Pagination via signed cursor ─────────────────────────────────────────

describe("DisclosureRoute.handle — pagination", () => {
  it("emits next_cursor when chain exceeds the page size, omits it otherwise", async () => {
    // Default page size is 100; mint 105 rows.
    let prev: string | null = null;
    for (let i = 0; i < 105; i++) {
      const hash = i.toString(16).padStart(64, "0");
      await trustStub().applyAttestation(baseAttestation({ contentHash: hash, prevSelfRef: prev }));
      prev = hash;
    }

    const route = new DisclosureRoute(GOLDEN_POLICY);
    const res = await route.handle(makeReq(`/interlace/peers/${PEER}`), makeEnv());
    const rows = await readJsonl(res);
    const header = rows[0] as { next_cursor?: string };
    expect(header.next_cursor).toBeDefined();
    // Header + 100 attestation rows = 101 (no pending).
    expect(rows.length).toBe(101);
  });

  it("the second page picks up where the first left off (no overlap, no gap)", async () => {
    // 150 rows so we get exactly 2 pages of 100 + 50.
    let prev: string | null = null;
    for (let i = 0; i < 150; i++) {
      const hash = i.toString(16).padStart(64, "0");
      await trustStub().applyAttestation(baseAttestation({ contentHash: hash, prevSelfRef: prev }));
      prev = hash;
    }

    const route = new DisclosureRoute(GOLDEN_POLICY);
    const page1 = await readJsonl(await route.handle(
      makeReq(`/interlace/peers/${PEER}`),
      makeEnv(),
    ));
    const cursor = (page1[0] as { next_cursor: string }).next_cursor;

    const page2 = await readJsonl(await route.handle(
      makeReq(`/interlace/peers/${PEER}?since=${encodeURIComponent(cursor)}`),
      makeEnv(),
    ));

    // Page 1 has 100 attestation rows (seq 1..100); page 2 has 50 (seq 101..150).
    const p1Seqs = page1.slice(1).map(r => (r as { seq: number }).seq);
    const p2Seqs = page2.slice(1).map(r => (r as { seq: number }).seq);
    expect(p1Seqs[0]).toBe(1);
    expect(p1Seqs[p1Seqs.length - 1]).toBe(100);
    expect(p2Seqs[0]).toBe(101);
    expect(p2Seqs[p2Seqs.length - 1]).toBe(150);

    // Page 2 should NOT have a next_cursor — chain exhausted.
    expect((page2[0] as { next_cursor?: string }).next_cursor).toBeUndefined();
  });

  it("rejects an unsigned cursor (`since=raw_seq`) — paginated-tail oracle defense", async () => {
    await trustStub().applyAttestation(baseAttestation({ contentHash: HASH_A, prevSelfRef: null }));
    const route = new DisclosureRoute(GOLDEN_POLICY);
    const res = await route.handle(
      makeReq(`/interlace/peers/${PEER}?since=42`),
      makeEnv(),
    );
    expect(res.status).toBe(404);
    const body = await res.text();
    expect(body.length).toBe(CONSTANT_TIME_ERROR_BODY_LEN);
  });

  it("rejects a cursor signed for a different peer (cross-peer cursor reuse)", async () => {
    // Sign a cursor for PEER2 manually, then submit it on PEER's URL.
    await trustStub().applyAttestation(baseAttestation({ peerFingerprint: PEER, contentHash: HASH_A, prevSelfRef: null }));
    const { signCursor, importHmacKey } = await import("../../src/storage/disclosure-cursor.ts");
    const key = await importHmacKey(HMAC_KEY);
    const wrongCursor = await signCursor({ peerFp: PEER2, fromSeq: 1, ts: Date.now() }, key);

    const route = new DisclosureRoute(GOLDEN_POLICY);
    const res = await route.handle(
      makeReq(`/interlace/peers/${PEER}?since=${encodeURIComponent(wrongCursor)}`),
      makeEnv(),
    );
    expect(res.status).toBe(404);
  });

  it("rejects a cursor signed by a DIFFERENT HMAC key", async () => {
    await trustStub().applyAttestation(baseAttestation({ contentHash: HASH_A, prevSelfRef: null }));
    const { signCursor, importHmacKey } = await import("../../src/storage/disclosure-cursor.ts");
    const otherKey = await importHmacKey("ZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmY=");
    const cursor = await signCursor({ peerFp: PEER, fromSeq: 1, ts: Date.now() }, otherKey);

    const route = new DisclosureRoute(GOLDEN_POLICY);
    const res = await route.handle(
      makeReq(`/interlace/peers/${PEER}?since=${encodeURIComponent(cursor)}`),
      makeEnv(),
    );
    expect(res.status).toBe(404);
  });
});

// ── Error paths: constant-time + indistinguishability ───────────────────

describe("DisclosureRoute.handle — error paths (threat model §9.2)", () => {
  it("the constant-time 404 carries no-store — a cached deny outlives the gate (cloister-db6ac8)", async () => {
    const route = new DisclosureRoute(GOLDEN_POLICY);
    const res = await route.handle(makeReq(`/interlace/peers/${PEER}`), makeEnv());
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("returns 404 with constant-time body for an unknown peer (no rows)", async () => {
    const route = new DisclosureRoute(GOLDEN_POLICY);
    const res = await route.handle(makeReq(`/interlace/peers/${PEER}`), makeEnv());
    expect(res.status).toBe(404);
    const body = await res.text();
    expect(body.length).toBe(CONSTANT_TIME_ERROR_BODY_LEN);
  });

  it("returns the SAME constant-time body for not_found vs bad_cursor (no oracle)", async () => {
    await trustStub().applyAttestation(baseAttestation({ contentHash: HASH_A, prevSelfRef: null }));
    const route = new DisclosureRoute(GOLDEN_POLICY);

    const notFound = await route.handle(makeReq(`/interlace/peers/unknown_peer`), makeEnv());
    const badCursor = await route.handle(
      makeReq(`/interlace/peers/${PEER}?since=garbage_cursor`),
      makeEnv(),
    );

    const a = await notFound.text();
    const b = await badCursor.text();
    // Bodies must be byte-identical so an attacker probing for peer
    // existence can't distinguish "no peer" from "bad cursor".
    expect(a).toBe(b);
    expect(a.length).toBe(CONSTANT_TIME_ERROR_BODY_LEN);
  });

  it("returns 404 when HMAC key is unset (denied via constant-time)", async () => {
    await trustStub().applyAttestation(baseAttestation({ contentHash: HASH_A, prevSelfRef: null }));
    const route = new DisclosureRoute(GOLDEN_POLICY);
    const envNoKey = makeEnv({ INTERLACE_DISCLOSURE_HMAC_KEY: "" });
    const res = await route.handle(makeReq(`/interlace/peers/${PEER}`), envNoKey);
    expect(res.status).toBe(404);
    const body = await res.text();
    expect(body.length).toBe(CONSTANT_TIME_ERROR_BODY_LEN);
  });

  it("returns 404 when the HMAC key is null, which workerd binds when the gateway's host declares it and its process lacks the variable (ADR-0090 §5)", async () => {
    await trustStub().applyAttestation(baseAttestation({ contentHash: HASH_A, prevSelfRef: null }));
    const route = new DisclosureRoute(GOLDEN_POLICY);
    const res = await route.handle(makeReq(`/interlace/peers/${PEER}`), makeEnv({ INTERLACE_DISCLOSURE_HMAC_KEY: null }));
    expect(res.status).toBe(404);
    expect((await res.text()).length).toBe(CONSTANT_TIME_ERROR_BODY_LEN);
  });

  it("returns 404 for an empty fingerprint segment", async () => {
    const route = new DisclosureRoute(GOLDEN_POLICY);
    const res = await route.handle(makeReq(`/interlace/peers/`), makeEnv());
    expect(res.status).toBe(404);
  });

  it("scopes strictly: PEER's data is not leaked through PEER2's URL", async () => {
    await trustStub().applyAttestation(baseAttestation({ peerFingerprint: PEER,  contentHash: HASH_A, prevSelfRef: null }));
    await trustStub().applyAttestation(baseAttestation({ peerFingerprint: PEER2, contentHash: HASH_C, prevSelfRef: null }));

    const route = new DisclosureRoute(GOLDEN_POLICY);
    const res = await route.handle(makeReq(`/interlace/peers/${PEER2}`), makeEnv());
    const rows = await readJsonl(res);
    const attRows = rows.slice(1) as { content_hash: string }[];
    expect(attRows.every(r => r.content_hash === HASH_C)).toBe(true);
    expect(attRows.find(r => r.content_hash === HASH_A)).toBeUndefined();
  });
});

// ── Auth gate integration (cloister-bdef0c) ──────────────────────────────
//
// Whenever the gate enforces, every request MUST carry a valid
// Signet envelope with scope `disclosure:<peerFp>`. These tests exercise
// the gate via the same direct McpEdgeRoute pattern used in
// test/mcp-auth.test.ts.

import { _resetCache } from "../../src/storage/ca-bundle-cache.ts";
import { bundleCanonical } from "../../src/storage/bundle-canonical.ts";

async function makeRootKey(): Promise<{ privateKey: CryptoKey; publicKeyB64: string }> {
  const kp = (await crypto.subtle.generateKey(
    { name: "Ed25519" }, true, ["sign", "verify"],
  )) as CryptoKeyPair;
  const raw = (await crypto.subtle.exportKey("raw", kp.publicKey)) as ArrayBuffer;
  const bytes = new Uint8Array(raw);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return { privateKey: kp.privateKey, publicKeyB64: btoa(bin) };
}

async function signedBundle(root: CryptoKey, masterB64Std: string) {
  const base = {
    epoch:    7,
    seqno:    1,
    keys:     { active: masterB64Std },
    keyId:    "active",
    // Issued at the clock, as notme issues one when it is asked: the gateway
    // serves no bundle issued more than BUNDLE_MAX_AGE_MS before its clock.
    issuedAt: Math.floor(Date.now() / 1000),
  };
  const sig = new Uint8Array(
    (await crypto.subtle.sign(
      "Ed25519", root,
      bundleCanonical({ ...base, signature: "" }) as BufferSource,
    )) as ArrayBuffer,
  );
  let bin = "";
  for (let i = 0; i < sig.length; i++) bin += String.fromCharCode(sig[i]!);
  return { ...base, signature: btoa(bin) };
}

function envWithGate(
  root: CryptoKey,
  rootPubkeyB64: string,
  notmeResponder: (req: Request) => Promise<Response>,
): typeof env {
  return Object.assign({}, env, {
    INTERLACE_DISCLOSURE_HMAC_KEY: HMAC_KEY,
    INTERLACE_ROOT_PUBKEY: rootPubkeyB64,
    NOTME: { fetch: notmeResponder } as unknown as typeof env.NOTME,
  }) as typeof env;
}

describe("DisclosureRoute — auth gate", () => {
  it("rejects (constant-time 404) when no auth headers are present", async () => {
    _resetCache();
    const root = await makeRootKey();
    const bundle = await signedBundle(root.privateKey, MASTER_PUBKEY);
    const route = new DisclosureRoute(GOLDEN_POLICY);

    const res = await route.handle(
      makeReq(`/interlace/peers/${PEER}`),
      envWithGate(root.privateKey, root.publicKeyB64, async () => Response.json(bundle)),
    );

    expect(res.status).toBe(404);
    const body = await res.text();
    expect(body.length).toBe(CONSTANT_TIME_ERROR_BODY_LEN);
  });

  it("rejects (constant-time 404) when notme CA bundle is unreachable", async () => {
    _resetCache();
    const root = await makeRootKey();
    const route = new DisclosureRoute(GOLDEN_POLICY);

    const res = await route.handle(
      makeReq(`/interlace/peers/${PEER}`),
      envWithGate(root.privateKey, root.publicKeyB64, async () =>
        new Response("nope", { status: 503 }),
      ),
    );

    // Auth-fail collapses into the same 404 as "not_found" — the threat-
    // model §9.2 indistinguishability contract holds even when the cause
    // is bundle-unavailable rather than missing-headers.
    expect(res.status).toBe(404);
    const body = await res.text();
    expect(body.length).toBe(CONSTANT_TIME_ERROR_BODY_LEN);
  });

  it("rejects with malformed Signet cert (constant-time 404)", async () => {
    _resetCache();
    const root = await makeRootKey();
    const bundle = await signedBundle(root.privateKey, MASTER_PUBKEY);
    const route = new DisclosureRoute(GOLDEN_POLICY);

    const req = new Request(`http://x/interlace/peers/${PEER}`, {
      method: "GET",
      headers: {
        // A nonce and signature of the lengths the parse reads, so what is
        // refused is the certificate's text, which is not base64url's.
        "authorization":  "Signet not_a_real_cert_just_bytes",
        "x-signet-sig":   "A".repeat(86),
        "x-signet-ts":    String(Date.now()),
        "x-signet-nonce": "A".repeat(22),
      },
    });

    const res = await route.handle(
      req,
      envWithGate(root.privateKey, root.publicKeyB64, async () => Response.json(bundle)),
    );

    expect(res.status).toBe(404);
    const body = await res.text();
    expect(body.length).toBe(CONSTANT_TIME_ERROR_BODY_LEN);
  });

  it("rejects (constant-time 404) outside dev mode with no authority (ADR-0053 rule 5)", async () => {
    _resetCache();
    // A peer with rows, which the gate-off route would stream: leaving dev
    // mode with no authority does not turn the gate off. It enforces,
    // resolveCABundle fails closed, and the peer reads as not found.
    await trustStub().applyAttestation(baseAttestation());
    const route = new DisclosureRoute(GOLDEN_POLICY);
    const res = await route.handle(
      makeReq(`/interlace/peers/${PEER}`),
      makeEnv({ CLOISTER_MODE: "prod", INTERLACE_ROOT_PUBKEY: "" }),
    );

    expect(res.status).toBe(404);
    const body = await res.text();
    expect(body.length).toBe(CONSTANT_TIME_ERROR_BODY_LEN);
  });

  it("indistinguishability: gate-on auth-fail body == gate-off not-found body", async () => {
    _resetCache();
    const root = await makeRootKey();
    const bundle = await signedBundle(root.privateKey, MASTER_PUBKEY);
    const route = new DisclosureRoute(GOLDEN_POLICY);

    // gate-on: no auth headers → constant-time 404
    const denied = await route.handle(
      makeReq(`/interlace/peers/${PEER}`),
      envWithGate(root.privateKey, root.publicKeyB64, async () => Response.json(bundle)),
    );

    // gate-off: unknown peer → constant-time 404
    const notFound = await route.handle(makeReq(`/interlace/peers/unknown`), makeEnv());

    const deniedBody = await denied.text();
    const notFoundBody = await notFound.text();
    expect(deniedBody).toBe(notFoundBody);
    expect(deniedBody.length).toBe(CONSTANT_TIME_ERROR_BODY_LEN);
  });
});

// ── Receipts (RECEIPTS.md §2.6; ADR-0007, amended 2026-12-23) ─────────────
//
// An authenticated read emits a receipt: a page the gate admits carries one,
// over the page's bytes and the request the lease signed (§2.1, §5), and no
// 404 carries one (§2.6: a constant-time 404 is no admission). The static dev
// bundle (CLOISTER_MODE=dev with DEV_CA_MASTER, ADR-0042) is the authority,
// so the fixture's admin certificate, whose scope is `*`, verifies with no
// notme. The receipt's key is made when the test runs.

import { signLease, type EphemeralIdentity } from "../../src/harness-shim/lease-signer.ts";
import {
  CERT_ADMIN_B64,
  EPHEMERAL_PRIV_SEED_B64,
  EPHEMERAL_PUBKEY_B64,
  MASTER_PUBKEY_B64_STD,
} from "../wire/fixtures/cert-chain.ts";
import { INTERLACE_RECEIPT_HEADER, sha256 } from "../../src/wire/receipts.ts";
import { base64Decode, base64Encode, base64UrlEncode } from "../../src/wire/base64.ts";
import { receiptKey, servedReceiptKey, verifiedReceipt, type ReceiptKey } from "../helpers/receipt-key.ts";
import { GOLDEN_POLICY } from "../helpers/signed-request.ts";

describe("DisclosureRoute — receipts (RECEIPTS.md §2.6)", () => {
  // One deployment signs with one key at its epoch. The gateway records the
  // key there before it signs and refuses another key at a recorded epoch
  // (ADR-0007, amended 2026-12-24), and the pool keeps the cluster's trust
  // store for the whole file, so these tests share one key.
  let key: ReceiptKey;
  beforeAll(async () => {
    key = await receiptKey();
  });

  const ADMIN: EphemeralIdentity = {
    certB64:     CERT_ADMIN_B64,
    privSeedB64: EPHEMERAL_PRIV_SEED_B64,
    pubKeyB64:   EPHEMERAL_PUBKEY_B64,
  };

  function receiptEnv(signingKey: string): typeof env {
    return makeEnv({
      CLOISTER_MODE:       "dev",
      DEV_CA_MASTER:       MASTER_PUBKEY_B64_STD,
      DEV_CA_EPOCH:        "7",
      RECEIPT_SIGNING_KEY: signingKey,
    });
  }

  /** A GET the lease signs, and the canonical bytes it signs (interlace-spec 0.1.0 §3.2). */
  async function signedGet(path: string): Promise<{ request: Request; canonical: Uint8Array; nonce: Uint8Array }> {
    const url = `http://x${path}`;
    const tsMs = Date.now();
    const nonce = crypto.getRandomValues(new Uint8Array(16));
    const { headers } = await signLease({ method: "GET", url, body: new Uint8Array(0), identity: ADMIN, tsMs, nonce });
    const canonical = new TextEncoder().encode(`GET\n${url}\n${tsMs}\n${base64UrlEncode(nonce)}\n`);
    return { request: new Request(url, { method: "GET", headers: new Headers(Object.entries(headers)) }), canonical, nonce };
  }

  it("a page the gate admits carries a receipt over its bytes and the request the lease signed", async () => {
    _resetCache();
    await trustStub().applyAttestation(baseAttestation({ contentHash: HASH_A, prevSelfRef: null }));
    const { request, canonical, nonce } = await signedGet(`/interlace/peers/${PEER}`);

    const res = await new DisclosureRoute(GOLDEN_POLICY, () => MASTER_PUBKEY).handle(request, receiptEnv(key.setting));

    expect(res.status).toBe(200);
    const receipt = await verifiedReceipt(res, key);
    expect(await servedReceiptKey(env, receipt.epoch)).toEqual(key.publicKey);
    expect(receipt.status).toBe(200);
    expect(receipt.nonce).toEqual(nonce);
    expect(receipt.requestHash).toEqual(await sha256(canonical));
    expect(receipt.bodyHash).toEqual(await sha256(new Uint8Array(await res.arrayBuffer())));
  });

  it("the page's header names the key the gate verified the lease's certificate chain under: in dev mode, the dev master, whatever root is pinned", async () => {
    _resetCache();
    await trustStub().applyAttestation(baseAttestation({ contentHash: HASH_A, prevSelfRef: null }));
    const { request } = await signedGet(`/interlace/peers/${PEER}`);
    const pinned = Object.assign({}, receiptEnv(key.setting), { INTERLACE_ROOT_PUBKEY: MASTER_PUBKEY }) as typeof env;

    const res = await new DisclosureRoute(GOLDEN_POLICY).handle(request, pinned);

    expect(res.status).toBe(200);
    const [header] = await readJsonl(res);
    const master = base64Encode(base64Decode(MASTER_PUBKEY_B64_STD));
    expect(master).not.toBe(MASTER_PUBKEY);
    expect(header).toMatchObject({ type: "header", peer_fingerprint: PEER, master_public_key: master });
  });

  it("a 404 the gate admits carries no receipt, and is the 404 every other refusal is", async () => {
    _resetCache();
    const { request } = await signedGet(`/interlace/peers/${PEER2}`);

    const res = await new DisclosureRoute(GOLDEN_POLICY, () => MASTER_PUBKEY).handle(request, receiptEnv(key.setting));
    const notFound = await new DisclosureRoute(GOLDEN_POLICY, () => MASTER_PUBKEY).handle(makeReq(`/interlace/peers/unknown`), makeEnv());

    expect(res.status).toBe(404);
    expect(res.headers.get(INTERLACE_RECEIPT_HEADER)).toBeNull();
    expect(await res.text()).toBe(await notFound.text());
  });

  it("a page the gate lets through with no lease carries no receipt: the gate is off, and no peer asked", async () => {
    await trustStub().applyAttestation(baseAttestation({ contentHash: HASH_A, prevSelfRef: null }));

    const res = await new DisclosureRoute(GOLDEN_POLICY, () => MASTER_PUBKEY).handle(
      makeReq(`/interlace/peers/${PEER}`),
      makeEnv({ RECEIPT_SIGNING_KEY: key.setting }),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get(INTERLACE_RECEIPT_HEADER)).toBeNull();
  });
});
