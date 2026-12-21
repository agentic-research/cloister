### 2026-12 — vite 7.3.8 in the test toolchain

- `vite` moves from 7.3.7 to 7.3.8, for GHSA-p4f5-76q4-ffq7 (critical): a
  development server exposed to the network permits remote code execution.
  vitest is the one program here that runs vite, in the tests; the Worker
  ships none of it. vitest and `@vitest/mocker` resolve the release
  `package.json` names, so the lockfile holds one vite.
