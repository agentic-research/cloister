### 2026-12 — A blob in the registry is read in part

- A client whose pull of a blob breaks off can go on from where it was. A `GET`
  that asks for one range of the blob (`Range: bytes=<first>-<last>`,
  `<first>-` or `-<length>`) is answered 206 with those bytes, and its
  `Content-Range` says which they are
  ([ADR-0029](docs/adr/0029-oci-per-repo-membership-boundary.md), amended
  2026-12-26). The registry had sent the whole blob each time.
- A range that holds none of the blob's bytes is refused with 416, which says
  how long the blob is.
- A range of another content (`If-Range`), several ranges, and a range in
  another unit are answered with the whole blob.
- A blob's 200 and 206 say `Accept-Ranges: bytes`. A manifest is sent whole, as
  before.
