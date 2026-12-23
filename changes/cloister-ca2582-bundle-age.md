### 2026-12 — The gateway reads a CA bundle's age by its issue time

- `getCABundle` reads a bundle's age by its `issuedAt`, as notme's verifier
  does (`bundleAgeProblem`, `src/storage/ca-bundle-cache.ts`): it refuses a
  bundle issued more than `BUNDLE_MAX_AGE_MS` (5 minutes) before the
  gateway's clock, or more than `MAX_CLOCK_SKEW_MS` after it, whether it
  fetched the bundle or holds it. A cached bundle that ages out is fetched
  again, and a fetched one that is not current fails closed with the reason
  recorded ([ADR-0007](docs/adr/0007-interlace-substrate.md), amended
  2026-12-23; threat model §5, row C.12).
- The tests' stand-in authorities issue each bundle at the clock, as notme
  does, and so does the proof worker that
  [secure-art-tools](docs/deployment/secure-art-tools.md) runs.
