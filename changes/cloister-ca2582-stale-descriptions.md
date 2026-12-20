### 2026-12 — Descriptions that named a gate, a path or a request that is not there

- Four task descriptions said where a drift check runs, and were wrong.
  `cluster:go` and `cluster:go:check-drift` named the `cloister-schema-go`
  workflow, which checks another Go surface (`clients/go/cloister-schema/`):
  the check runs in `generated-drift`. `identity:zod` and `identity:go` said
  "NOT a verify gate yet": `identity:zod:check-drift` is in `task lint`, and
  `identity:go:check-drift` runs in `generated-drift`.
- Three hints told a reader to pass `--force` to a task: the drift workflow's
  two error lines, and `gen/llo-bump.mjs`. None of the three tasks has a
  `status:` or a `sources:` for it to override.
- `GETTING-STARTED.md` said `task lint` runs "tsc + worker tests + plugin
  tests (fast — ≤2s)", and gave three commands to run without Task, one of
  them over `hooks/test/`, which does not exist. It says what the gate runs,
  and the command for the Node tests is `node bin/cloister.mjs dev test --dir .`.
- `cli/lib/cluster/cluster-to-toml.mjs` and `toml-to-cluster.mjs` cited the
  pipeline's plan at the path it left when it shipped.
- The multi-tenant recipe asked for a tenant by name with
  `curl --resolve alice.cluster.example:8787:127.0.0.1 https://alice.cluster.example/anything`.
  `--resolve` there names port 8787 and the URL is port 443's, so curl did not
  use it, and the router listens for plain HTTP. The URL is
  `http://alice.cluster.example:8787/anything`.
