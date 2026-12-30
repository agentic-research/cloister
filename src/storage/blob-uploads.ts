/**
 * Uploads: content on its way to being a blob (ADR-0003, amended 2026-12-25).
 *
 * One call to a Durable Object carries at most 32 MiB, and a client may push
 * a blob over several requests, so a large one reaches the store in parts. An
 * upload is what has arrived of one. It is held in the store's own object,
 * apart from its blobs, so it outlasts the isolate that began it, and it
 * becomes a blob in one step or not at all.
 *
 * Tables (created on first use, idempotent):
 *
 *   <prefix>_uploads       (id TEXT PRIMARY KEY, repo TEXT, kept INTEGER,
 *                           writer TEXT, touched_at INTEGER)
 *   <prefix>_upload_chunks (id TEXT, seq INTEGER, bytes BLOB,
 *                           PRIMARY KEY (id, seq))
 *
 * `kept` is how many of an upload's bytes finished requests left. Rows that
 * hold more than that hold what a request still writing has sent so far, or
 * what one that failed did, and the next request writes over them.
 */

import { joined } from "../wire/bytes.ts";
import { type Content, type DigestAlgorithm, algorithmOf } from "./canonical.ts";
import type { Digest } from "./types.ts";
import {
  BLOB_CHUNK_SIZE,
  type BlobStorage,
  ChunkTable,
  type WorkerdBlobStore,
  assertSafePrefix,
  chunksOf,
} from "./workerd.ts";

/** One request's writing of an upload: its body goes to the store in one or more parts, in order. */
export interface UploadWrite {
  /** The upload, as `open` named it. */
  readonly upload: string;
  /** The repository the request names. Another repository's upload is unknown to it. */
  readonly repo: string;
  /** The request, by a name no other has. */
  readonly writer: string;
  /** How many bytes the request's whole body holds. */
  readonly length: number;
  /** Where in the upload the request says its body begins, or null when it does not say. */
  readonly begins: number | null;
  /** The most the upload may hold. */
  readonly maxBytes: number;
}

/** Why a part was not taken. */
export type UploadRefusal =
  /** The repository has no such upload. */
  | { readonly kind: "unknown" }
  /** Another request began to write the upload after this one did. */
  | { readonly kind: "superseded" }
  /** The request says its body begins elsewhere than where what the upload keeps ends, which is at `size`. */
  | { readonly kind: "misplaced"; readonly size: number }
  /** The request would take the upload past what it may hold. */
  | { readonly kind: "over" };

/** `size` is how many bytes the upload holds with the part. */
export type Appended = { readonly kind: "appended"; readonly size: number } | UploadRefusal;

export type Committed =
  | { readonly kind: "stored"; readonly algorithm: DigestAlgorithm }
  /** The digest names other bytes. */
  | { readonly kind: "mismatch" }
  | UploadRefusal;

/** How long an upload is held once no request writes to it. */
export const UPLOAD_KEPT_MS = 24 * 60 * 60 * 1000;

/** Where a part goes: the chunk it begins in, and that chunk's bytes before it with the part's after them. */
interface Placed {
  readonly kind: "placed";
  readonly first: number;
  readonly tail: Uint8Array;
  /** How many bytes the upload holds with the part. */
  readonly size: number;
}

export class BlobUploads {
  private readonly storage: BlobStorage;
  private readonly blobs: WorkerdBlobStore;
  private readonly uploads: string;
  private readonly chunks: ChunkTable;

  /** Uploads whose commits write to `blobs`, in the same object's storage. */
  constructor(storage: BlobStorage, blobs: WorkerdBlobStore, prefix: string = "store") {
    assertSafePrefix(prefix);
    this.storage = storage;
    this.blobs = blobs;
    this.uploads = `${prefix}_uploads`;
    storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${this.uploads} (
         id         TEXT PRIMARY KEY,
         repo       TEXT NOT NULL,
         kept       INTEGER NOT NULL,
         writer     TEXT,
         touched_at INTEGER NOT NULL
       )`,
    );
    storage.sql.exec(`CREATE INDEX IF NOT EXISTS ${this.uploads}_touched_at ON ${this.uploads} (touched_at)`);
    this.chunks = new ChunkTable(storage.sql, `${prefix}_upload_chunks`, "id");
  }

  /** Begin an upload for `repo`, and name it. The name is random, so a client that was not told it cannot guess it. */
  open(repo: string, nowMs: number): string {
    const id = crypto.randomUUID();
    this.storage.sql.exec(
      `INSERT INTO ${this.uploads} (id, repo, kept, writer, touched_at) VALUES (?, ?, 0, NULL, ?)`,
      id,
      repo,
      nowMs,
    );
    return id;
  }

  /**
   * Add the part of a request's body that begins at its byte `offset`. The
   * upload keeps the request's bytes once the part that ends its body is in,
   * so one that stops before then leaves the upload as it was.
   */
  append(write: UploadWrite, offset: number, bytes: Uint8Array, nowMs: number): Appended {
    return this.storage.transactionSync(() => {
      const placed = this.place(write, offset, bytes, nowMs);
      if (placed.kind !== "placed") return placed;
      this.chunks.remove(write.upload, placed.first);
      this.chunks.write(write.upload, placed.first, chunksOf(placed.tail).parts());
      if (offset + bytes.byteLength === write.length) {
        this.storage.sql.exec(`UPDATE ${this.uploads} SET kept = ? WHERE id = ?`, placed.size, write.upload);
      }
      return { kind: "appended", size: placed.size };
    });
  }

  /**
   * Make the upload the blob `digest` names, with the part that ends the
   * request's body as its end. The whole is checked against the digest and
   * its rows are written with no other call to the object between, so no
   * part of an upload is ever a blob, and nothing the digest does not name
   * is one.
   *
   * The upload is left as it was, whatever the answer: the caller ends it
   * (`drop`) once the push it is of is done, and the request that failed to
   * get there may be made again.
   */
  commit(write: UploadWrite, offset: number, bytes: Uint8Array, digest: Digest, nowMs: number): Committed {
    if (offset + bytes.byteLength !== write.length) {
      throw new RangeError(
        `an upload is committed with the part that ends the request: ` +
          `${bytes.byteLength} bytes at ${offset} do not end ${write.length}`,
      );
    }
    const placed = this.place(write, offset, bytes, nowMs);
    if (placed.kind !== "placed") return placed;
    const { first, tail, size } = placed;
    const { chunks } = this;
    const content: Content = {
      length: size,
      *parts() {
        yield* chunks.rows(write.upload, 0, first);
        yield* chunksOf(tail).parts();
      },
    };
    const algorithm = algorithmOf(digest, content);
    if (algorithm === null) return { kind: "mismatch" };
    this.blobs.store(digest, content);
    return { kind: "stored", algorithm };
  }

  /** How many bytes an upload of `repo`'s keeps, or null when it has no such upload. */
  kept(upload: string, repo: string): number | null {
    return this.row(upload, repo)?.kept ?? null;
  }

  /** End an upload of `repo`'s: its bytes go with it. Answers whether it had one. */
  drop(upload: string, repo: string): boolean {
    return this.storage.transactionSync(() => {
      const [dropped] = this.storage.sql.exec(
        `DELETE FROM ${this.uploads} WHERE id = ? AND repo = ? RETURNING id`,
        upload,
        repo,
      ).toArray();
      if (dropped === undefined) return false;
      this.chunks.remove(upload, 0);
      return true;
    });
  }

  /** When the next upload to be abandoned is, if no request writes to it before then; null when there is no upload. */
  nextExpiry(): number | null {
    const oldest = this.oldest();
    return oldest === null ? null : oldest.touchedAt + UPLOAD_KEPT_MS;
  }

  /**
   * Remove the upload no request has written to for the longest, if that is
   * UPLOAD_KEPT_MS or more. Answers whose it was and how many bytes it held,
   * or null when no upload is that old.
   */
  removeAbandoned(nowMs: number): { repo: string; bytes: number } | null {
    const oldest = this.oldest();
    if (oldest === null || nowMs < oldest.touchedAt + UPLOAD_KEPT_MS) return null;
    const bytes = this.chunks.length(oldest.id) ?? 0;
    this.drop(oldest.id, oldest.repo);
    return { repo: oldest.repo, bytes };
  }

  /** What the store records of an upload of `repo`'s, or undefined when it has no such upload. */
  private row(upload: string, repo: string): { kept: number; writer: string | null } | undefined {
    return this.storage.sql.exec<{ kept: number; writer: string | null }>(
      `SELECT kept, writer FROM ${this.uploads} WHERE id = ? AND repo = ?`,
      upload,
      repo,
    ).toArray()[0];
  }

  /** The upload no request has written to for the longest. */
  private oldest(): { id: string; repo: string; touchedAt: number } | null {
    const [row] = this.storage.sql.exec<{ id: string; repo: string; touched_at: number }>(
      `SELECT id, repo, touched_at FROM ${this.uploads} ORDER BY touched_at LIMIT 1`,
    ).toArray();
    return row === undefined ? null : { id: row.id, repo: row.repo, touchedAt: row.touched_at };
  }

  /**
   * Take the upload for a request, and say where its part goes. A request's
   * first part takes the upload from whichever had it, and begins where the
   * bytes the upload keeps end, whatever an unfinished one left after them.
   * Its later parts follow its earlier ones, while no other has taken it. A
   * request that says its body begins elsewhere takes nothing.
   */
  private place(write: UploadWrite, offset: number, bytes: Uint8Array, nowMs: number): Placed | UploadRefusal {
    if (offset + bytes.byteLength > write.length) {
      throw new RangeError(
        `an upload's part ends in its request: ${bytes.byteLength} bytes at ${offset} pass ${write.length}`,
      );
    }
    const row = this.row(write.upload, write.repo);
    if (row === undefined) return { kind: "unknown" };
    if (offset > 0 && row.writer !== write.writer) return { kind: "superseded" };
    if (write.begins !== null && write.begins !== row.kept) return { kind: "misplaced", size: row.kept };
    if (row.kept + write.length > write.maxBytes) return { kind: "over" };
    const from = row.kept + offset;
    if (offset > 0 && this.chunks.length(write.upload) !== from) {
      throw new RangeError(`an upload's part follows the one before it: ${offset} is not where that one ended`);
    }
    this.storage.sql.exec(
      `UPDATE ${this.uploads} SET writer = ?, touched_at = ? WHERE id = ?`,
      write.writer,
      nowMs,
      write.upload,
    );
    const first = Math.floor(from / BLOB_CHUNK_SIZE);
    const before = [...this.chunks.rows(write.upload, first, first + 1)]
      .map((chunk) => chunk.subarray(0, from - first * BLOB_CHUNK_SIZE));
    return { kind: "placed", first, tail: joined([...before, bytes]), size: from + bytes.byteLength };
  }
}
