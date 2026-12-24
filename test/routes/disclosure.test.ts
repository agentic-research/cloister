/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CONSTANT_TIME_ERROR_BODY_LEN,
  DEFAULT_PAGE_SIZE,
  DisclosureRoute,
  MAX_PAGE_REQUEST_BYTES,
} from "../../src/routes/disclosure.ts";
import type { ApplyAttestationArgs, AttestationWrite } from "../../src/storage/peer-attestations.ts";
import { MAX_RETRY_ATTEMPTS, recordFailedAttempt } from "../../src/storage/pending-attestations.ts";
import { holdPending } from "../helpers/trust-store.ts";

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

const baseAttestation = (over: Partial<ApplyAttestationArgs> = {}): ApplyAttestationArgs => ({
  peerFingerprint: PEER,
  contentHash:     HASH_A,
  contentType:     "bead/v1",
  scope:           "tool:bead_create:/r/foo",
  cert:            new Uint8Array([0xCA, 0xFE]),
  sig:             new Uint8Array([0xBA, 0xBE]),
  // A row written before requests were kept: it names none.
  requestHash:     null,
  prevSelfRef:     null,
  prevPeerRef:     null,
  nowMs:           1_000,
  ...over,
});

/** A write that waits on its retry: `baseAttestation` with no link to the chain's head. */
const pendingWrite = (over: Partial<AttestationWrite> = {}): AttestationWrite => {
  const { prevSelfRef: _link, ...write } = baseAttestation();
  return { ...write, cert: new Uint8Array([0xAA]), sig: new Uint8Array([0xBB]), ...over };
};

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
    await holdPending(trustStub(), pendingWrite({
      contentHash: HASH_B, scope: "tool:bead_create:/r/bar", nowMs: 5_000,
    }));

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

  it("flags a pending row whose retries are spent (attempts == MAX_RETRY_ATTEMPTS), and no row before that", async () => {
    await holdPending(trustStub(), pendingWrite());
    const route = new DisclosureRoute(GOLDEN_POLICY);
    const flags: [number, boolean][] = [];
    for (let attempt = 0; attempt <= MAX_RETRY_ATTEMPTS; attempt++) {
      // A failed retry, as the store's alarm counts one.
      if (attempt > 0) {
        await runInDurableObject(trustStub(), (_, state) => {
          recordFailedAttempt(state.storage.sql, PEER, HASH_A, 1_000 + attempt * 1_000_000);
        });
      }
      const res = await route.handle(makeReq(`/interlace/peers/${PEER}`), makeEnv());
      const row = (await readJsonl(res))[1] as { attempts: number; exhausted: boolean };
      flags.push([row.attempts, row.exhausted]);
    }
    expect(flags).toEqual([
      ...Array.from({ length: MAX_RETRY_ATTEMPTS }, (_, attempts) => [attempts, false]),
      [MAX_RETRY_ATTEMPTS, true],
    ]);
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
import { base64Decode, base64Encode, base64UrlDecode, base64UrlEncode } from "../../src/wire/base64.ts";
import { receiptKey, servedReceiptKey, verifiedReceipt, type ReceiptKey } from "../helpers/receipt-key.ts";
import { GOLDEN_POLICY, signedRequest } from "../helpers/signed-request.ts";

/**
 * A gateway whose gate enforces under the static dev bundle (ADR-0042), so
 * the fixture's certificates verify with no notme, and which signs its
 * receipts with `signingKey`.
 */
function receiptEnv(signingKey: string): typeof env {
  return makeEnv({
    CLOISTER_MODE:       "dev",
    DEV_CA_MASTER:       MASTER_PUBKEY_B64_STD,
    DEV_CA_EPOCH:        "7",
    RECEIPT_SIGNING_KEY: signingKey,
  });
}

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

// ── What a verifier checks a page with (ADR-0007, amended 2026-12-24;
//    interlace-spec 0.2.0-draft DISCLOSURE.md) ───────────────────────────
//
// After its header a page carries the peer's `peer_lease_counters` row, and
// each attestation record carries the request its signature covers. A test
// that counts a chain's steps or a store's rows runs on a trust store of its
// own, which no other test in the file has written.

import { blobStoreStub } from "../../src/blob-store.ts";
import { asDigest, type Digest } from "../../src/storage/types.ts";
import { trustStoreStub } from "../../src/trust-store.ts";
import { hexEncode } from "../../src/wire/hex.ts";
import { withTrustStoreOfItsOwn } from "../helpers/trust-store.ts";

type Line = Record<string, unknown>;

/** A page's lines, each an object. */
async function linesOf(res: Response): Promise<Line[]> {
  return (await readJsonl(res)) as Line[];
}

/**
 * One step of the lease chain as interlace-spec 0.1.0 §4.1 states it:
 * sha256_hex(prev || cert_fp || nonce || ts), the four as UTF-8 text with no
 * separator. Written here, not imported, so a page is held to the spec's
 * chain and a peer's own arithmetic.
 */
async function chainStep(prev: string, certFp: string, nonceB64: string, tsMs: number): Promise<string> {
  return hexEncode(await sha256(new TextEncoder().encode(`${prev}${certFp}${nonceB64}${tsMs}`)));
}

/** The chain's value before a peer's first request (§4.1). */
const CHAIN_GENESIS = "0".repeat(64);

describe("DisclosureRoute — the peer's lease counter", () => {
  /** The peer the fixture's certificates name. CERT_ADMIN is its, and its scope is `*`. */
  const ASKER = "sha256:abc123def456";
  /** A certificate's fingerprint and three nonces, as the lease check hands the store a request's. */
  const CERT_FP = "5c".repeat(32);
  const NONCES = ["AAAAAAAAAAAAAAAAAAAAAQ", "AAAAAAAAAAAAAAAAAAAAAg", "AAAAAAAAAAAAAAAAAAAAAw"] as const;
  const route = new DisclosureRoute(GOLDEN_POLICY, () => MASTER_PUBKEY);

  let key: ReceiptKey;
  beforeAll(async () => {
    key = await receiptKey();
  });

  /** A GET the fixture's peer signs now, with CERT_ADMIN, and what the chain folds of it. */
  async function askedNow(path: string): Promise<{ request: Request; tsMs: number; nonceB64: string }> {
    const tsMs = Date.now();
    const nonce = crypto.getRandomValues(new Uint8Array(16));
    const { request } = await signedRequest({ method: "GET", body: new Uint8Array(0), url: `http://x${path}`, tsMs, nonce });
    return { request, tsMs, nonceB64: base64UrlEncode(nonce) };
  }

  it("a page carries the peer's counter row after the header and before its attestation records", async () => {
    const own = withTrustStoreOfItsOwn(makeEnv());
    const store = trustStoreStub(own);
    await store.verifyLeaseAndAdvanceChain({ peerFp: PEER, certFp: CERT_FP, nonce: NONCES[0], signedTs: 1_000, nowMs: 2_000 });
    await store.verifyLeaseAndAdvanceChain({ peerFp: PEER, certFp: CERT_FP, nonce: NONCES[1], signedTs: 3_000, nowMs: 4_500 });
    await store.applyAttestation(baseAttestation());

    const res = await route.handle(makeReq(`/interlace/peers/${PEER}`), own);

    expect(res.status).toBe(200);
    const lines = await linesOf(res);
    expect(lines.map((line) => line.type)).toEqual(["header", "lease_counter", "attestation"]);
    // The head a peer derives from what it sent: two steps from the genesis
    // value. `updated_at` is the gateway's clock at the second.
    const head = await chainStep(await chainStep(CHAIN_GENESIS, CERT_FP, NONCES[0], 1_000), CERT_FP, NONCES[1], 3_000);
    expect(lines[1]).toEqual({
      type:            "lease_counter",
      seq:             2,
      last_chain_hash: head,
      last_cert_fp:    CERT_FP,
      updated_at:      4_500,
    });
    expect(Object.keys(lines[1]!)).toEqual(["type", "seq", "last_chain_hash", "last_cert_fp", "updated_at"]);
    // The record is the store's row, less the fingerprint the header carries.
    expect(await store.getLeaseCounter(PEER)).toEqual({
      peer_fingerprint: PEER, seq: 2, last_chain_hash: head, last_cert_fp: CERT_FP, updated_at: 4_500,
    });
  });

  it("a peer whose only row is its counter is answered with the header and that row, and a peer with no row is not", async () => {
    const own = withTrustStoreOfItsOwn(makeEnv());
    await trustStoreStub(own).verifyLeaseAndAdvanceChain({ peerFp: PEER, certFp: CERT_FP, nonce: NONCES[0], signedTs: 1_000, nowMs: 2_000 });

    const res = await route.handle(makeReq(`/interlace/peers/${PEER}`), own);
    const other = await route.handle(makeReq(`/interlace/peers/${PEER2}`), own);

    expect(res.status).toBe(200);
    expect(await linesOf(res)).toEqual([
      { type: "header", version: "v1", peer_fingerprint: PEER, master_public_key: MASTER_PUBKEY },
      {
        type:            "lease_counter",
        seq:             1,
        last_chain_hash: await chainStep(CHAIN_GENESIS, CERT_FP, NONCES[0], 1_000),
        last_cert_fp:    CERT_FP,
        updated_at:      2_000,
      },
    ]);
    expect(other.status).toBe(404);
    expect((await other.text()).length).toBe(CONSTANT_TIME_ERROR_BODY_LEN);
  });

  it("a page of a peer that has attestation rows and no counter row carries no counter record", async () => {
    const own = withTrustStoreOfItsOwn(makeEnv());
    await trustStoreStub(own).applyAttestation(baseAttestation());

    const lines = await linesOf(await route.handle(makeReq(`/interlace/peers/${PEER}`), own));

    expect(lines.map((line) => line.type)).toEqual(["header", "attestation"]);
  });

  it("the counter on a page is the page's peer's: a request advances the chain of the peer that signed it, and no other", async () => {
    _resetCache();
    const own = withTrustStoreOfItsOwn(receiptEnv(key.setting));
    const store = trustStoreStub(own);
    let head = CHAIN_GENESIS;
    for (const [at, nonce] of NONCES.entries()) {
      await store.verifyLeaseAndAdvanceChain({ peerFp: PEER, certFp: CERT_FP, nonce, signedTs: 1_000 + at, nowMs: 2_000 + at });
      head = await chainStep(head, CERT_FP, nonce, 1_000 + at);
    }
    const asked = await askedNow(`/interlace/peers/${PEER}`);

    const res = await new DisclosureRoute(GOLDEN_POLICY).handle(asked.request, own);

    expect(res.status).toBe(200);
    const lines = await linesOf(res);
    expect(lines.map((line) => line.type)).toEqual(["header", "lease_counter"]);
    expect(lines[1]).toEqual({ type: "lease_counter", seq: 3, last_chain_hash: head, last_cert_fp: CERT_FP, updated_at: 2_002 });
    // The asker's chain took the step, from its own genesis.
    const askerCertFp = hexEncode(await sha256(base64UrlDecode(CERT_ADMIN_B64)));
    expect(await store.getLeaseCounter(ASKER)).toMatchObject({
      seq:             1,
      last_chain_hash: await chainStep(CHAIN_GENESIS, askerCertFp, asked.nonceB64, asked.tsMs),
      last_cert_fp:    askerCertFp,
    });
  });

  it("a page a peer asks for under its own lease counts the request that asked for it, under the page's receipt", async () => {
    _resetCache();
    const own = withTrustStoreOfItsOwn(receiptEnv(key.setting));
    const gated = new DisclosureRoute(GOLDEN_POLICY);
    const certFp = hexEncode(await sha256(base64UrlDecode(CERT_ADMIN_B64)));
    const master = base64Encode(base64Decode(MASTER_PUBKEY_B64_STD));
    // The peer has no row of any kind before it asks: the lease check writes
    // its counter's first row, and the page carries it.
    expect(await trustStoreStub(own).peerHasChain(ASKER)).toBe(false);

    const before = Date.now();
    const first = await askedNow(`/interlace/peers/${ASKER}`);
    const res = await gated.handle(first.request, own);
    const after = Date.now();

    expect(res.status).toBe(200);
    const receipt = await verifiedReceipt(res, key);
    const body = new Uint8Array(await res.arrayBuffer());
    // The receipt commits to the bytes that carry the counter (RECEIPTS.md §2.1).
    expect(receipt.bodyHash).toEqual(await sha256(body));
    const lines = new TextDecoder().decode(body).trim().split("\n").map((line) => JSON.parse(line) as Line);
    const head = await chainStep(CHAIN_GENESIS, certFp, first.nonceB64, first.tsMs);
    expect(lines).toEqual([
      { type: "header", version: "v1", peer_fingerprint: ASKER, master_public_key: master },
      { type: "lease_counter", seq: 1, last_chain_hash: head, last_cert_fp: certFp, updated_at: expect.any(Number) },
    ]);
    // `updated_at` is the gateway's clock when it verified the request.
    expect(lines[1]!.updated_at).toBeGreaterThanOrEqual(before);
    expect(lines[1]!.updated_at).toBeLessThanOrEqual(after);

    const second = await askedNow(`/interlace/peers/${ASKER}`);
    const next = await linesOf(await gated.handle(second.request, own));

    expect(next[1]).toMatchObject({
      type:            "lease_counter",
      seq:             2,
      last_chain_hash: await chainStep(head, certFp, second.nonceB64, second.tsMs),
      last_cert_fp:    certFp,
    });
  });
});

describe("DisclosureRoute — the request each row's signature covers", () => {
  const route = new DisclosureRoute(GOLDEN_POLICY, () => MASTER_PUBKEY);
  const utf8 = (text: string) => new TextEncoder().encode(text);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** `bytes`, held by the cluster's blob store as the orchestrator puts a request there, by their digest. */
  async function held(bytes: Uint8Array): Promise<Digest> {
    return blobStoreStub(env).put(bytes);
  }

  /** One attestation row a request, in order, each naming the row before it. */
  async function chainOf(gateway: typeof env, requests: ReadonlyArray<Digest | null>): Promise<void> {
    let prev: string | null = null;
    for (const [at, requestHash] of requests.entries()) {
      const contentHash = (at + 1).toString(16).padStart(64, "0");
      const written = await trustStoreStub(gateway).applyAttestation(baseAttestation({ contentHash, prevSelfRef: prev, requestHash }));
      expect(written.ok, `row ${at + 1} is written`).toBe(true);
      prev = contentHash;
    }
  }

  /** Each attestation record's seq and how many request bytes it carries, null where it carries none. */
  function carried(lines: readonly Line[]): Array<[unknown, number | null]> {
    return lines
      .filter((line) => line.type === "attestation")
      .map((line) => [line.seq, typeof line.request_b64 === "string" ? base64Decode(line.request_b64).length : null]);
  }

  /** The lines the route logged, read from the console's calls as `logEvent` writes them: one JSON object a call. */
  function routeLogs(spy: { mock: { calls: ReadonlyArray<ReadonlyArray<unknown>> } }): Line[] {
    return spy.mock.calls
      .flatMap(([line]) => (typeof line === "string" && line.startsWith("{") ? [JSON.parse(line) as Line] : []))
      .filter((event) => event.target === "disclosure");
  }

  it("an attestation record carries the request its row names: the bytes the store holds under that digest", async () => {
    const own = withTrustStoreOfItsOwn(makeEnv());
    // Canonical request bytes end with the body as it was sent, which need
    // not be text (interlace-spec 0.1.0 §3.2).
    const request = Uint8Array.from([...utf8("POST\nhttp://x/mcp\n1700000100000\nAAAAAAAAAAAAAAAAAAAAAA\n"), 0x00, 0xff, 0xfe, 0x80]);
    const digest = await held(request);
    await chainOf(own, [digest]);

    const res = await route.handle(makeReq(`/interlace/peers/${PEER}`), own);

    expect(res.status).toBe(200);
    const [, record] = await linesOf(res);
    expect(record).toEqual({
      type:          "attestation",
      seq:           1,
      prev_self_ref: null,
      prev_peer_ref: null,
      content_hash:  "1".padStart(64, "0"),
      content_type:  "bead/v1",
      scope:         "tool:bead_create:/r/foo",
      cert_b64:      "yv4=",
      sig_b64:       "ur4=",
      created_at:    1_000,
      request_hash:  digest,
      request_b64:   base64Encode(request),
    });
    expect(Object.keys(record!)).toEqual([
      "type", "seq", "prev_self_ref", "prev_peer_ref", "content_hash", "content_type", "scope",
      "cert_b64", "sig_b64", "created_at", "request_hash", "request_b64",
    ]);
    // The digest is the SHA-256 of the bytes the record carries, so a reader
    // checks the pair with no key.
    const carriedBytes = base64Decode(record!.request_b64 as string);
    expect(Array.from(carriedBytes)).toEqual(Array.from(request));
    expect(hexEncode(await sha256(carriedBytes))).toBe(digest);
  });

  it("a row written before requests were kept carries null for its request and its digest, and nothing is logged of it", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const own = withTrustStoreOfItsOwn(makeEnv());
    await chainOf(own, [null]);

    const [, record] = await linesOf(await route.handle(makeReq(`/interlace/peers/${PEER}`), own));

    expect(record).toMatchObject({ type: "attestation", seq: 1, request_hash: null, request_b64: null });
    expect(routeLogs(warned)).toEqual([]);
  });

  it("a row whose request the store does not hold carries its digest and no request, and one log line names the row", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const own = withTrustStoreOfItsOwn(makeEnv());
    const present = await held(utf8("a request the store holds"));
    // The digest of bytes no store was given: they are made here.
    const absent = asDigest(hexEncode(await sha256(crypto.getRandomValues(new Uint8Array(32)))));
    await chainOf(own, [present, absent, present]);

    const lines = await linesOf(await route.handle(makeReq(`/interlace/peers/${PEER}`), own));

    expect(lines.slice(1).map((line) => [line.seq, line.request_hash, line.request_b64])).toEqual([
      [1, present, base64Encode(utf8("a request the store holds"))],
      [2, absent, null],
      [3, present, base64Encode(utf8("a request the store holds"))],
    ]);
    expect(routeLogs(warned)).toEqual([{
      target: "disclosure", op: "signed_request", outcome: "request_not_held",
      peer_fp: PEER, seq: 2, request_hash: absent,
    }]);
  });

  it("a pending record names the request the row its retry writes will name, and carries no request", async () => {
    const own = withTrustStoreOfItsOwn(makeEnv());
    const digest = await held(utf8("a request a pending attestation names"));
    await holdPending(trustStoreStub(own), pendingWrite({ contentHash: HASH_A, requestHash: digest, nowMs: 1_000 }));
    await holdPending(trustStoreStub(own), pendingWrite({ contentHash: HASH_B, requestHash: null, nowMs: 2_000 }));

    const lines = await linesOf(await route.handle(makeReq(`/interlace/peers/${PEER}`), own));

    expect(lines.slice(1)).toEqual([
      {
        type: "pending", content_hash: HASH_A, scope: "tool:bead_create:/r/foo", attempts: 0,
        next_retry_at: 31_000, exhausted: false, created_at: 1_000, last_attempt_at: null, request_hash: digest,
      },
      {
        type: "pending", content_hash: HASH_B, scope: "tool:bead_create:/r/foo", attempts: 0,
        next_retry_at: 32_000, exhausted: false, created_at: 2_000, last_attempt_at: null, request_hash: null,
      },
    ]);
    expect(Object.keys(lines[1]!)).toEqual([
      "type", "content_hash", "scope", "attempts", "next_retry_at", "exhausted", "created_at", "last_attempt_at", "request_hash",
    ]);
  });

  it("the bounds are the ones DISCLOSURE.md §4 states: 4 MiB of requests, and 100 records", () => {
    expect(MAX_PAGE_REQUEST_BYTES).toBe(4_194_304);
    expect(DEFAULT_PAGE_SIZE).toBe(100);
  });

  it("a page carries requests up to the bound, a row with none adding none, and the first row left out starts the next page", async () => {
    const own = withTrustStoreOfItsOwn(makeEnv());
    const half = MAX_PAGE_REQUEST_BYTES / 2;
    const small = utf8("a small request");
    const [first, second, last] = [
      await held(new Uint8Array(half).fill(1)),
      await held(new Uint8Array(half).fill(2)),
      await held(small),
    ];
    // Rows 1 to 4 carry the bound exactly. Row 5's request would pass it.
    await chainOf(own, [first, null, second, null, last]);

    const page = await linesOf(await route.handle(makeReq(`/interlace/peers/${PEER}`), own));

    expect(carried(page)).toEqual([[1, half], [2, null], [3, half], [4, null]]);
    expect(base64Decode(page[1]!.request_b64 as string).every((byte) => byte === 1)).toBe(true);
    expect(base64Decode(page[3]!.request_b64 as string).every((byte) => byte === 2)).toBe(true);
    const cursor = page[0]!.next_cursor;
    expect(typeof cursor).toBe("string");

    const next = await linesOf(await route.handle(
      makeReq(`/interlace/peers/${PEER}?since=${encodeURIComponent(cursor as string)}`),
      own,
    ));

    expect(carried(next)).toEqual([[5, small.length]]);
    expect(next[0]!.next_cursor).toBeUndefined();
  });

  it("a row whose request would take a page one byte past the bound starts the next, and a page's first record is carried whatever its size", async () => {
    const own = withTrustStoreOfItsOwn(makeEnv());
    const half = MAX_PAGE_REQUEST_BYTES / 2;
    const small = utf8("a small request");
    await chainOf(own, [
      await held(new Uint8Array(half).fill(1)),
      await held(new Uint8Array(half + 1).fill(3)),
      await held(new Uint8Array(MAX_PAGE_REQUEST_BYTES + 1).fill(4)),
      await held(small),
    ]);

    // Every page moves forward: each cursor names the first row its page left out.
    const pages: Array<Array<[unknown, number | null]>> = [];
    let path = `/interlace/peers/${PEER}`;
    for (let asked = 0; asked < 6; asked++) {
      const lines = await linesOf(await route.handle(makeReq(path), own));
      pages.push(carried(lines));
      const cursor = lines[0]!.next_cursor;
      if (typeof cursor !== "string") break;
      path = `/interlace/peers/${PEER}?since=${encodeURIComponent(cursor)}`;
    }

    expect(pages).toEqual([
      [[1, half]],
      [[2, half + 1]],
      [[3, MAX_PAGE_REQUEST_BYTES + 1]],
      [[4, small.length]],
    ]);
  });

  it("a page reads its rows' requests in one call of the store, in seq order under the bound, and a page of no attestation record reads none", async () => {
    const calls: Array<{ entries: Array<Digest | null>; maxBytes: number }> = [];
    const counting = {
      idFromName: (name: string) => env.BLOB_STORE.idFromName(name),
      get: () => ({
        getWithin: async (entries: ReadonlyArray<Digest | null>, maxBytes: number) => {
          calls.push({ entries: [...entries], maxBytes });
          return blobStoreStub(env).getWithin(entries, maxBytes);
        },
      }),
    } as unknown as typeof env.BLOB_STORE;
    const own = withTrustStoreOfItsOwn(makeEnv({ BLOB_STORE: counting }));
    const [one, two] = [await held(utf8("the first request")), await held(utf8("the second request"))];
    await chainOf(own, [one, null, two]);

    const lines = await linesOf(await route.handle(makeReq(`/interlace/peers/${PEER}`), own));

    expect(carried(lines)).toEqual([[1, 17], [2, null], [3, 18]]);
    expect(calls).toEqual([{ entries: [one, null, two], maxBytes: MAX_PAGE_REQUEST_BYTES }]);

    // A peer whose only row is its counter: the page holds no attestation record.
    const counterOnly = withTrustStoreOfItsOwn(makeEnv({ BLOB_STORE: counting }));
    await trustStoreStub(counterOnly).verifyLeaseAndAdvanceChain({
      peerFp: PEER, certFp: "5c".repeat(32), nonce: "AAAAAAAAAAAAAAAAAAAAAQ", signedTs: 1_000, nowMs: 2_000,
    });
    calls.length = 0;

    const res = await route.handle(makeReq(`/interlace/peers/${PEER}`), counterOnly);

    expect(res.status).toBe(200);
    expect((await linesOf(res)).map((line) => line.type)).toEqual(["header", "lease_counter"]);
    expect(calls).toEqual([]);
  });
});
