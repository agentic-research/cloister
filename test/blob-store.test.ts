/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { asDigest, type Digest } from "../src/storage/types.ts";
import { digestBytes } from "../src/storage/canonical.ts";
import { beadCanonicalBytesV1, beadCanonicalDigestV1 } from "../src/storage/bead-canonical.ts";
import type { Bead } from "../src/types.ts";
import { blobStoreStub } from "../src/blob-store.ts";
import type { UploadWrite } from "../src/storage/blob-uploads.ts";
import { BLOB_PART_SIZE } from "../src/storage/workerd.ts";
import { randomBytes } from "./helpers/random-bytes.ts";
import { REFUSED, refuseRows, takeRows } from "./helpers/refuse-rows.ts";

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

  it("size is the bytes a blob holds, 0 for an empty one, and null for a digest that was never put", async () => {
    const stub = blobStoreStub(env);
    expect(await stub.size(await stub.put(enc("size-test: α")))).toBe(13);
    expect(await stub.size(await stub.put(new Uint8Array(0)))).toBe(0);
    expect(await stub.size(asDigest("f".repeat(64)))).toBeNull();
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

// ── A blob of several chunks ─────────────────────────────────────────────

describe("BlobStore DO — a blob over 1 MiB, held as its chunks", () => {
  afterEach(() => takeRows(blobStoreStub(env), "store_blob_chunks"));

  /** A blob of three chunks, two whole ones and a byte, that no other test puts. */
  function ofThreeChunks(): Uint8Array {
    const bytes = new Uint8Array((2 << 20) + 1);
    crypto.getRandomValues(bytes.subarray(0, 16));
    return bytes;
  }

  /** The place of each chunk the store holds of the blob `digest` names. */
  const heldChunks = (digest: Digest) =>
    runInDurableObject(blobStoreStub(env), (_, state) => state.storage.sql
      .exec("SELECT seq FROM store_blob_chunks WHERE digest = ? ORDER BY seq", digest).toArray().map((row) => row["seq"]));

  it.each([0, 1, 2])("a put whose chunk %i is refused fails and leaves none, and the next writes them all", async (seq) => {
    const stub = blobStoreStub(env);
    const bytes = ofThreeChunks();
    const digest = await digestBytes(bytes);
    await refuseRows(stub, "store_blob_chunks", `NEW.digest = '${digest}' AND NEW.seq = ${seq}`);

    await expect(() => stub.put(bytes)).rejects.toThrow(REFUSED);

    expect(await heldChunks(digest)).toEqual([]);
    expect([await stub.size(digest), await stub.get(digest), await stub.getWithin([digest], bytes.length)])
      .toEqual([null, null, [null]]);

    await takeRows(stub, "store_blob_chunks");
    expect(await stub.put(bytes)).toBe(digest);
    expect(await heldChunks(digest)).toEqual([0, 1, 2]);
    expect(await stub.size(digest)).toBe(bytes.length);
    expect(await digestBytes((await stub.get(digest))!)).toBe(digest);
  });

  it.each([0, 1, 2])("a commit whose chunk %i is refused fails and leaves none, and the same one again writes them all", async (seq) => {
    const stub = blobStoreStub(env);
    const bytes = ofThreeChunks();
    const digest = await digestBytes(bytes);
    const upload = await stub.openUpload("commits/app");
    const write: UploadWrite =
      { upload, repo: "commits/app", writer: "the push", length: bytes.length, begins: null, maxBytes: bytes.length };
    await refuseRows(stub, "store_blob_chunks", `NEW.digest = '${digest}' AND NEW.seq = ${seq}`);

    await expect(() => stub.commitUpload(write, 0, bytes, digest)).rejects.toThrow(REFUSED);

    expect(await heldChunks(digest)).toEqual([]);
    expect([await stub.size(digest), await stub.read(digest, 0)]).toEqual([null, null]);

    await takeRows(stub, "store_blob_chunks");
    expect(await stub.commitUpload(write, 0, bytes, digest)).toEqual({ kind: "stored", algorithm: "sha256" });
    expect(await heldChunks(digest)).toEqual([0, 1, 2]);
    expect(await digestBytes((await stub.get(digest))!)).toBe(digest);
    await stub.dropUpload(upload, "commits/app");
  });

  it.each([0, 1, 2])("a part whose chunk %i is refused leaves its upload as it was, and the request sent again completes it", async (seq) => {
    const stub = blobStoreStub(env);
    const bytes = ofThreeChunks();
    const digest = await digestBytes(bytes);
    const upload = await stub.openUpload("parts/app");
    const request = (writer: string, length: number): UploadWrite =>
      ({ upload, repo: "parts/app", writer, length, begins: null, maxBytes: bytes.length });
    /** The upload's row, but for when it was last written to, and how long each of its chunks is. */
    const held = () => runInDurableObject(stub, (_, state) => [
      ...state.storage.sql.exec("SELECT repo, kept, writer FROM store_uploads WHERE id = ?", upload),
      ...state.storage.sql.exec("SELECT seq, length(bytes) AS n FROM store_upload_chunks WHERE id = ? ORDER BY seq", upload),
    ]);
    // What the upload keeps ends inside its first chunk, so the next request's part writes that row anew.
    const kept = [{ repo: "parts/app", kept: 5, writer: "the first" }, { seq: 0, n: 5 }];
    await stub.appendUpload(request("the first", 5), 0, bytes.slice(0, 5));
    expect(await held()).toEqual(kept);
    const rest = bytes.slice(5);
    await refuseRows(stub, "store_upload_chunks", `NEW.id = '${upload}' AND NEW.seq = ${seq}`);

    await expect(() => stub.appendUpload(request("the second", rest.length), 0, rest)).rejects.toThrow(REFUSED);

    expect(await held()).toEqual(kept);
    await takeRows(stub, "store_upload_chunks");
    expect(await stub.appendUpload(request("the second", rest.length), 0, rest))
      .toEqual({ kind: "appended", size: bytes.length });
    expect(await stub.commitUpload(request("the end", 0), 0, new Uint8Array(0), digest))
      .toEqual({ kind: "stored", algorithm: "sha256" });
    expect(await digestBytes((await stub.get(digest))!)).toBe(digest);
    await stub.dropUpload(upload, "parts/app");
  });

  it("a put of a blob the store holds some chunks of writes the rest", async () => {
    const stub = blobStoreStub(env);
    const bytes = ofThreeChunks();
    const digest = await stub.put(bytes);
    await runInDurableObject(stub, (_, state) => {
      state.storage.sql.exec("DELETE FROM store_blob_chunks WHERE digest = ? AND seq > 0", digest);
    });
    expect(await heldChunks(digest)).toEqual([0]);

    expect(await stub.put(bytes)).toBe(digest);

    expect(await heldChunks(digest)).toEqual([0, 1, 2]);
    expect(await digestBytes((await stub.get(digest))!)).toBe(digest);
  });
});

// ── A blob larger than a call carries ────────────────────────────────────

describe("BlobStore DO — a blob over 32 MiB, the most one call carries (ADR-0003, amended 2026-12-25)", () => {
  it("goes in by an upload and comes back by read, a part to a call", async () => {
    const stub = blobStoreStub(env);
    const bytes = randomBytes((33 << 20) + 5);
    const digest = await digestBytes(bytes);

    const upload = await stub.openUpload("large/app");
    const write: UploadWrite =
      { upload, repo: "large/app", writer: "the push", length: bytes.length, begins: null, maxBytes: bytes.length };
    const last = bytes.length - (bytes.length % BLOB_PART_SIZE);
    for (let at = 0; at < last; at += BLOB_PART_SIZE) {
      expect(await stub.appendUpload(write, at, bytes.slice(at, at + BLOB_PART_SIZE)))
        .toEqual({ kind: "appended", size: at + BLOB_PART_SIZE });
    }
    expect(await stub.commitUpload(write, last, bytes.slice(last), digest)).toEqual({ kind: "stored", algorithm: "sha256" });
    await stub.dropUpload(upload, "large/app");

    expect(await stub.size(digest)).toBe(bytes.length);
    const back = new Uint8Array(bytes.length);
    for (let at = 0; at < bytes.length;) {
      const part = (await stub.read(digest, at))!;
      expect(part.size).toBe(bytes.length);
      back.set(part.bytes, at);
      at += part.bytes.length;
    }
    expect(await digestBytes(back)).toBe(digest);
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

  it("simulated cross-DO recovery: caller A puts, caller B can recover via size()/get()", async () => {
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
    expect(await reader.size(digest)).toBe(bytes.length);
    const recovered = await reader.get(digest);
    expect(recovered).not.toBeNull();
    expect(dec(recovered!)).toBe(dec(bytes));
  });
});
