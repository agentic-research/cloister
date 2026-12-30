/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// Uploads (src/storage/blob-uploads.ts; ADR-0003, amended 2026-12-25): what
// has arrived of a blob, held in its store until a commit makes it one.
//
// Each test has a store in a Durable Object no other test uses, and calls it
// there, as the blob store's own object does.

import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { BlobUploads, UPLOAD_KEPT_MS, type UploadWrite } from "../../src/storage/blob-uploads.ts";
import { digestBytes } from "../../src/storage/canonical.ts";
import { asDigest, type Digest } from "../../src/storage/types.ts";
import { BLOB_CHUNK_SIZE, WorkerdBlobStore } from "../../src/storage/workerd.ts";
import { joined } from "../../src/wire/bytes.ts";
import { blake3Hex } from "../helpers/blake3.ts";
import { randomBytes } from "../helpers/random-bytes.ts";

const C = BLOB_CHUNK_SIZE;
const REPO = "uploads/app";
const NONE = new Uint8Array(0);
const enc = (text: string) => new TextEncoder().encode(text);

/** Whether two contents are the same bytes. Natively, since these are megabytes. */
const same = (a: Uint8Array, b: Uint8Array): boolean =>
  a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b);

/** A blob store and its uploads, and what a test asks of their tables. */
class Store {
  readonly blobs: WorkerdBlobStore;
  readonly uploads: BlobUploads;
  private readonly sql: SqlStorage;

  constructor(storage: DurableObjectStorage) {
    this.sql = storage.sql;
    this.blobs = new WorkerdBlobStore(storage, "t");
    this.uploads = new BlobUploads(storage, this.blobs, "t");
  }

  /** How long each row an upload holds is, in order. */
  rows(upload: string): number[] {
    return this.sql.exec<{ n: number }>("SELECT length(bytes) AS n FROM t_upload_chunks WHERE id = ? ORDER BY seq", upload)
      .toArray().map((row) => row.n);
  }
  /** The bytes an upload's rows hold. */
  held(upload: string): Uint8Array {
    return joined(this.sql.exec<{ bytes: ArrayBuffer }>("SELECT bytes FROM t_upload_chunks WHERE id = ? ORDER BY seq", upload)
      .toArray().map((row) => new Uint8Array(row.bytes)));
  }
  /** How many rows each of a store's tables holds: uploads, their chunks, blobs in one row, and blobs' chunks. */
  counts(): number[] {
    return ["t_uploads", "t_upload_chunks", "t_blobs", "t_blob_chunks"]
      .map((table) => this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n);
  }

  /** An upload that holds `bytes`, sent by one request. */
  upload(bytes: Uint8Array = NONE): string {
    const upload = this.uploads.open(REPO, 0);
    if (bytes.byteLength > 0) {
      expect(this.uploads.append(request(upload, bytes.byteLength), 0, bytes, 0))
        .toEqual({ kind: "appended", size: bytes.byteLength });
    }
    return upload;
  }
}

/** What one request says of its write to `upload`, its body `length` bytes long. */
const request = (upload: string, length: number, given: Partial<UploadWrite> = {}): UploadWrite =>
  ({ upload, repo: REPO, writer: crypto.randomUUID(), length, begins: null, maxBytes: 64 * C, ...given });

/** Runs `test` on a store in a Durable Object of its own. */
async function inStore(test: (store: Store) => Promise<void> | void): Promise<void> {
  const stub = env.BEAD_STORE.get(env.BEAD_STORE.idFromName(`uploads-${crypto.randomUUID()}`));
  await runInDurableObject(stub, async (_, state) => {
    await test(new Store(state.storage));
  });
}

describe("BlobUploads — what an upload holds", () => {
  // Each length is one side of a chunk's end or the other, so between them the
  // parts begin and end in the middle of a chunk, at its end, and a byte off.
  const LENGTHS = [1, C - 1, C];
  const REQUESTS = LENGTHS.flatMap((before) => LENGTHS.flatMap((first) => LENGTHS.map((last) => [before, first, last] as const)));

  it("is its requests' bytes, whatever parts they came in, in the rows a put of them writes, and so is the blob a commit makes", () =>
    inStore(async (store) => {
      const { uploads } = store;
      const source = randomBytes(3 * C + REQUESTS.length);
      for (const [nth, [before, first, last]] of REQUESTS.entries()) {
        const what = `${before}, then ${first} and ${last}`;
        const whole = source.subarray(nth, nth + before + first + last);
        const upload = uploads.open(REPO, 0);

        const one = request(upload, before);
        expect(uploads.append(one, 0, whole.subarray(0, before), 0), what).toEqual({ kind: "appended", size: before });
        const two = request(upload, first + last);
        expect(uploads.append(two, 0, whole.subarray(before, before + first), 0), what)
          .toEqual({ kind: "appended", size: before + first });

        // The request's last part goes with a commit, which leaves the upload
        // as it was, so the same part is added to it after.
        const digest = await digestBytes(whole);
        const end = whole.subarray(before + first);
        expect(uploads.commit(two, first, end, digest, 0), what).toEqual({ kind: "stored", algorithm: "sha256" });
        expect(same((await store.blobs.get(digest))!, whole), what).toBe(true);
        expect(uploads.append(two, first, end, 0), what).toEqual({ kind: "appended", size: whole.byteLength });

        const full = Math.floor(whole.byteLength / C);
        const rest = whole.byteLength % C;
        expect(store.rows(upload), what).toEqual([...Array(full).fill(C), ...(rest === 0 ? [] : [rest])]);
        expect(same(store.held(upload), whole), what).toBe(true);
      }
    }));

  it("is nothing when its requests sent nothing, and commits to the empty blob", () => inStore(async (store) => {
    const { uploads } = store;
    const upload = store.upload();
    expect(uploads.append(request(upload, 0), 0, NONE, 0)).toEqual({ kind: "appended", size: 0 });
    expect(store.rows(upload)).toEqual([]);
    const digest = await digestBytes(NONE);
    expect(uploads.commit(request(upload, 0), 0, NONE, digest, 0)).toEqual({ kind: "stored", algorithm: "sha256" });
    expect(await store.blobs.get(digest)).toEqual(NONE);
  }));

  it("is one repository's: another's request finds no such upload, and ends none", () => inStore(async (store) => {
    const { uploads } = store;
    const upload = store.upload(enc("one repository's"));
    const digest = await digestBytes(enc("one repository's"));
    const others = request(upload, 0, { repo: "uploads/other" });
    expect(uploads.append(others, 0, NONE, 0)).toEqual({ kind: "unknown" });
    expect(uploads.commit(others, 0, NONE, digest, 0)).toEqual({ kind: "unknown" });
    expect(uploads.kept(upload, "uploads/other")).toBeNull();
    expect(uploads.drop(upload, "uploads/other")).toBe(false);
    expect(await store.blobs.size(digest)).toBeNull();
    expect(uploads.kept(upload, REPO)).toBe(16);
    expect(uploads.commit(request(upload, 0), 0, NONE, digest, 0)).toEqual({ kind: "stored", algorithm: "sha256" });
  }));

  it("ends with its bytes, and only its own; one that has ended is no more", () => inStore((store) => {
    const { uploads } = store;
    const [ended, other] = [store.upload(randomBytes(C + 1)), store.upload(enc("another"))];
    expect([uploads.drop(ended, REPO), uploads.drop(ended, REPO)]).toEqual([true, false]);
    expect(store.counts()).toEqual([1, 1, 0, 0]);
    expect(store.held(other)).toEqual(enc("another"));
    expect(uploads.kept(ended, REPO)).toBeNull();
    expect(uploads.append(request(ended, 1), 0, enc("x"), 0)).toEqual({ kind: "unknown" });
  }));
});

describe("BlobUploads — one request writes an upload at a time, whole", () => {
  it("an upload keeps what finished requests sent: what one still under way has is not counted", () => inStore(({ uploads }) => {
    const upload = uploads.open(REPO, 0);
    const kept = () => uploads.kept(upload, REPO);
    expect(kept()).toBe(0);
    const write = request(upload, 5);
    uploads.append(write, 0, enc("abc"), 0);
    expect(kept()).toBe(0);
    uploads.append(write, 3, enc("de"), 0);
    expect(kept()).toBe(5);
    uploads.append(request(upload, 9), 0, enc("fgh"), 0);
    expect(kept()).toBe(5);
  }));

  it("a request that says where its body begins is taken where what the upload keeps ends, by each of its parts", () =>
    inStore(async (store) => {
      const { uploads } = store;
      const upload = store.upload(enc("kept, "));
      const write = request(upload, 11, { begins: 6 });
      expect(uploads.append(write, 0, enc("then "), 0)).toEqual({ kind: "appended", size: 11 });
      expect(uploads.append(write, 5, enc("this, "), 0)).toEqual({ kind: "appended", size: 17 });
      const last = request(upload, 8, { begins: 17 });
      uploads.append(last, 0, enc("and "), 0);
      expect(uploads.commit(last, 4, enc("this"), await digestBytes(enc("kept, then this, and this")), 0))
        .toEqual({ kind: "stored", algorithm: "sha256" });
    }));

  it("one that says it begins anywhere else is refused, told where that is, and takes nothing", () => inStore(async (store) => {
    const { uploads } = store;
    const upload = store.upload(enc("kept, "));
    const underWay = request(upload, 9);
    uploads.append(underWay, 0, enc("part"), 0);
    const digest = await digestBytes(enc("kept, added"));
    // At the start, inside what is kept, past it, and where the unfinished
    // request's part ends, which is not kept.
    for (const begins of [0, 5, 7, 10]) {
      const elsewhere = request(upload, 5, { begins });
      expect(uploads.append(elsewhere, 0, enc("added"), 0), `at ${begins}`).toEqual({ kind: "misplaced", size: 6 });
      expect(uploads.commit(elsewhere, 0, enc("added"), digest, 0), `at ${begins}`).toEqual({ kind: "misplaced", size: 6 });
    }
    expect(store.held(upload)).toEqual(enc("kept, part"));
    expect(store.counts()).toEqual([1, 1, 0, 0]);
    // The upload is still the request's that had it.
    expect(uploads.append(underWay, 4, enc("ially"), 0)).toEqual({ kind: "appended", size: 15 });
  }));

  it("a request that stops partway leaves the upload as it was, and the same one made again completes it", () =>
    inStore(async (store) => {
      const { uploads } = store;
      const kept = enc("what an earlier request left, ");
      const body = randomBytes(2 * C + 5);
      const upload = store.upload(kept);

      expect(uploads.append(request(upload, body.byteLength), 0, body.subarray(0, 2 * C), 0))
        .toEqual({ kind: "appended", size: kept.byteLength + 2 * C });
      // What it left is not of the upload: a commit that adds nothing is of
      // what the earlier request left.
      expect(uploads.commit(request(upload, 0), 0, NONE, await digestBytes(kept), 0))
        .toEqual({ kind: "stored", algorithm: "sha256" });

      const again = request(upload, body.byteLength);
      uploads.append(again, 0, body.subarray(0, C), 0);
      expect(uploads.append(again, C, body.subarray(C), 0))
        .toEqual({ kind: "appended", size: kept.byteLength + body.byteLength });
      expect(same(store.held(upload), joined([kept, body]))).toBe(true);
    }));

  it("a request writes over what one that stopped left, however much more that was", () => inStore((store) => {
    const { uploads } = store;
    const upload = store.upload(enc("kept, "));
    uploads.append(request(upload, 3 * C), 0, randomBytes(2 * C), 0);
    expect(uploads.append(request(upload, 5), 0, enc("added"), 0)).toEqual({ kind: "appended", size: 11 });
    expect(store.held(upload)).toEqual(enc("kept, added"));
  }));

  it("a request that begins while another is under way takes the upload, and the other's rest is refused", () =>
    inStore(async (store) => {
      const { uploads } = store;
      const upload = store.upload(enc("kept, "));
      const [first, second] = [request(upload, 12, { begins: 6 }), request(upload, 12, { begins: 6 })];
      uploads.append(first, 0, enc("first "), 0);
      expect(uploads.append(second, 0, enc("second"), 0)).toEqual({ kind: "appended", size: 12 });

      expect(uploads.append(first, 6, enc("writer"), 0)).toEqual({ kind: "superseded" });
      expect(uploads.commit(first, 6, enc("writer"), await digestBytes(enc("kept, first writer")), 0))
        .toEqual({ kind: "superseded" });

      expect(uploads.append(second, 6, enc("writer"), 0)).toEqual({ kind: "appended", size: 18 });
      expect(uploads.append(first, 6, enc("writer"), 0)).toEqual({ kind: "superseded" });
      expect(store.held(upload)).toEqual(enc("kept, secondwriter"));
    }));

  it("a request that would pass the cap is refused by its first part, and none of it is stored", () => inStore(async (store) => {
    const { uploads } = store;
    const upload = store.upload(enc("123456"));
    const over = request(upload, 5, { maxBytes: 10 });
    expect(uploads.append(over, 0, enc("7"), 0)).toEqual({ kind: "over" });
    expect(uploads.commit(over, 0, enc("789ab"), await digestBytes(enc("123456789ab")), 0)).toEqual({ kind: "over" });
    expect(store.held(upload)).toEqual(enc("123456"));
    expect(uploads.append(request(upload, 4, { maxBytes: 10 }), 0, enc("789a"), 0)).toEqual({ kind: "appended", size: 10 });
    // The last part of a full upload, sent again: it is refused as one the
    // upload has, not as one it has no room for.
    expect(uploads.append(request(upload, 4, { maxBytes: 10, begins: 6 }), 0, enc("789a"), 0)).toEqual({ kind: "misplaced", size: 10 });
  }));

  it("a part belongs to its request: one that passes its end, or does not follow the one before it, is an error", () =>
    inStore(async (store) => {
      const { uploads } = store;
      const upload = store.upload(enc("kept, "));
      const write = request(upload, 6);
      expect(() => uploads.append(write, 0, enc("sevenn!"), 0))
        .toThrow(new RangeError("an upload's part ends in its request: 7 bytes at 0 pass 6"));
      uploads.append(write, 0, enc("ab"), 0);
      expect(() => uploads.append(write, 3, enc("d"), 0))
        .toThrow(new RangeError("an upload's part follows the one before it: 3 is not where that one ended"));
      const digest = await digestBytes(enc("kept, abcd"));
      expect(() => uploads.commit(write, 2, enc("cd"), digest, 0))
        .toThrow(new RangeError("an upload is committed with the part that ends the request: 2 bytes at 2 do not end 6"));
      expect(await store.blobs.size(digest)).toBeNull();
      expect(store.held(upload)).toEqual(enc("kept, ab"));
    }));
});

describe("BlobUploads — a commit", () => {
  const BYTES = randomBytes(C + 9);

  it("stores the blob its digest names by SHA-256 or by BLAKE3, and says by which", () => inStore(async (store) => {
    const { uploads } = store;
    const upload = store.upload(BYTES.subarray(0, C + 1));
    const rest = BYTES.subarray(C + 1);
    const names: readonly (readonly [string, Digest])[] =
      [["sha256", await digestBytes(BYTES)], ["blake3", asDigest(blake3Hex(BYTES))]];
    for (const [algorithm, digest] of names) {
      expect(uploads.commit(request(upload, rest.byteLength), 0, rest, digest, 0)).toEqual({ kind: "stored", algorithm });
      expect(same((await store.blobs.get(digest))!, BYTES)).toBe(true);
    }
    expect(store.counts()).toEqual([1, 2, 0, 4]);
  }));

  it("whose digest names other bytes stores nothing, and the upload can be committed under the right one", () =>
    inStore(async (store) => {
      const { uploads } = store;
      const upload = store.upload(BYTES.subarray(0, 7));
      const rest = BYTES.subarray(7);
      const [wrong, right] = [await digestBytes(BYTES.subarray(1)), await digestBytes(BYTES)];
      expect(uploads.commit(request(upload, rest.byteLength), 0, rest, wrong, 0)).toEqual({ kind: "mismatch" });
      expect(store.counts()).toEqual([1, 1, 0, 0]);
      expect(uploads.commit(request(upload, rest.byteLength), 0, rest, right, 0)).toEqual({ kind: "stored", algorithm: "sha256" });
      expect(same((await store.blobs.get(right))!, BYTES)).toBe(true);
    }));

  it("made again stores the blob once", () => inStore(async (store) => {
    const { uploads } = store;
    const upload = store.upload(BYTES);
    const digest = await digestBytes(BYTES);
    for (const _ of [1, 2]) {
      expect(uploads.commit(request(upload, 0), 0, NONE, digest, 0)).toEqual({ kind: "stored", algorithm: "sha256" });
    }
    expect(store.counts()).toEqual([1, 2, 0, 2]);
  }));
});

describe("BlobUploads — an upload nothing writes to", () => {
  it("is removed once a day has passed since the last request that wrote to it, the longest left first", () =>
    inStore((store) => {
      const { uploads } = store;
      expect([uploads.nextExpiry(), uploads.removeAbandoned(UPLOAD_KEPT_MS)]).toEqual([null, null]);
      const written = uploads.open(REPO, 1_000);
      const left = uploads.open("uploads/left", 2_000);
      uploads.append(request(left, 3, { repo: "uploads/left" }), 0, enc("abc"), 3_000);
      expect(uploads.nextExpiry()).toBe(1_000 + UPLOAD_KEPT_MS);
      // A request's part, whole or not, and a commit each say it is in use.
      uploads.append(request(written, 9), 0, enc("part"), 4_000);
      expect(uploads.nextExpiry()).toBe(3_000 + UPLOAD_KEPT_MS);

      expect(uploads.removeAbandoned(3_000 + UPLOAD_KEPT_MS - 1)).toBeNull();
      expect(uploads.removeAbandoned(3_000 + UPLOAD_KEPT_MS)).toEqual({ repo: "uploads/left", bytes: 3 });
      expect(store.held(written)).toEqual(enc("part"));
      expect(uploads.commit(request(written, 0), 0, NONE, asDigest("0".repeat(64)), 5_000)).toEqual({ kind: "mismatch" });
      expect(uploads.nextExpiry()).toBe(5_000 + UPLOAD_KEPT_MS);
      expect(uploads.removeAbandoned(Infinity)).toEqual({ repo: REPO, bytes: 4 });
      expect([store.counts(), uploads.nextExpiry()]).toEqual([[0, 0, 0, 0], null]);
    }));

  it("is not kept by a request the store refuses, which wrote nothing to it", () => inStore(({ uploads }) => {
    const upload = uploads.open(REPO, 1_000);
    uploads.append(request(upload, 5, { maxBytes: 4 }), 0, enc("12345"), 9_000);
    uploads.append(request(upload, 1, { repo: "uploads/other" }), 0, enc("1"), 9_000);
    uploads.append(request(upload, 1, { begins: 1 }), 0, enc("1"), 9_000);
    expect(uploads.nextExpiry()).toBe(1_000 + UPLOAD_KEPT_MS);
  }));
});

it("BlobUploads refuses a table prefix that is no plain name", () => inStore(({ blobs }) => {
  const storage = {} as DurableObjectStorage;
  expect(() => new BlobUploads(storage, blobs, "t; DROP TABLE t_blobs")).toThrow(/prefix/);
}));
