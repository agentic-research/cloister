### 2026-12 — A release download asks again after a failed transfer, and a run fetches each generator once

- **A download of a pinned ley-line-open asset asks for it again after a
  transfer that fails** (`cloister-ca2582`). `cli/lib/runtime/llo-release.mjs`
  fetches the schema-bridge generators, the Worker's wasm modules and the
  microVM worker, and it asked once: one answer that was no success failed
  `task lint`, as a 504 from GitHub's release server did in CI. It now asks
  three times more, after one, two and four seconds, as the workflow's own
  download of a pinned GitHub release asset does (`curl --retry 3
  --retry-all-errors`, [`ci.yml`](.github/workflows/ci.yml)), with curl's
  waits. A transfer fails when no answer arrives, when the answer is no
  success, and when its body is cut short. A body that arrives whole is never
  asked for again, so a digest that is not the pinned one still fails at once.
  A stop ends a wait, and a download that fails says what each request was
  answered.
- **One run fetches each generator once.** Each drift check that runs a
  generator depends on `schema-bridge:build`, and Task ran it again for each,
  so one `task lint` asked the release for each generator several times at
  once. It is `run: once` now, as `worker:wasm` and `tool-schemas` are.
  `gen/test/fetch-schema-bridge.test.mjs` holds it to that, and every task
  that runs a generator to depending on it.
- **The registry probe and the release download say what failed with one
  function**, `rejectionDetail`
  ([`cli/lib/rejection-detail.mjs`](cli/lib/rejection-detail.mjs)), moved out
  of the probe.
