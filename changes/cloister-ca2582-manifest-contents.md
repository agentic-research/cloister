### 2026-12 — A manifest names what its repository holds

- The OCI registry takes a manifest once its repository holds each content the
  manifest names: an image manifest's config and layers, and an index's
  entries. One that names a content the repository does not hold is refused
  with 400 and `MANIFEST_BLOB_UNKNOWN`, one error for each, up to 100. The
  registry had taken it, and a pull of it failed at the first content that was
  not there ([ADR-0029](docs/adr/0029-oci-per-repo-membership-boundary.md),
  amended 2026-12-25). Push what a manifest names to the same repository
  first, as `docker buildx` and build-cache/v1's producers do.
- A manifest that names a content by anything but a descriptor with a
  `sha256:<64 hex>` digest is refused with 400 and `MANIFEST_INVALID`.
- A blob or a manifest over the registry's bound is answered 413 with
  build-cache/v1's `BLOB_TOO_LARGE`. It was `SIZE_INVALID`, which is OCI's code
  for content that is not the length its client said.
