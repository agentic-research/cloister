// SPDX-License-Identifier: AGPL-3.0-or-later
//
// BlobStore — Durable Object holding the cluster-singleton content-addressed
// blob substrate.
//
// Per ADR-0003 phase 1 (content-addressed storage) + ADR-0012 (cross-DO
// transactional consistency via content-addressed handoff): when a state-
// boundary write happens, the canonical bytes go to BlobStore FIRST,
// idempotently, and only then do BeadStore (per-repo) and TrustStore
// (singleton) write rows referencing the resulting digest. Failure between
// steps is recoverable because BlobStore's `put` is idempotent — the same
// bytes always produce the same digest, so a retry of step 1 cannot create
// a divergent blob.
//
// Keying: SINGLETON per cluster, reached via
// `env.BLOB_STORE.idFromName("cluster")` — same convention as TrustStore.
// One BlobStore for the whole cluster keeps the content-addressed property
// global: any blob put by any caller is reachable by digest from any other
// caller. (Per-repo BlobStores would partition reachability and break the
// monoid axiom in ADR-0003.)
//
// API surface (RPC, via `extends DurableObject`):
//   - put(bytes)    -> Digest         (idempotent)
//   - get(digest)   -> Uint8Array | null
//   - getWithin(entries, maxBytes) -> Array<Uint8Array | null>
//                                     (blobs in order, within a byte bound)
//   - size(digest)  -> number | null  (a blob's length, none of it read)
//
// workerd refuses a call that carries more than 32 MiB, so a blob that may be
// larger crosses in parts of at most BLOB_PART_SIZE, a call to each (ADR-0003,
// amended 2026-12-25):
//   - read(digest, at) -> { size, bytes } | null
//                                     (the part that begins at a byte)
//   - openUpload(repo) -> string      (an upload to write, by its name)
//   - appendUpload(write, offset, bytes)         -> Appended
//   - commitUpload(write, offset, bytes, digest) -> Committed
//   - dropUpload(upload, repo)
//
// The blob methods delegate to `WorkerdBlobStore` (src/storage/workerd.ts)
// and the upload ones to `BlobUploads` (src/storage/blob-uploads.ts), which
// carry the actual SQLite-backed implementation. This DO is the addressing
// wrapper — it adds a binding, a singleton key, the clock, and the alarm that
// removes an upload nothing writes to; the storage substrate underneath is
// the same one tested in test/storage/workerd.test.ts and
// test/storage/blob-uploads.test.ts.

import { DurableObject } from "cloudflare:workers";
import type { Env } from "./types.ts";
import { logEvent } from "./obs/log.ts";
import { type BlobPart, WorkerdBlobStore } from "./storage/workerd.ts";
import { type Appended, BlobUploads, type Committed, type UploadWrite } from "./storage/blob-uploads.ts";
import type { Digest } from "./storage/types.ts";

/**
 * The cluster's one BlobStore (ADR-0012, cloister-960f68), reached by the
 * one name every caller uses, and typed by this class. Env cannot type
 * BLOB_STORE so: this class is a feature's, and the workerd driver that
 * declares Env imports no feature (lint/layers.mjs). So the stub is typed
 * here, once, by the class, and its methods are the class's own.
 */
export function blobStoreStub(env: Env): DurableObjectStub<BlobStore> {
  return env.BLOB_STORE.get(env.BLOB_STORE.idFromName("cluster")) as DurableObjectStub<BlobStore>;
}

export class BlobStore extends DurableObject<Env> {
  private readonly inner: WorkerdBlobStore;
  private readonly uploads: BlobUploads;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.inner = new WorkerdBlobStore(ctx.storage, "store");
    this.uploads = new BlobUploads(ctx.storage, this.inner, "store");
    // No method runs before the alarm is set for the uploads a start finds.
    ctx.blockConcurrencyWhile(() => this.bringAlarmForward());
  }

  /**
   * Idempotent write. Same bytes → same digest, no double-row. For content
   * one call carries: more than that is an upload.
   *
   * Callers should pass canonical bytes (see src/storage/bead-canonical.ts)
   * for any value whose digest must be reproducible from a struct rather
   * than from a specific encoder. The DO does NOT canonicalize — it hashes
   * exactly the bytes it was handed. That keeps the digest-to-bytes map
   * one-to-one and lets callers verify offline.
   */
  async put(bytes: Uint8Array, key?: Digest): Promise<Digest> {
    // Awaited, since a put under a key may have failed by the time it returns,
    // and workerd reports a rejection with no handler by the next microtask.
    return await this.inner.put(bytes, key);
  }

  /** Read bytes by digest, or null if absent. For a blob one call carries: `read` reads any. */
  async get(digest: Digest): Promise<Uint8Array | null> {
    return this.inner.get(digest);
  }

  /**
   * The part of a blob that begins at byte `at`, no further than `end` where
   * the caller names one, and how long the whole is (`WorkerdBlobStore.read`),
   * or null if absent. A blob does not change, so a reader that asks for one
   * part after another reads one blob, whatever happens to the store between.
   */
  read(digest: Digest, at: number, end?: number): BlobPart | null {
    return this.inner.read(digest, at, end);
  }

  /**
   * Read blobs in order within a bound on their bytes, in one call
   * (`WorkerdBlobStore.getWithin`): the first whatever its size, each next
   * while the bytes returned stay within `maxBytes`. The disclosure page
   * reads the requests its rows name this way.
   */
  async getWithin(
    entries: ReadonlyArray<Digest | null>,
    maxBytes: number,
  ): Promise<Array<Uint8Array | null>> {
    return this.inner.getWithin(entries, maxBytes);
  }

  /**
   * How many bytes the blob `digest` names holds, or null if absent. None is
   * read, so a caller that wants a blob's length and not the blob asks this:
   * the registry does, for a HEAD.
   */
  async size(digest: Digest): Promise<number | null> {
    return this.inner.size(digest);
  }

  /** Begin an upload for a repository, and name it. */
  async openUpload(repo: string): Promise<string> {
    const upload = this.uploads.open(repo, Date.now());
    await this.bringAlarmForward();
    return upload;
  }

  /** Add part of a request's body to an upload (`BlobUploads.append`). */
  appendUpload(write: UploadWrite, offset: number, bytes: Uint8Array): Appended {
    return this.uploads.append(write, offset, bytes, Date.now());
  }

  /** Make an upload the blob `digest` names, if it does (`BlobUploads.commit`). The upload is left for `dropUpload`. */
  commitUpload(write: UploadWrite, offset: number, bytes: Uint8Array, digest: Digest): Committed {
    return this.uploads.commit(write, offset, bytes, digest, Date.now());
  }

  /** How many bytes an upload of a repository's keeps, or null when it has no such upload. */
  uploadKept(upload: string, repo: string): number | null {
    return this.uploads.kept(upload, repo);
  }

  /** End an upload of a repository's, with its bytes. Answers whether it had one. */
  dropUpload(upload: string, repo: string): boolean {
    return this.uploads.drop(upload, repo);
  }

  /** Set the alarm for when the next upload is abandoned, unless it is set for sooner. */
  private async bringAlarmForward(): Promise<void> {
    const wanted = this.uploads.nextExpiry();
    if (wanted === null) return;
    const set = await this.ctx.storage.getAlarm();
    if (set === null || wanted < set) await this.ctx.storage.setAlarm(wanted);
  }

  /**
   * Remove an upload nothing has written to for a day, and set the alarm for
   * the next. One to a run, so other calls go between two. A run finds none
   * when a request has written to the upload it was set for since.
   */
  override async alarm(): Promise<void> {
    const removed = this.uploads.removeAbandoned(Date.now());
    if (removed !== null) {
      logEvent("info", { target: "blob_store", op: "alarm", outcome: "abandoned_upload_removed", ...removed });
    }
    await this.bringAlarmForward();
  }

  // No inbound HTTP — BlobStore is a pure cross-bundle RPC target.
  override async fetch(_request: Request): Promise<Response> {
    return new Response("blob-store: no inbound HTTP surface", {
      status: 405,
      headers: { "content-type": "text/plain" },
    });
  }
}
