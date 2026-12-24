### 2026-12 — A HEAD is answered as its GET

- Every page the gateway answers a `GET` of, but a disclosure, answers a
  `HEAD` too, with the same status and fields, the content's length among
  them: `/health`, the discovery index, the identity bridge's documents, the
  epochs of the gateway's receipt keys, and the MCP registry's listing. A
  `HEAD` of one was answered 404
  ([ADR-0002](docs/adr/0002-edge-router-protocol-agnostic-backends.md),
  amended 2026-12-24).
- The OCI registry's `HEAD` of a manifest gives the manifest's own media type,
  where it gave an image manifest's of an image index too, and its `HEAD` of a
  manifest or a blob gives the length.
- A client that names a manifest or a blob it holds (`If-None-Match`) is
  answered 304, and sent none of it
  ([ADR-0029](docs/adr/0029-oci-per-repo-membership-boundary.md), amended
  2026-12-24).
