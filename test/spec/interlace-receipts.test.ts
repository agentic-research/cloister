/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env, runInDurableObject, createExecutionContext } from "cloudflare:test";
import { originsDigest } from "../../src/wire/origin.ts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { McpEdgeRoute } from "../../src/routes/mcp.ts";
import type { Env, McpTool } from "../../src/types.ts";
import { valueResult, type ToolBackend } from "../../src/backends.ts";
import { MASTER_PUBKEY_B64_STD } from "../wire/fixtures/cert-chain.ts";
import { CERT_ADMIN_B64, signedMcpRequest, signedRequest, GOLDEN_POLICY } from "../helpers/signed-request.ts";
import { _resetCache } from "../../src/storage/ca-bundle-cache.ts";
import { bundleCanonical } from "../../src/storage/bundle-canonical.ts";
import {
  INTERLACE_RECEIPT_HEADER,
  buildHeadersCommittedBytes,
  decodeReceiptHeader,
  encodeCommitment,
  encodeReceiptEnvelope,
  makeReceiptSignerFromKeypair,
  sha256,
  verifyEd25519,
} from "../../src/wire/receipts.ts";
import { verifyReceiptPLive, verifyReceiptVArchival } from "../../src/wire/receipt-verify.ts";
import { canonicalRequestBytes } from "../../src/wire/lease-envelope.ts";
import { withTrustStoreOfItsOwn } from "../helpers/trust-store.ts";
import { servedReceiptKey } from "../helpers/receipt-key.ts";

// Same RFC 8032 vec1 keypair as receipts.test.ts.
const SEED = new Uint8Array([
  0x9d, 0x61, 0xb1, 0x9d, 0xef, 0xfd, 0x5a, 0x60,
  0xba, 0x84, 0x4a, 0xf4, 0x92, 0xec, 0x2c, 0xc4,
  0x44, 0x49, 0xc5, 0x69, 0x7b, 0x32, 0x69, 0x19,
  0x70, 0x3b, 0xac, 0x03, 0x1c, 0xae, 0x7f, 0x60,
]);
const PUB = new Uint8Array([
  0xd7, 0x5a, 0x98, 0x01, 0x82, 0xb1, 0x0a, 0xb7,
  0xd5, 0x4b, 0xfe, 0xd3, 0xc9, 0x64, 0x07, 0x3a,
  0x0e, 0xe1, 0x72, 0xf3, 0xda, 0xa6, 0x23, 0x25,
  0xaf, 0x02, 0x1a, 0x68, 0xf7, 0x07, 0x51, 0x1a,
]);
const KEYPAIR = new Uint8Array(64);
KEYPAIR.set(SEED, 0);
KEYPAIR.set(PUB, 32);
const KEYPAIR_B64STD = btoa(String.fromCharCode(...KEYPAIR));

beforeEach(async () => {
  _resetCache();
  const stub = env.TRUST_STORE.get(env.TRUST_STORE.idFromName("cluster"));
  await runInDurableObject(stub, async (_inst, state) => {
    state.storage.sql.exec("DELETE FROM seen_nonces");
    state.storage.sql.exec("DELETE FROM peer_lease_counters");
  });
});

async function makeRootKey(): Promise<{ privateKey: CryptoKey; publicKeyB64: string }> {
  const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const raw = (await crypto.subtle.exportKey("raw", kp.publicKey)) as ArrayBuffer;
  const bytes = new Uint8Array(raw);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return { privateKey: kp.privateKey, publicKeyB64: btoa(bin) };
}

async function makeBundleResponder(root: CryptoKey) {
  const base = {
    epoch: 7, seqno: 1,
    keys: { active: MASTER_PUBKEY_B64_STD },
    keyId: "active",
    // Issued at the clock, as notme issues one when it is asked: the gateway
    // serves no bundle issued more than BUNDLE_MAX_AGE_MS before its clock.
    issuedAt: Math.floor(Date.now() / 1000),
  };
  const sig = new Uint8Array(
    (await crypto.subtle.sign("Ed25519", root, bundleCanonical({ ...base, signature: "" }) as BufferSource)) as ArrayBuffer,
  );
  let bin = "";
  for (let i = 0; i < sig.length; i++) bin += String.fromCharCode(sig[i]!);
  return { ...base, signature: btoa(bin) };
}

function envWith(over: Partial<Env>, notmeResponder?: (req: Request) => Promise<Response>): Env {
  return Object.assign({}, env, {
    NOTME: notmeResponder ? { fetch: notmeResponder } as unknown as Env["NOTME"] : env.NOTME,
    ...over,
  }) as Env;
}

const NOOP_BACKEND: ToolBackend = {
  handles: () => false,
  tools(): McpTool[] { return []; },
  async invoke() { return valueResult({}); },
};

describe("integration: receipt emission on POST /mcp", () => {
  it("emits valid Interlace-Receipt on a 200 authenticated response", async () => {
    const { privateKey: rootKey, publicKeyB64 } = await makeRootKey();
    const bundle = await makeBundleResponder(rootKey);
    const responder = async (req: Request) => {
      if (new URL(req.url).pathname === "/internal/ca-bundle") {
        return new Response(JSON.stringify(bundle), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };
    const testEnv = envWith({
      INTERLACE_ROOT_PUBKEY: publicKeyB64,
      RECEIPT_SIGNING_KEY:   KEYPAIR_B64STD,
      RECEIPT_EPOCH:         "1",
    }, responder);

    const route = new McpEdgeRoute([NOOP_BACKEND], GOLDEN_POLICY);
    const { request, body, nowMs } = await signedMcpRequest({
      method: "tools/call",
      params: { name: "bead_create", arguments: { repo: "/repos/foo", title: "receipted" } },
      url: "https://example.com/mcp",
      tsMs: Date.now(),
    });
    void nowMs;
    void body;
    const resp = await route.handle(request, testEnv, createExecutionContext());
    expect(resp.status).toBe(200);

    const headerValue = resp.headers.get(INTERLACE_RECEIPT_HEADER);
    expect(headerValue).not.toBeNull();
    const decoded = decodeReceiptHeader(headerValue!);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;

    // Signature must verify under the configured receipt-signing pubkey.
    const canon = encodeCommitment(decoded.value.commitment);
    expect(await verifyEd25519(PUB, decoded.value.signature, canon)).toBe(true);

    // Status committed must be 200.
    expect(decoded.value.commitment.status).toBe(200);
    // Epoch committed must match env binding.
    expect(decoded.value.commitment.epoch).toBe(1);
    // The key a peer finds at that epoch, in the CA bundle the gateway
    // serves, is the key that signed it (RECEIPTS.md §2.2.1 step 8).
    expect(await servedReceiptKey(testEnv, decoded.value.commitment.epoch)).toEqual(PUB);
  });

  // A notification the gate admits is accepted with 202 and no body, and its
  // receipt is over that answer: the status and the empty body (RECEIPTS.md
  // §2.1, §2.6). A notification's scope names no method the gateway serves,
  // so the request is signed with a certificate whose scope is "*".
  it("signs a receipt over the 202 and the empty body of a notification the gate admits", async () => {
    const { privateKey: rootKey, publicKeyB64 } = await makeRootKey();
    const bundle = await makeBundleResponder(rootKey);
    const responder = async (req: Request) => {
      if (new URL(req.url).pathname === "/internal/ca-bundle") {
        return new Response(JSON.stringify(bundle), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };
    const testEnv = envWith({
      INTERLACE_ROOT_PUBKEY: publicKeyB64,
      RECEIPT_SIGNING_KEY:   KEYPAIR_B64STD,
      RECEIPT_EPOCH:         "1",
    }, responder);
    const route = new McpEdgeRoute([NOOP_BACKEND], GOLDEN_POLICY);
    const { request } = await signedRequest({
      body:    new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 3 } })),
      url:     "https://example.com/mcp",
      tsMs:    Date.now(),
      certB64: CERT_ADMIN_B64,
    });
    const resp = await route.handle(request, testEnv, createExecutionContext());
    expect(resp.status).toBe(202);
    expect(await resp.text()).toBe("");

    const headerValue = resp.headers.get(INTERLACE_RECEIPT_HEADER);
    expect(headerValue).not.toBeNull();
    const decoded = decodeReceiptHeader(headerValue!);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(await verifyEd25519(PUB, decoded.value.signature, encodeCommitment(decoded.value.commitment))).toBe(true);
    expect(decoded.value.commitment.status).toBe(202);
    expect(decoded.value.commitment.bodyHash).toEqual(await sha256(new Uint8Array(0)));
  });

  it("does NOT emit a receipt when RECEIPT_SIGNING_KEY is unset (Phase 1 mode)", async () => {
    const { privateKey: rootKey, publicKeyB64 } = await makeRootKey();
    const bundle = await makeBundleResponder(rootKey);
    const responder = async (req: Request) => {
      if (new URL(req.url).pathname === "/internal/ca-bundle") {
        return new Response(JSON.stringify(bundle), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };
    const testEnv = envWith({
      INTERLACE_ROOT_PUBKEY: publicKeyB64,
      // RECEIPT_SIGNING_KEY intentionally unset.
    }, responder);

    const route = new McpEdgeRoute([NOOP_BACKEND], GOLDEN_POLICY);
    const { request } = await signedMcpRequest({
      method: "tools/call",
      params: { name: "bead_create", arguments: { repo: "/repos/foo", title: "receipted" } },
      url: "https://example.com/mcp",
      tsMs: Date.now(),
    });
    const resp = await route.handle(request, testEnv, createExecutionContext());
    expect(resp.status).toBe(200);
    expect(resp.headers.get(INTERLACE_RECEIPT_HEADER)).toBeNull();
  });

  // workerd binds null to a value the gateway's host declares and its process
  // lacks (ADR-0090 §5). Each binding reads it as unset, and so it reads the
  // empty text, which wrangler.toml's [vars] declares.
  it("does NOT emit a receipt when RECEIPT_SIGNING_KEY is null or empty, as when it is unset, and logs no failure (ADR-0090 §5)", async () => {
    const { privateKey: rootKey, publicKeyB64 } = await makeRootKey();
    const bundle = await makeBundleResponder(rootKey);
    const responder = async (req: Request) => {
      if (new URL(req.url).pathname === "/internal/ca-bundle") {
        return new Response(JSON.stringify(bundle), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };
    for (const value of [null, ""]) {
      const testEnv = envWith({ INTERLACE_ROOT_PUBKEY: publicKeyB64, RECEIPT_SIGNING_KEY: value }, responder);
      const route = new McpEdgeRoute([NOOP_BACKEND], GOLDEN_POLICY);
      const { request } = await signedMcpRequest({
        method: "tools/call",
        params: { name: "bead_create", arguments: { repo: "/repos/foo", title: "receipted" } },
        url: "https://example.com/mcp",
        tsMs: Date.now(),
      });
      // Restoring a spy clears its calls, so they are read before it is restored.
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      let resp: Response;
      let lines: string[];
      try {
        resp = await route.handle(request, testEnv, createExecutionContext());
      } finally {
        lines = warn.mock.calls.map(([line]) => String(line));
        warn.mockRestore();
      }
      expect(resp.status, String(value)).toBe(200);
      expect(resp.headers.get(INTERLACE_RECEIPT_HEADER), String(value)).toBeNull();
      const failures = lines
        .map((line) => JSON.parse(line) as { target: string; op: string })
        .filter((event) => event.target === "mcp_edge" && event.op === "attach_receipt");
      expect(failures, String(value)).toEqual([]);
    }
  });

  it("commits the epoch RECEIPT_EPOCH writes, and epoch 1 when it is unset, empty or null (ADR-0090 §5)", async () => {
    const { privateKey: rootKey, publicKeyB64 } = await makeRootKey();
    const bundle = await makeBundleResponder(rootKey);
    const responder = async (req: Request) => {
      if (new URL(req.url).pathname === "/internal/ca-bundle") {
        return new Response(JSON.stringify(bundle), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };
    const cases: Array<[string | null | undefined, number]> = [
      ["0", 0],
      ["7", 7],
      [String(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER],
      [undefined, 1],
      ["", 1],
      [null, 1],
    ];
    for (const [value, expected] of cases) {
      // Each case is a gateway of its own, set to its epoch: the gateway records
      // its key at the epoch before it signs, and refuses an epoch older than
      // one it has recorded (ADR-0007, amended 2026-12-24).
      const testEnv = withTrustStoreOfItsOwn(envWith({
        INTERLACE_ROOT_PUBKEY: publicKeyB64,
        RECEIPT_SIGNING_KEY:   KEYPAIR_B64STD,
        RECEIPT_EPOCH:         value,
      }, responder));
      if (value === undefined) delete testEnv.RECEIPT_EPOCH;
      const route = new McpEdgeRoute([NOOP_BACKEND], GOLDEN_POLICY);
      const { request } = await signedMcpRequest({
        method: "tools/call",
        params: { name: "bead_create", arguments: { repo: "/repos/foo", title: "receipted" } },
        url: "https://example.com/mcp",
        tsMs: Date.now(),
      });
      const resp = await route.handle(request, testEnv, createExecutionContext());
      expect(resp.status, String(value)).toBe(200);
      const decoded = decodeReceiptHeader(resp.headers.get(INTERLACE_RECEIPT_HEADER)!);
      expect(decoded.ok, String(value)).toBe(true);
      if (!decoded.ok) return;
      expect(decoded.value.commitment.epoch, String(value)).toBe(expected);
    }
  });

  it("carries the fingerprint RECEIPT_ACTOR_FP pins, and the signer's derived one when it is unset, empty or null (ADR-0090 §5)", async () => {
    const { privateKey: rootKey, publicKeyB64 } = await makeRootKey();
    const bundle = await makeBundleResponder(rootKey);
    const responder = async (req: Request) => {
      if (new URL(req.url).pathname === "/internal/ca-bundle") {
        return new Response(JSON.stringify(bundle), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };
    const derived = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", PUB as BufferSource)));
    const cases: Array<[string | null | undefined, number[]]> = [
      ["ab".repeat(32), Array(32).fill(0xab)],
      ["AB".repeat(32), Array(32).fill(0xab)],
      [undefined, derived],
      ["", derived],
      [null, derived],
    ];
    for (const [value, expected] of cases) {
      const testEnv = envWith({
        INTERLACE_ROOT_PUBKEY: publicKeyB64,
        RECEIPT_SIGNING_KEY:   KEYPAIR_B64STD,
        RECEIPT_ACTOR_FP:      value,
      }, responder);
      if (value === undefined) delete testEnv.RECEIPT_ACTOR_FP;
      const route = new McpEdgeRoute([NOOP_BACKEND], GOLDEN_POLICY);
      const { request } = await signedMcpRequest({
        method: "tools/call",
        params: { name: "bead_create", arguments: { repo: "/repos/foo", title: "receipted" } },
        url: "https://example.com/mcp",
        tsMs: Date.now(),
      });
      const resp = await route.handle(request, testEnv, createExecutionContext());
      expect(resp.status, String(value)).toBe(200);
      const decoded = decodeReceiptHeader(resp.headers.get(INTERLACE_RECEIPT_HEADER)!);
      expect(decoded.ok, String(value)).toBe(true);
      if (!decoded.ok) return;
      expect(Array.from(decoded.value.commitment.actorFp), String(value)).toEqual(expected);
    }
  });

  it("attaches no receipt when a receipt setting is set and malformed, and logs which setting, never its value", async () => {
    const { privateKey: rootKey, publicKeyB64 } = await makeRootKey();
    const bundle = await makeBundleResponder(rootKey);
    const responder = async (req: Request) => {
      if (new URL(req.url).pathname === "/internal/ca-bundle") {
        return new Response(JSON.stringify(bundle), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };
    const base64Of = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
    const seedTwice = new Uint8Array(64);
    seedTwice.set(SEED, 0);
    seedTwice.set(SEED, 32);
    const notBase64 = "RECEIPT_SIGNING_KEY is set but is not base64";
    const notKeypair = "RECEIPT_SIGNING_KEY is set but is not an Ed25519 keypair";
    const notEpoch = "RECEIPT_EPOCH is set but is not a whole number written in decimal digits";
    const cases: Array<[keyof Env & `RECEIPT_${string}`, string, string]> = [
      ["RECEIPT_SIGNING_KEY", "*not-base64*", notBase64],
      ["RECEIPT_SIGNING_KEY", base64Of(KEYPAIR.slice(0, 63)), notKeypair],
      ["RECEIPT_SIGNING_KEY", base64Of(new Uint8Array([...KEYPAIR, 0])), notKeypair],
      ["RECEIPT_SIGNING_KEY", base64Of(SEED), notKeypair],
      ["RECEIPT_SIGNING_KEY", base64Of(seedTwice), notKeypair],
      ["RECEIPT_ACTOR_FP", "ab".repeat(31), "RECEIPT_ACTOR_FP is set but is 62 characters long"],
      ["RECEIPT_ACTOR_FP", `sha256:${"ab".repeat(32)}`, "RECEIPT_ACTOR_FP is set but is 71 characters long"],
      ["RECEIPT_ACTOR_FP", "zz".repeat(32), "RECEIPT_ACTOR_FP is set but is not 64 hex digits"],
      ["RECEIPT_EPOCH", "-1", notEpoch],
      ["RECEIPT_EPOCH", "+1", notEpoch],
      ["RECEIPT_EPOCH", "01", notEpoch],
      ["RECEIPT_EPOCH", "1.0", notEpoch],
      ["RECEIPT_EPOCH", "1e3", notEpoch],
      ["RECEIPT_EPOCH", " 1", notEpoch],
      ["RECEIPT_EPOCH", "0x10", notEpoch],
      ["RECEIPT_EPOCH", "1x", notEpoch],
      ["RECEIPT_EPOCH", String(Number.MAX_SAFE_INTEGER + 1), notEpoch],
    ];
    for (const [name, value, message] of cases) {
      const testEnv = envWith({
        INTERLACE_ROOT_PUBKEY: publicKeyB64,
        RECEIPT_SIGNING_KEY:   KEYPAIR_B64STD,
        [name]:                value,
      }, responder);
      const route = new McpEdgeRoute([NOOP_BACKEND], GOLDEN_POLICY);
      const { request } = await signedMcpRequest({
        method: "tools/call",
        params: { name: "bead_create", arguments: { repo: "/repos/foo", title: "receipted" } },
        url: "https://example.com/mcp",
        tsMs: Date.now(),
      });
      // Restoring a spy clears its calls, so they are read before it is restored.
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      let resp: Response;
      let lines: string[];
      try {
        resp = await route.handle(request, testEnv, createExecutionContext());
      } finally {
        lines = warn.mock.calls.map(([line]) => String(line));
        warn.mockRestore();
      }
      expect(resp.status, `${name}=${value}`).toBe(200);
      expect(resp.headers.get(INTERLACE_RECEIPT_HEADER), `${name}=${value}`).toBeNull();
      const failures = lines
        .map((line) => JSON.parse(line) as { target: string; op: string; outcome: string; err?: { type: string; message: string } })
        .filter((event) => event.target === "mcp_edge" && event.op === "attach_receipt" && event.outcome === "failed");
      expect(failures, `${name}=${value}`).toHaveLength(1);
      expect(failures[0]!.err?.type, `${name}=${value}`).toBe("ReceiptConfigError");
      expect(failures[0]!.err?.message, `${name}=${value}`).toContain(message);
      for (const line of lines) {
        expect(line.includes(value), `${name}=${value}`).toBe(false);
        expect(line.includes(KEYPAIR_B64STD), `${name}=${value}`).toBe(false);
      }
    }
  });

  // A signature can fail after attachReceipt has read the body it signs: a
  // delegated signer that refuses the commitment does. The edge answers
  // without a receipt then, and logs why, as it does for any failure to attach
  // one, and the answer it writes is the whole answer.
  it("answers whole, with no receipt, when a receipt cannot be signed after its body is read, and logs why", async () => {
    const { privateKey: rootKey, publicKeyB64 } = await makeRootKey();
    const bundle = await makeBundleResponder(rootKey);
    const responder = async (req: Request) => {
      if (new URL(req.url).pathname === "/internal/ca-bundle") {
        return new Response(JSON.stringify(bundle), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };
    const signs: Uint8Array[] = [];
    const refusing = {
      async receiptFacts() { return { actorFp: new Uint8Array(32).fill(7), epoch: 1 }; },
      async signReceipt(commitment: Uint8Array) {
        signs.push(commitment);
        return { ok: false as const, code: "COMMITMENT_REFUSED", message: "refused by the test" };
      },
    };
    const testEnv = envWith({
      INTERLACE_ROOT_PUBKEY: publicKeyB64,
      NOTME_RECEIPTS:        refusing as unknown as Env["NOTME_RECEIPTS"],
    }, responder);
    const route = new McpEdgeRoute([NOOP_BACKEND], GOLDEN_POLICY);
    const { request } = await signedMcpRequest({
      method:  "tools/list",
      params:  {},
      url:     "https://example.com/mcp",
      tsMs:    Date.now(),
      certB64: CERT_ADMIN_B64,
    });
    // Restoring a spy clears its calls, so they are read before it is restored.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let resp: Response;
    let lines: string[];
    try {
      resp = await route.handle(request, testEnv, createExecutionContext());
    } finally {
      lines = warn.mock.calls.map(([line]) => String(line));
      warn.mockRestore();
    }
    // The signer was asked, so the body had been read when signing failed.
    expect(signs).toHaveLength(1);
    expect(resp.status).toBe(200);
    expect(resp.headers.get(INTERLACE_RECEIPT_HEADER)).toBeNull();
    expect(resp.bodyUsed).toBe(false);
    expect(await resp.json()).toEqual({ jsonrpc: "2.0", id: 1, result: { tools: [] } });
    const failures = lines
      .map((line) => JSON.parse(line) as { target: string; op: string; outcome: string; err?: { type: string; message: string } })
      .filter((event) => event.target === "mcp_edge" && event.op === "attach_receipt" && event.outcome === "failed");
    expect(failures).toHaveLength(1);
    expect(failures[0]!.err?.type).toBe("DelegatedReceiptSignError");
    expect(failures[0]!.err?.message).toContain("COMMITMENT_REFUSED");
  });

  it("does NOT emit a receipt on a 401 lease-rejection response", async () => {
    const { publicKeyB64 } = await makeRootKey();
    // NOTME returns nothing useful — but the route should still 401
    // because the cert won't be in the root key's chain.
    const responder = async () => new Response("err", { status: 500 });
    const testEnv = envWith({
      INTERLACE_ROOT_PUBKEY: publicKeyB64,
      RECEIPT_SIGNING_KEY:   KEYPAIR_B64STD,
    }, responder);

    const route = new McpEdgeRoute([NOOP_BACKEND], GOLDEN_POLICY);
    const { request } = await signedMcpRequest({ method: "ping", url: "https://example.com/mcp", tsMs: Date.now() });
    const resp = await route.handle(request, testEnv, createExecutionContext());
    // Either a 401 or 503; both are <200 so no receipt.
    expect(resp.status).toBeGreaterThanOrEqual(400);
    expect(resp.headers.get(INTERLACE_RECEIPT_HEADER)).toBeNull();
  });

  it("full P-live verify against the emitted receipt", async () => {
    const { privateKey: rootKey, publicKeyB64 } = await makeRootKey();
    const bundle = await makeBundleResponder(rootKey);
    const responder = async (req: Request) => {
      if (new URL(req.url).pathname === "/internal/ca-bundle") {
        return new Response(JSON.stringify(bundle), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };
    const testEnv = envWith({
      INTERLACE_ROOT_PUBKEY: publicKeyB64,
      RECEIPT_SIGNING_KEY:   KEYPAIR_B64STD,
      RECEIPT_EPOCH:         "1",
    }, responder);

    // P signs 5 s before the gateway's clock reads the request, inside the
    // lease's skew bound. The receipt's request_hash is over the bytes P
    // signed (RECEIPTS.md §5), so P verifies it from its own request,
    // whatever the gateway's clock read.
    const route = new McpEdgeRoute([NOOP_BACKEND], GOLDEN_POLICY);
    const { request } = await signedMcpRequest({
      method: "tools/call",
      params: { name: "bead_create", arguments: { repo: "/repos/foo", title: "receipted" } },
      url: "https://example.com/mcp",
      tsMs: Date.now() - 5_000,
    });

    // P's copy of what it sent: the body, and the lease headers as it wrote them.
    const reqBody = await request.clone().text();
    const tsText = request.headers.get("x-signet-ts")!;
    const nonceB64u = request.headers.get("x-signet-nonce")!;

    // Run the actual route to get the receipt.
    const resp = await route.handle(request, testEnv, createExecutionContext());
    expect(resp.status).toBe(200);
    const respClone = resp.clone();
    const respBody = new Uint8Array(await respClone.arrayBuffer());
    const headerValue = resp.headers.get(INTERLACE_RECEIPT_HEADER)!;

    // Derive expected actor_fp = SHA-256(pubkey).
    const actorFp = new Uint8Array(await crypto.subtle.digest("SHA-256", PUB as BufferSource));

    // P's request_canon: the bytes it signed (interlace-spec 0.1.0 §3.2).
    const requestCanon = new TextEncoder().encode(
      `POST\n${request.url}\n${tsText}\n${nonceB64u}\n${reqBody}`,
    );

    const v = await verifyReceiptPLive({
      headerValue,
      expectedActorFp: actorFp,
      currentEpoch:    1,
      resolvePubkey:   () => PUB,
      requestCanon,
      responseBody:    respBody,
      responseHeaders: resp.headers,
      responseStatus:  resp.status,
      nowMs:           Date.now(),
    });
    // Include reason in the assertion so a future regression is debuggable
    // from the first failure rather than requiring a re-run with logging.
    expect(v.ok, v.ok ? undefined : `verify failed: ${v.reason}`).toBe(true);
  });

  it("V-archival audit: stored receipt re-verifies later against archived pubkey", async () => {
    const signer = await makeReceiptSignerFromKeypair(KEYPAIR);
    const ts = 1_700_000_000_000;
    const nonce = new Uint8Array(16).fill(0xab);
    // The request the receipt answers, as its lease signed it (interlace-spec 0.1.0 §3.2).
    const requestCanon = canonicalRequestBytes("POST", "https://example.com/mcp", String(ts), nonce, new TextEncoder().encode("{}"));
    const responseBody = new TextEncoder().encode(`{"ok":true}`);
    const responseHeaders = new Headers({ "content-type": "application/json" });
    const actorFp = new Uint8Array(await crypto.subtle.digest("SHA-256", PUB as BufferSource));

    const c = {
      nonce,
      requestHash:  await sha256(requestCanon),
      status:       200,
      bodyHash:     await sha256(responseBody),
      headersHash:  await sha256(buildHeadersCommittedBytes(responseHeaders)),
      timestampMs:  ts + 1_000,
      actorFp,
      epoch:        1,
    };
    const envBytes = encodeReceiptEnvelope({ commitment: c, signature: await signer.sign(encodeCommitment(c)) });

    // V-archival verify against the SAME pubkey resolved from archive
    const v = await verifyReceiptVArchival({
      envelopeBytes: envBytes,
      requestCanon,
      responseBody,
      responseHeaders,
      responseStatus: c.status,
      archivalPubkey: PUB,
      expectedActorFp: actorFp,
    });
    if (!v.ok) throw new Error(v.reason);
    expect(v.trustedUnderCompromise).toBe(true);

    // V-archival against wrong pubkey → reject.
    const v2 = await verifyReceiptVArchival({
      envelopeBytes: envBytes,
      requestCanon,
      responseBody,
      responseHeaders,
      responseStatus: c.status,
      archivalPubkey: new Uint8Array(32).fill(0x12),
      expectedActorFp: actorFp,
    });
    expect(v2).toEqual({ ok: false, reason: "Ed25519 verify failed (archival pubkey)" });
  });

  it("a slow answer carries the time it was signed, which P verifies (RECEIPTS.md §2.1, §2.2.1 step 12)", async () => {
    const { privateKey: rootKey, publicKeyB64 } = await makeRootKey();
    const bundle = await makeBundleResponder(rootKey);
    const testEnv = envWith({
      INTERLACE_ROOT_PUBKEY: publicKeyB64,
      RECEIPT_SIGNING_KEY:   KEYPAIR_B64STD,
      RECEIPT_EPOCH:         "1",
    }, async (req: Request) =>
      new URL(req.url).pathname === "/internal/ca-bundle"
        ? new Response(JSON.stringify(bundle), { status: 200 })
        : new Response("not found", { status: 404 }));

    // The gate admits the request at once, and the backend answers ten
    // minutes later: past any bound on the time between them.
    const admittedAt = Date.now();
    const answeredAt = admittedAt + 600_000;
    const slow: ToolBackend = {
      handles: (n: string) => n === "slow_tool",
      tools(): McpTool[] { return []; },
      async invoke() { vi.setSystemTime(answeredAt); return valueResult({ ok: true }); },
    };
    const route = new McpEdgeRoute([slow], GOLDEN_POLICY);

    let request: Request;
    let resp: Response;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(admittedAt);
      ({ request } = await signedMcpRequest({
        method: "tools/call",
        params: { name: "slow_tool", arguments: {} },
        url: "https://example.com/mcp",
        tsMs: admittedAt,
      }));
      const reqBody = await request.clone().text();
      const requestCanon = new TextEncoder().encode(
        `POST\n${request.url}\n${request.headers.get("x-signet-ts")!}\n${request.headers.get("x-signet-nonce")!}\n${reqBody}`,
      );
      resp = await route.handle(request, testEnv, createExecutionContext());
      expect(resp.status).toBe(200);

      const v = await verifyReceiptPLive({
        headerValue:     resp.headers.get(INTERLACE_RECEIPT_HEADER)!,
        expectedActorFp: new Uint8Array(await crypto.subtle.digest("SHA-256", PUB as BufferSource)),
        currentEpoch:    1,
        resolvePubkey:   () => PUB,
        requestCanon,
        responseBody:    new Uint8Array(await resp.clone().arrayBuffer()),
        responseHeaders: resp.headers,
        responseStatus:  resp.status,
        nowMs:           answeredAt + 100,
      });
      if (!v.ok) throw new Error(v.reason);
      expect(v.commitment.timestampMs).toBe(answeredAt);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ── ADR-0065 phase 2b: the PATH, not the pieces ──────────────────────────
//
// origin.test.ts covers the vocabulary and receipts.test.ts covers the CBOR
// round-trip, and neither drives `tools/call → backend.contentOrigin() →
// originsForRequest → receipt`. That gap is exactly the phase-1 defect one
// level up: there, `deriveConfidence([])` was asserted while the orchestrator
// never produced an empty set, so the function was tested and the path was not.
// These drive the whole route.

/** A backend that declares an ingress origin, as an mcpProxy does. */
const ORIGIN_BACKEND: ToolBackend = {
  // `bead_create` because the only cert fixture scopes to it. The orchestrator
  // still intercepts the CALL — which is the point: `originsForRequest`
  // resolves the backend independently of who serves the invocation, so a
  // proxy-backed tool's ingress is committed even on a path that never reaches
  // `invoke()`.
  handles: (n: string) => n === "bead_create",
  tools(): McpTool[] { return []; },
  async invoke() { return valueResult({ ok: true }); },
  contentOrigin() { return [{ uri: "http://localhost:8384/mcp", vouchedBy: "cloister/lease-gate" }]; },
};

async function receiptFor(backend: ToolBackend) {
  const { privateKey: rootKey, publicKeyB64 } = await makeRootKey();
  const bundle = await makeBundleResponder(rootKey);
  const testEnv = envWith({
    INTERLACE_ROOT_PUBKEY: publicKeyB64,
    RECEIPT_SIGNING_KEY:   KEYPAIR_B64STD,
    RECEIPT_EPOCH:         "1",
  }, async (req: Request) =>
    new URL(req.url).pathname === "/internal/ca-bundle"
      ? new Response(JSON.stringify(bundle), { status: 200 })
      : new Response("not found", { status: 404 }));

  const route = new McpEdgeRoute([backend], GOLDEN_POLICY);
  const { request } = await signedMcpRequest({
    method: "tools/call",
    params: { name: "bead_create", arguments: { repo: "/repos/foo", title: "receipted" } },
    url: "https://example.com/mcp",
    tsMs: Date.now(),
  });
  const resp = await route.handle(request, testEnv, createExecutionContext());
  const header = resp.headers.get(INTERLACE_RECEIPT_HEADER);
  const decoded = header ? decodeReceiptHeader(header) : null;
  return { resp, decoded };
}

describe("ADR-0065 2b: a backend's ingress origin reaches the signed receipt", () => {
  it("commits originsHash when the serving backend declares an origin", async () => {
    const { resp, decoded } = await receiptFor(ORIGIN_BACKEND);
    expect(resp.status).toBe(200);
    expect(decoded?.ok).toBe(true);
    if (!decoded?.ok) return;

    const hash = decoded.value.commitment.originsHash;
    expect(hash, "the backend's contentOrigin must reach the commitment").toBeDefined();
    expect(hash).toHaveLength(32);

    // It must be the digest of THAT origin set, not merely some 32 bytes —
    // otherwise a wrong-but-present hash would pass.
    const expected = await originsDigest([
      { uri: "http://localhost:8384/mcp", vouchedBy: "cloister/lease-gate" },
    ]);
    expect(Array.from(hash!)).toEqual(Array.from(expected!));

    // And the whole commitment still verifies — adding the field must not
    // break the signature over the canonical bytes.
    const canon = encodeCommitment(decoded.value.commitment);
    expect(await verifyEd25519(PUB, decoded.value.signature, canon)).toBe(true);
  });

  it("omits originsHash entirely when no backend declares an origin", async () => {
    // The compatibility half: a receipt with nothing to claim must look exactly
    // like a pre-ADR-0065 one, so absence can never read as vouched.
    const { resp, decoded } = await receiptFor(NOOP_BACKEND);
    expect(resp.status).toBe(200);
    expect(decoded?.ok).toBe(true);
    if (!decoded?.ok) return;
    expect("originsHash" in decoded.value.commitment).toBe(false);
  });
});
