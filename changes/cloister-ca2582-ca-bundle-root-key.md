### 2026-12 — getCABundle requires the root key it verifies a bundle with

- **`getCABundle` takes the cluster's root key on every call**
  (`src/storage/ca-bundle-cache.ts`): its options' type requires the key, an
  empty one is refused before anything is read, cached or fetched, and its
  third argument is its options alone, the refresh window among them. Its one
  caller, `resolveCABundle`, already passed the key.
- **The cache tests verify as the gateway does**: each bundle is signed by one
  root, and each call pins its key.
