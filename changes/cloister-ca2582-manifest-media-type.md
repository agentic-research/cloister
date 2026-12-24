### 2026-12 — A manifest is served as what it was pushed as

- The OCI registry keeps the media type each manifest is pushed as, and serves
  the manifest as that type. An image index that names no type itself was
  served as an image manifest
  ([ADR-0029](docs/adr/0029-oci-per-repo-membership-boundary.md), amended
  2026-12-24).
- A push says what its manifest is: by its `Content-Type`, or by the
  manifest's `mediaType` when it has none. One that says neither, whose two
  differ, or whose type is not a JSON one is refused with 400 and
  `MANIFEST_INVALID`, and so is a manifest that is not a JSON object.
- A manifest pushed before this is served as the JSON media type it names
  itself, or as an image manifest. Push it again and its type is kept.
