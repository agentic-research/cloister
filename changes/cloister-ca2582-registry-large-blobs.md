### 2026-12 — The registry takes and serves blobs over 32 MiB

- A blob crosses between the registry and its store in parts of at most
  8 MiB. One over 32 MiB, the most one call to a Durable Object carries,
  could be neither pushed nor pulled, though the registry admits 256 MiB
  ([ADR-0003](docs/adr/0003-content-addressed-bead-store.md), amended
  2026-12-25).
- What has arrived of an upload is held in the blob store. Any isolate of the
  gateway takes its next request, and it outlasts a restart. It goes once its
  push is recorded, or a day after its last write.
- A push that fails partway can be sent again, and so can a finalize whose
  digest does not match: the upload is as the last request that finished left
  it ([ADR-0029](docs/adr/0029-oci-per-repo-membership-boundary.md), amended
  2026-12-25).
- A manifest may hold at most 16 MiB, the size build-cache/v1 asks a provider
  to support
  ([ADR-0053](docs/adr/0053-lease-gate-authority-resolution.md), amended
  2026-12-25).
