### 2026-12 — semver 7.8.6 in the test toolchain

- `semver` moves from 7.8.5 to 7.8.6, for GHSA-rfgr-cjwv-66j6 (moderate):
  parsing a range can take time that grows faster than its length. Two
  tests read Node and package ranges with it
  (`lint/test/node-range.test.mjs`, `cli/test/generated-typescript.test.mjs`),
  and sharp, which wrangler's miniflare installs, reads its own. sharp's range
  admits 7.8.6, so the lockfile holds one semver.
