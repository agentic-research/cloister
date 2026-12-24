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
// Every method delegates to `WorkerdBlobStore` (src/storage/workerd.ts)
// which carries the actual SQLite-backed implementation. This DO is the
// addressing wrapper — it adds a binding and a singleton key; the storage
// substrate underneath is the same one tested in test/storage/workerd.test.ts.

import { DurableObject } from "cloudflare:workers";
import type { Env } from "./types.ts";
import { WorkerdBlobStore } from "./storage/workerd.ts";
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

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.inner = new WorkerdBlobStore(ctx.storage, "store");
  }

  /**
   * Idempotent write. Same bytes → same digest, no double-row.
   *
   * Callers should pass canonical bytes (see src/storage/bead-canonical.ts)
   * for any value whose digest must be reproducible from a struct rather
   * than from a specific encoder. The DO does NOT canonicalize — it hashes
   * exactly the bytes it was handed. That keeps the digest-to-bytes map
   * one-to-one and lets callers verify offline.
   */
  async put(bytes: Uint8Array, key?: Digest): Promise<Digest> {
    return this.inner.put(bytes, key);
  }

  /** Read bytes by digest, or null if absent. */
  async get(digest: Digest): Promise<Uint8Array | null> {
    return this.inner.get(digest);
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

  // No inbound HTTP — BlobStore is a pure cross-bundle RPC target.
  override async fetch(_request: Request): Promise<Response> {
    return new Response("blob-store: no inbound HTTP surface", {
      status: 405,
      headers: { "content-type": "text/plain" },
    });
  }
}
