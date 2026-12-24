/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { asDigest } from "../src/storage/types.ts";
import { beadCanonicalBytesV1, beadCanonicalDigestV1 } from "../src/storage/bead-canonical.ts";
import type { Bead } from "../src/types.ts";
import { blobStoreStub } from "../src/blob-store.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

// ── Smoke ────────────────────────────────────────────────────────────────

describe("BlobStore DO — basic ops", () => {
  it("put returns a 64-char lowercase hex digest", async () => {
    const stub = blobStoreStub(env);
    const d = await stub.put(enc("hello-blob-store"));
    expect(d).toMatch(/^[0-9a-f]{64}$/);
  });

  it("get round-trips bytes exactly", async () => {
    const stub = blobStoreStub(env);
    const original = enc("round-trip payload — UTF-8 with extended chars: αβγ 🎲");
    const d = await stub.put(original);
    const round = await stub.get(d);
    expect(round).not.toBeNull();
    expect(dec(round!)).toBe(dec(original));
  });

  it("get returns null for a digest that was never put", async () => {
    const stub = blobStoreStub(env);
    const fakeDigest = asDigest("0".repeat(64));
    const result = await stub.get(fakeDigest);
    expect(result).toBeNull();
  });

  it("has returns true for stored digest, false otherwise", async () => {
    const stub = blobStoreStub(env);
    const d = await stub.put(enc("has-test"));
    expect(await stub.has(d)).toBe(true);
    expect(await stub.has(asDigest("f".repeat(64)))).toBe(false);
  });
});

// ── A page of blobs in one call ──────────────────────────────────────────

describe("BlobStore DO — getWithin (ADR-0007, amended 2026-12-24)", () => {
  it("returns blobs in order within a byte bound, in one call across the object's RPC", async () => {
    const stub = blobStoreStub(env);
    const first = enc("getWithin: the first request");
    const second = enc("getWithin: the second request, a little longer");
    const third = enc("getWithin: the third");
    const digests = [await stub.put(first), await stub.put(second), await stub.put(third)];
    const never = asDigest("e".repeat(64));
    const text = (read: Array<Uint8Array | null>) => read.map((bytes) => (bytes === null ? null : dec(bytes)));

    const all = [digests[0]!, null, never, digests[1]!, digests[2]!];
    expect(text(await stub.getWithin(all, first.length + second.length + third.length)))
      .toEqual([dec(first), null, null, dec(second), dec(third)]);
    expect(text(await stub.getWithin(all, first.length + second.length + third.length - 1)))
      .toEqual([dec(first), null, null, dec(second)]);
    // The first entry whatever its size, and past the bound nothing joins, a null included.
    expect(text(await stub.getWithin(all, 0))).toEqual([dec(first)]);
    expect(text(await stub.getWithin(all, first.length))).toEqual([dec(first), null, null]);
    expect(text(await stub.getWithin([], 0))).toEqual([]);
  });
});

// ── Idempotency: the load-bearing invariant for ADR-0012 ─────────────────

describe("BlobStore DO — idempotency (ADR-0012 cross-DO recovery contract)", () => {
  it("put is idempotent: same bytes -> same digest, repeatedly", async () => {
    const stub = blobStoreStub(env);
    const bytes = enc(`idempotent-test-${Math.random()}`);  // unique per run
    const d1 = await stub.put(bytes);
    const d2 = await stub.put(bytes);
    const d3 = await stub.put(bytes);
    expect(d1).toBe(d2);
    expect(d2).toBe(d3);
  });

  it("idempotent put doesn't corrupt the stored bytes", async () => {
    const stub = blobStoreStub(env);
    const original = enc(`no-corrupt-${Math.random()}`);
    const d = await stub.put(original);
    // Repeat puts; readback must still match the original.
    await stub.put(original);
    await stub.put(original);
    const round = await stub.get(d);
    expect(round).not.toBeNull();
    expect(dec(round!)).toBe(dec(original));
  });

  it("digest is byte-stable across put/get/put: callers can compute it client-side", async () => {
    const stub = blobStoreStub(env);
    const bytes = enc(`stable-${Math.random()}`);
    // Compute the digest WITHOUT calling the DO — same SHA-256 contract.
    const hashBuf = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
    const expected = Array.from(new Uint8Array(hashBuf))
      .map(b => b.toString(16).padStart(2, "0"))
      .join("");
    const dFromDo = await stub.put(bytes);
    expect(dFromDo).toBe(expected);
  });
});

// ── ADR-0012 cross-DO consistency: bead canonical digest ─────────────────

describe("BlobStore DO + bead canonical bytes (ADR-0012 handoff invariant)", () => {
  function fixtureBead(overrides: Partial<Bead> = {}): Bead {
    return {
      id:          "cloister-blob01",
      title:       "blob-store handoff fixture",
      description: "minted for ADR-0012 cross-DO consistency tests",
      state:       "open",
      priority:    2,
      labels:      ["test"],
      created_at:  "2026-05-09T20:00:00Z",
      updated_at:  "2026-05-09T20:00:00Z",
      repo:        "cloister",
      ...overrides,
    };
  }

  it("BlobStore digest of canonical bytes matches beadCanonicalDigestV1 (the cross-DO contract)", async () => {
    // The whole point of ADR-0012's content-addressed handoff: BeadStore
    // (per-repo) and TrustStore (singleton) must be able to compute the
    // SAME digest for the SAME Bead struct. BlobStore is the substrate;
    // bead-canonical.ts is the encoder. They must agree.
    const stub = blobStoreStub(env);
    const bead = fixtureBead();

    const expectedDigest = await beadCanonicalDigestV1(bead);
    const canonicalBytes = beadCanonicalBytesV1(bead);
    const blobDigest = await stub.put(canonicalBytes);

    expect(blobDigest).toBe(expectedDigest);
  });

  it("the same Bead struct produces a stable digest across runs (no random salts)", async () => {
    const stub = blobStoreStub(env);
    const bead = fixtureBead({ id: "cloister-blob02" });
    const d1 = await stub.put(beadCanonicalBytesV1(bead));
    const d2 = await stub.put(beadCanonicalBytesV1(bead));
    expect(d1).toBe(d2);
  });

  it("a different Bead struct produces a different digest (no collision)", async () => {
    const stub = blobStoreStub(env);
    const beadA = fixtureBead({ id: "cloister-blob03a" });
    const beadB = fixtureBead({ id: "cloister-blob03b" });
    const dA = await stub.put(beadCanonicalBytesV1(beadA));
    const dB = await stub.put(beadCanonicalBytesV1(beadB));
    expect(dA).not.toBe(dB);
  });

  it("simulated cross-DO recovery: caller A puts, caller B can recover via has()/get()", async () => {
    // Per ADR-0012's recovery path: if BeadStore writes a row referencing
    // a digest, TrustStore can later verify the blob exists (recovery
    // probe) and read its contents. This test simulates that handoff
    // through two independent stub references — both resolve to the same
    // singleton.
    const writer = blobStoreStub(env);
    const reader = blobStoreStub(env);
    const bead = fixtureBead({ id: "cloister-handoff01" });
    const bytes = beadCanonicalBytesV1(bead);

    const digest = await writer.put(bytes);
    expect(await reader.has(digest)).toBe(true);
    const recovered = await reader.get(digest);
    expect(recovered).not.toBeNull();
    expect(dec(recovered!)).toBe(dec(bytes));
  });
});
