### 2026-12 — A blob's chunks are written in one transaction

- `BlobStore.put` writes a blob over 1 MiB as its chunks, all in one
  transaction, so a put that fails leaves none of the blob.
- `WorkerdBlobStore` takes a Durable Object's `storage`, not its `sql`.

Threat model §13.4.
