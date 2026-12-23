### 2026-12 — One function reads a backend's tools, whatever its kind

- The tools a backend declares were read kind by kind in four places: the
  manifest's checks (`src/manifest/check.ts`), the interlace index and the
  identity bridge's capability list (two copies of one function, in
  `src/routes/well-known.ts` and `src/routes/well-known-identity.ts`), and a
  test. The two copies listed no tools for a kind they did not know. They now
  read them with `backendTools` (`src/manifest/spec.ts`), which every kind
  reaches and which refuses a backend of a kind the gateway does not read, so
  a kind the gateway's types add fails to compile until it is read.
