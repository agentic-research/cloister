### 2026-12 — A disclosed row carries the request its peer signed

- An attestation row keeps the request its lease signed: the canonical
  request bytes the gate verified, in BlobStore under their SHA-256, which
  the row names (`request_hash`). `bead_create` puts them there before the
  bead's bytes and before any row, and a pending attestation keeps the
  digest for the row its retry writes
  ([ADR-0007](docs/adr/0007-interlace-substrate.md), amended 2026-12-24).
- `GET /interlace/peers/{fp}` serves each attestation record with that
  request (`request_hash`, `request_b64`), and the peer's lease-counter row
  in a `lease_counter` record after the header. It answers a peer that has
  an attestation row, a pending row or a counter row. A page's records join
  it while the request bytes it then carries are at most 4 MiB, the first
  whatever its size, and `next_cursor` starts the next page.
- [interlace-spec 0.2.0-draft `DISCLOSURE.md`](interlace-spec/0.2.0-draft/DISCLOSURE.md)
  specifies the records and how a verifier checks one: with a master key it
  holds, which it compares the header's with; the record's certificate under
  that key; the signature over the request under the certificate's key; and
  the request's timestamp within the certificate's window. Its vector is
  built from 0.1.0's, and lists the pages and records each step refuses.
  0.1.0's README (erratum 6) and `wire/disclosure-jsonl.md` say what a row's
  `sig` covers.
- The trust store adds `request_hash` to a table made before it, and adds
  each column its tables lack before the schema's statements run.
- `BlobStore.getWithin` reads a list of blobs in one call, up to a byte
  bound, and `base64Encode` writes its text a run of bytes at a time.
