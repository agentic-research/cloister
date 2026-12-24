### 2026-12 — A command of the checkout's is a task

- `package.json` names no script. Its `dev` ran `wrangler dev` with no config
  and no environment file named, where `task dev` names both
  ([ADR-0042](docs/adr/0042-turnkey-harness-dev-run.md)); its `type-check` was
  the first part of `task type-check`; and nothing ran either, or its `deploy`.
- The guide's deploy command names the config it deploys.
