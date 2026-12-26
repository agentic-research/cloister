/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, it, expect, vi } from "vitest";
import { BLOB_CHUNK_SIZE, BLOB_PART_SIZE, WorkerdBlobStore, WorkerdRefStore } from "../../src/storage/workerd.ts";
import { asDigest, isDigest, type Digest } from "../../src/storage/types.ts";
import { digestBytes } from "../../src/storage/canonical.ts";

// ── Helpers ────────────────────────────────────────────────────────────────
//
// Each test grabs a fresh BEAD_STORE DO instance and runs storage operations
// inside it via `runInDurableObject`, which gives us access to the DO's
// real `state.storage`. The BeadStore class itself isn't being exercised —
// we're borrowing its storage as the substrate. Different DO names give
// per-test isolation.

let counter = 0;
function freshStub() {
  const id = env.BEAD_STORE.idFromName(`storage-test-${counter++}-${Math.random()}`);
  return env.BEAD_STORE.get(id);
}

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

// ── WorkerdBlobStore ───────────────────────────────────────────────────────

// Deterministic byte pattern so round-trips are verifiable (cloister-f193d3).
function bigBlob(n: number): Uint8Array {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = i & 0xff;
  return b;
}
function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
function countRowsIn(sql: SqlStorage, table: string): number {
  let n = 0;
  for (const r of sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)) n = r.n;
  return n;
}

describe("WorkerdBlobStore", () => {
  it("put returns a 64-char lowercase hex Digest", async () => {
    const stub = freshStub();
    const d = await runInDurableObject(stub, async (_inst, state) => {
      const blobs = new WorkerdBlobStore(state.storage, "t1");
      return await blobs.put(enc("hello"));
    });
    expect(isDigest(d)).toBe(true);
  });

  it("put is idempotent — same bytes → same digest, no duplicate rows", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_inst, state) => {
      const blobs = new WorkerdBlobStore(state.storage, "t2");
      const d1 = await blobs.put(enc("hello"));
      const d2 = await blobs.put(enc("hello"));
      expect(d1).toBe(d2);
      // Verify only one row exists.
      const rows = state.storage.sql.exec<{ n: number }>(
        `SELECT COUNT(*) AS n FROM t2_blobs`,
      );
      let count = 0;
      for (const row of rows) count = row.n;
      expect(count).toBe(1);
    });
  });

  it("get returns the original bytes round-trip", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_inst, state) => {
      const blobs = new WorkerdBlobStore(state.storage, "t3");
      const d = await blobs.put(enc("round trip me"));
      const got = await blobs.get(d);
      expect(got).not.toBeNull();
      expect(dec(got!)).toBe("round trip me");
    });
  });

  it("large blob (> 2 MB) round-trips byte-for-byte via the chunks table (cloister-f193d3)", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_inst, state) => {
      const blobs = new WorkerdBlobStore(state.storage, "big");
      const bytes = bigBlob(3 * 1024 * 1024); // 3 MiB — over the ~2 MB single-value ceiling
      const d = await blobs.put(bytes);
      const got = await blobs.get(d);
      expect(got).not.toBeNull();
      expect(bytesEqual(got!, bytes)).toBe(true);
      // Landed in the chunks table (3 × 1 MiB), NOT the single-row table.
      expect(countRowsIn(state.storage.sql, "big_blobs")).toBe(0);
      expect(countRowsIn(state.storage.sql, "big_blob_chunks")).toBe(3);
    });
  });

  it("blob at the chunk-size boundary (1 MiB) stays single-row (back-compat)", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_inst, state) => {
      const blobs = new WorkerdBlobStore(state.storage, "bound");
      const bytes = bigBlob(1 << 20); // exactly the chunk size → single row
      const d = await blobs.put(bytes);
      expect(bytesEqual((await blobs.get(d))!, bytes)).toBe(true);
      expect(countRowsIn(state.storage.sql, "bound_blobs")).toBe(1);
      expect(countRowsIn(state.storage.sql, "bound_blob_chunks")).toBe(0);
    });
  });

  it("large-blob put is idempotent — no duplicate chunk rows", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_inst, state) => {
      const blobs = new WorkerdBlobStore(state.storage, "idem");
      const bytes = bigBlob(3 * 1024 * 1024);
      const d1 = await blobs.put(bytes);
      const d2 = await blobs.put(bytes);
      expect(d1).toBe(d2);
      expect(countRowsIn(state.storage.sql, "idem_blob_chunks")).toBe(3);
    });
  });

  it("size is a chunked blob's length, over every chunk", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_inst, state) => {
      const blobs = new WorkerdBlobStore(state.storage, "sizec");
      expect(await blobs.size(await blobs.put(bigBlob(3 * 1024 * 1024 + 7)))).toBe(3 * 1024 * 1024 + 7);
      expect(await blobs.size(asDigest("a".repeat(64)))).toBeNull();
    });
  });

  it("get returns null for unknown digest", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_inst, state) => {
      const blobs = new WorkerdBlobStore(state.storage, "t4");
      const ghost = await digestBytes(enc("never stored"));
      const got = await blobs.get(ghost);
      expect(got).toBeNull();
    });
  });

  it("size is a blob's length, 0 for an empty one, and null for one the store does not hold", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_inst, state) => {
      const blobs = new WorkerdBlobStore(state.storage, "t5");
      expect(await blobs.size(await blobs.put(enc("x")))).toBe(1);
      expect(await blobs.size(await blobs.put(new Uint8Array(0)))).toBe(0);
      expect(await blobs.size(await digestBytes(enc("y")))).toBeNull();
    });
  });

  it("Digest from WorkerdBlobStore.put matches digestBytes computed outside the DO", async () => {
    // Substrate-equivalence: the DO must not mutate bytes (e.g. via the
    // ArrayBuffer copy in asBlob). Digest is a content-addressed contract;
    // if these diverge, sync between substrates would break.
    const stub = freshStub();
    await runInDurableObject(stub, async (_inst, state) => {
      const blobs = new WorkerdBlobStore(state.storage, "se");
      const bytes = enc("substrate-equivalence");
      const inside  = await blobs.put(bytes);
      const outside = await digestBytes(bytes);
      expect(inside).toBe(outside);
    });
  });

  it("rejects unsafe prefixes at construction", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_inst, state) => {
      expect(() => new WorkerdBlobStore(state.storage, "Bad-Name")).toThrow();
      expect(() => new WorkerdBlobStore(state.storage, "1leading")).toThrow();
      expect(() => new WorkerdBlobStore(state.storage, "ok; DROP TABLE x;--")).toThrow();
    });
  });
});

// ── WorkerdBlobStore.getWithin ─────────────────────────────────────────────
//
// Blobs read in order, within a bound on their bytes (ADR-0007, amended
// 2026-12-24): an entry is returned while the bytes then returned are at most
// the bound, and the first whatever its size, so a reader that pages through a
// list always moves forward.

describe("WorkerdBlobStore.getWithin — blobs in order, within a byte bound", () => {
  /** What a read returned, each blob as its length, a null as null. */
  const lengths = (read: Array<Uint8Array | null>) => read.map((bytes) => (bytes === null ? null : bytes.length));

  it("returns each blob while the bytes returned stay within the bound, and stops at the first that would pass it", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_inst, state) => {
      const blobs = new WorkerdBlobStore(state.storage, "w1");
      const ten = await blobs.put(bigBlob(10));
      const twenty = await blobs.put(bigBlob(20));
      const thirty = await blobs.put(bigBlob(30));
      const all = [ten, twenty, thirty];

      expect(lengths(await blobs.getWithin(all, 60))).toEqual([10, 20, 30]); // on the bound
      expect(lengths(await blobs.getWithin(all, 59))).toEqual([10, 20]);     // one byte under it
      expect(lengths(await blobs.getWithin(all, 30))).toEqual([10, 20]);
      expect(lengths(await blobs.getWithin(all, 29))).toEqual([10]);
      expect(lengths(await blobs.getWithin(all, 10))).toEqual([10]);
      expect(lengths(await blobs.getWithin([], 60))).toEqual([]);
      // The bytes are the blobs', in the order asked for.
      const read = await blobs.getWithin([thirty, ten], 40);
      expect(bytesEqual(read[0]!, bigBlob(30))).toBe(true);
      expect(bytesEqual(read[1]!, bigBlob(10))).toBe(true);
      expect(read.length).toBe(2);
    });
  });

  it("returns the first entry whatever its size, and nothing after one that passes the bound", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_inst, state) => {
      const blobs = new WorkerdBlobStore(state.storage, "w2");
      const ten = await blobs.put(bigBlob(10));
      const thirty = await blobs.put(bigBlob(30));
      const empty = await blobs.put(new Uint8Array(0));

      expect(lengths(await blobs.getWithin([thirty, ten], 9))).toEqual([30]);
      expect(lengths(await blobs.getWithin([thirty, ten], 0))).toEqual([30]);
      // Past the bound nothing joins: no blob, no empty blob, no entry that names none.
      expect(lengths(await blobs.getWithin([thirty, empty], 29))).toEqual([30]);
      expect(lengths(await blobs.getWithin([thirty, null], 29))).toEqual([30]);
      // On the bound, an entry that adds no bytes still joins.
      expect(lengths(await blobs.getWithin([thirty, null, empty, ten], 30))).toEqual([30, null, 0]);
    });
  });

  it("counts each entry's bytes, so a blob named twice counts twice", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_inst, state) => {
      const blobs = new WorkerdBlobStore(state.storage, "w3");
      const ten = await blobs.put(bigBlob(10));
      expect(lengths(await blobs.getWithin([ten, ten, ten], 20))).toEqual([10, 10]);
      expect(lengths(await blobs.getWithin([ten, ten, ten], 30))).toEqual([10, 10, 10]);
    });
  });

  it("returns null for an entry that names no blob and for one the store does not hold, and counts no bytes for either", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_inst, state) => {
      const blobs = new WorkerdBlobStore(state.storage, "w4");
      const ten = await blobs.put(bigBlob(10));
      const twenty = await blobs.put(bigBlob(20));
      const ghost = await digestBytes(enc("never stored"));

      expect(lengths(await blobs.getWithin([null, ten, ghost, twenty, null], 30))).toEqual([null, 10, null, 20, null]);
      // A first entry that is null is the first entry: the next joins only within the bound.
      expect(lengths(await blobs.getWithin([null, twenty], 19))).toEqual([null]);
      expect(lengths(await blobs.getWithin([ghost, twenty], 19))).toEqual([null]);
      expect(lengths(await blobs.getWithin([ghost, twenty], 20))).toEqual([null, 20]);
    });
  });

  it("returns an empty blob as empty bytes, not as one the store does not hold", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_inst, state) => {
      const blobs = new WorkerdBlobStore(state.storage, "w5");
      const empty = await blobs.put(new Uint8Array(0));
      const read = await blobs.getWithin([empty], 0);
      expect(read.length).toBe(1);
      expect(read[0]).not.toBeNull();
      expect(read[0]!.length).toBe(0);
    });
  });

  it("counts a blob kept in chunks by the bytes of all its chunks", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_inst, state) => {
      const blobs = new WorkerdBlobStore(state.storage, "w6");
      const size = (1 << 20) + 1; // one byte past the chunk size: two chunks
      const large = await blobs.put(bigBlob(size));
      const ten = await blobs.put(bigBlob(10));
      expect(countRowsIn(state.storage.sql, "w6_blob_chunks")).toBe(2);

      expect(lengths(await blobs.getWithin([ten, large], size + 10))).toEqual([10, size]);
      expect(lengths(await blobs.getWithin([ten, large], size + 9))).toEqual([10]);
      expect(lengths(await blobs.getWithin([large, ten], size + 9))).toEqual([size]);
      const read = await blobs.getWithin([large], 0);
      expect(bytesEqual(read[0]!, bigBlob(size))).toBe(true);
    });
  });
});

// ── WorkerdRefStore ────────────────────────────────────────────────────────

// ── WorkerdBlobStore.read ──────────────────────────────────────────────────
//
// A blob read in parts, a call to each (ADR-0003, amended 2026-12-25).

describe("WorkerdBlobStore.read — the part of a blob that begins at a byte", () => {
  /** `length` bytes whose chunks each begin with their own number, so one in another's place is seen. */
  function numbered(length: number): Uint8Array {
    const bytes = bigBlob(length);
    for (let at = 0; at < length; at += BLOB_CHUNK_SIZE) bytes[at] = at / BLOB_CHUNK_SIZE;
    return bytes;
  }

  /** What a reader that asks for one part after another gets of a blob: each part's length, and the bytes. */
  function readThrough(blobs: WorkerdBlobStore, digest: Digest): { lengths: number[]; bytes: Uint8Array } {
    const first = blobs.read(digest, 0)!;
    const bytes = new Uint8Array(first.size);
    const lengths: number[] = [];
    for (let part = first, at = 0; ; part = blobs.read(digest, at)!) {
      expect(part.size).toBe(first.size);
      // The part owns its bytes, no more: a view crosses a call to the store's
      // object as the whole buffer it is a view of.
      expect(part.bytes.buffer.byteLength).toBe(part.bytes.byteLength);
      bytes.set(part.bytes, at);
      lengths.push(part.bytes.byteLength);
      at += part.bytes.byteLength;
      if (at === first.size) return { lengths, bytes };
    }
  }

  it.each([
    ["an empty one", 0, [0]],
    ["one in a single row", 5, [5]],
    ["one of a chunk", BLOB_CHUNK_SIZE, [BLOB_CHUNK_SIZE]],
    ["one of a chunk and a byte", BLOB_CHUNK_SIZE + 1, [BLOB_CHUNK_SIZE + 1]],
    ["one of a part", BLOB_PART_SIZE, [BLOB_PART_SIZE]],
    ["one of a part and a byte", BLOB_PART_SIZE + 1, [BLOB_PART_SIZE, 1]],
    ["one of two parts and more", 2 * BLOB_PART_SIZE + BLOB_CHUNK_SIZE + 7, [BLOB_PART_SIZE, BLOB_PART_SIZE, BLOB_CHUNK_SIZE + 7]],
  ])("gives %s whole, in parts of BLOB_PART_SIZE and what is left", async (_what, length, lengths) => {
    await runInDurableObject(freshStub(), async (_inst, state) => {
      const blobs = new WorkerdBlobStore(state.storage, "parts");
      const bytes = numbered(length);
      const read = readThrough(blobs, await blobs.put(bytes));
      expect(read.lengths).toEqual(lengths);
      expect(bytesEqual(read.bytes, bytes)).toBe(true);
    });
  });

  it("gives the bytes from any one up to any other, in a buffer of their own, and none from the blob's end on", async () => {
    await runInDurableObject(freshStub(), async (_inst, state) => {
      const blobs = new WorkerdBlobStore(state.storage, "at");
      const chunk = BLOB_CHUNK_SIZE;
      for (const [bytes, ends] of [
        [numbered(3 * chunk + 9), [0, 1, chunk - 1, chunk, chunk + 1, 3 * chunk, 3 * chunk + 9, 4 * chunk, Infinity]],
        [enc("small"), [0, 1, 4, 5, 6, chunk, Infinity]],
      ] as const) {
        const digest = await blobs.put(bytes);
        for (const at of ends.slice(0, -1)) {
          for (const end of ends) {
            const part = blobs.read(digest, at, end)!;
            expect(part.size).toBe(bytes.length);
            expect(bytesEqual(part.bytes, bytes.slice(at, Math.max(at, end))), `${at} to ${end}`).toBe(true);
            expect(part.bytes.buffer.byteLength, `${at} to ${end}`).toBe(part.bytes.byteLength);
          }
        }
      }
      expect(blobs.read(asDigest("a".repeat(64)), 0)).toBeNull();
    });
  });

  it("reads the rows its bytes are in, and no more than a part of them", async () => {
    await runInDurableObject(freshStub(), async (_inst, state) => {
      const chunk = BLOB_CHUNK_SIZE;
      const blobs = new WorkerdBlobStore(state.storage, "rows");
      const bytes = numbered(BLOB_PART_SIZE + 3 * chunk + 9);
      const digest = await blobs.put(bytes);
      const exec = vi.spyOn(state.storage.sql, "exec");
      /** The rows a read asks for, by their numbers. */
      const rowsOf = (at: number, end?: number): unknown[] => {
        exec.mockClear();
        blobs.read(digest, at, end);
        return exec.mock.calls.filter(([sql]) => sql.includes("AND seq = ?")).map(([, , seq]) => seq);
      };
      expect(rowsOf(chunk + 5, chunk + 6)).toEqual([1]);
      expect(rowsOf(chunk - 1, chunk + 1)).toEqual([0, 1]);
      expect(rowsOf(chunk, 2 * chunk)).toEqual([1]);
      expect(rowsOf(2 * chunk + 1, Infinity)).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
      expect(rowsOf(0)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
      exec.mockRestore();
      // So the part that follows one begins where a row does.
      expect(blobs.read(digest, 2 * chunk + 1)!.bytes.byteLength).toBe(BLOB_PART_SIZE - 1);
    });
  });

  it("refuses to begin anywhere but at a byte, whichever way the blob is held", async () => {
    await runInDurableObject(freshStub(), async (_inst, state) => {
      const blobs = new WorkerdBlobStore(state.storage, "inside");
      const held = [await blobs.put(bigBlob(BLOB_CHUNK_SIZE + 1)), await blobs.put(enc("small")), asDigest("a".repeat(64))];
      for (const digest of held) {
        for (const at of [-1, -BLOB_CHUNK_SIZE, 0.5, NaN, Infinity]) {
          expect(() => blobs.read(digest, at))
            .toThrow(new RangeError(`BlobStore.read: a part begins at a byte of the blob, not at ${at}`));
        }
      }
    });
  });
});

describe("WorkerdRefStore", () => {
  let DIG_A: Digest;
  let DIG_B: Digest;
  // Pre-compute two valid digests for use as ref values.
  beforeAll(async () => {
    DIG_A = await digestBytes(enc("a"));
    DIG_B = await digestBytes(enc("b"));
  });

  it("cas with expected=null creates a new ref", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_inst, state) => {
      const refs = new WorkerdRefStore(state.storage.sql, "r1");
      expect(await refs.cas("refs/main", null, DIG_A)).toBe(true);
      const list = await refs.list("refs/");
      expect(list).toEqual([["refs/main", DIG_A]]);
    });
  });

  it("cas with expected=null fails if ref already exists", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_inst, state) => {
      const refs = new WorkerdRefStore(state.storage.sql, "r2");
      expect(await refs.cas("refs/main", null, DIG_A)).toBe(true);
      expect(await refs.cas("refs/main", null, DIG_B)).toBe(false);
      const list = await refs.list("refs/");
      expect(list).toEqual([["refs/main", DIG_A]]); // unchanged
    });
  });

  it("cas with matching expected updates the ref", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_inst, state) => {
      const refs = new WorkerdRefStore(state.storage.sql, "r3");
      await refs.cas("refs/main", null, DIG_A);
      expect(await refs.cas("refs/main", DIG_A, DIG_B)).toBe(true);
      const list = await refs.list("refs/");
      expect(list).toEqual([["refs/main", DIG_B]]);
    });
  });

  it("cas with non-matching expected returns false and leaves ref unchanged", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_inst, state) => {
      const refs = new WorkerdRefStore(state.storage.sql, "r4");
      await refs.cas("refs/main", null, DIG_A);
      const wrong = asDigest("0".repeat(64));
      expect(await refs.cas("refs/main", wrong, DIG_B)).toBe(false);
      const list = await refs.list("refs/");
      expect(list).toEqual([["refs/main", DIG_A]]);
    });
  });

  it("list returns refs ordered by name and matching prefix", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_inst, state) => {
      const refs = new WorkerdRefStore(state.storage.sql, "r5");
      await refs.cas("refs/agents/alice", null, DIG_A);
      await refs.cas("refs/agents/bob", null, DIG_B);
      await refs.cas("refs/main", null, DIG_A);
      const agents = await refs.list("refs/agents/");
      expect(agents.map(([n]) => n)).toEqual(["refs/agents/alice", "refs/agents/bob"]);
      const all = await refs.list("refs/");
      expect(all).toHaveLength(3);
    });
  });

  it("list treats SQL wildcards in the prefix literally", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_inst, state) => {
      const refs = new WorkerdRefStore(state.storage.sql, "r6");
      await refs.cas("refs/main", null, DIG_A);
      // A naive impl would treat % and _ as wildcards and match everything.
      // We escape, so a prefix containing them should match nothing here.
      expect(await refs.list("refs/%")).toEqual([]);
      expect(await refs.list("refs/_ain")).toEqual([]);
    });
  });

  it("cas rejects non-Digest 'next'", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_inst, state) => {
      const refs = new WorkerdRefStore(state.storage.sql, "r7");
      const bogus = "not-a-digest" as unknown as Digest;
      await expect(refs.cas("refs/main", null, bogus)).rejects.toThrow(/digest/i);
    });
  });
});


// ── WorkerdBlobStore — caller-provided key verification (cloister-7e631b) ──
//
// PR #84 added `put(bytes, key?)` so the OCI route could honor the
// build-cache/v1 BLAKE3-in-`sha256:` wire (key is BLAKE3 of body, not
// SHA-256). All current callers verify body-against-key BEFORE calling put,
// but that moves the content-addressed invariant from substrate-enforced to
// caller-discipline — a future contributor could add a put-with-key site
// without verification. cloister-7e631b restores the substrate-side
// guarantee: put now re-verifies the body matches the key under SHA-256 OR
// BLAKE3 when a key is provided. Adversarial review (bundle-isolation +
// trust-root) flagged this as the right defense-in-depth seam.

describe("WorkerdBlobStore — caller-provided key verification (cloister-7e631b)", () => {
  it("put(bytes, sha256-of-bytes) accepts (default content-addressed path)", async () => {
    const stub = freshStub();
    const d = await runInDurableObject(stub, async (_inst, state) => {
      const blobs = new WorkerdBlobStore(state.storage, "v1");
      const bytes = enc("substrate-verified-sha256");
      const sha = await digestBytes(bytes);
      return await blobs.put(bytes, sha);
    });
    expect(isDigest(d)).toBe(true);
  });

  it("put(bytes, blake3-of-bytes) accepts (build-cache/v1 path)", async () => {
    // Use a known fixture: chunk-001.bin's BLAKE3 from leyline-schema-spec (LLO).
    const stub = freshStub();
    await runInDurableObject(stub, async (_inst, state) => {
      const blobs = new WorkerdBlobStore(state.storage, "v2");
      const { blake3Hex: blake3HexCas } = await import("../../src/wire/cas-hash.ts");
      const bytes = enc("substrate-verified-blake3");
      const blake3Hex = blake3HexCas(bytes);
      // Body's SHA-256 will NOT match this key — substrate must fall back
      // to BLAKE3, find a match, and accept.
      const d = await blobs.put(bytes, asDigest(blake3Hex));
      expect(d).toBe(blake3Hex);
    });
  });

  it("put(bytes, wrong-key) throws — substrate refuses to store under unverified key", async () => {
    const stub = freshStub();
    await runInDurableObject(stub, async (_inst, state) => {
      const blobs = new WorkerdBlobStore(state.storage, "v3");
      const bytes = enc("real-bytes");
      const wrongKey = asDigest("0".repeat(64)); // matches neither SHA-256 nor BLAKE3
      await expect(blobs.put(bytes, wrongKey)).rejects.toThrow(/digest.*mismatch|verification/i);
    });
  });

  it("put(bytes) with no key still works — default SHA-256 path unchanged", async () => {
    const stub = freshStub();
    const d = await runInDurableObject(stub, async (_inst, state) => {
      const blobs = new WorkerdBlobStore(state.storage, "v4");
      return await blobs.put(enc("default-path"));
    });
    expect(isDigest(d)).toBe(true);
  });
});
