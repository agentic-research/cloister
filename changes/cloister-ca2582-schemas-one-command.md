### 2026-12 — One command writes every file generated from the schemas

- `task schemas` writes every file generated from the schemas in `manifest/`: the
  zod, the JSON Schemas, the published `cluster.toml` schema and the Go types.
  It takes the place of `cluster:zod`, `cloister:zod`, `cluster:jsonschema`,
  `cluster:toml:schema`, `cluster:go` and `cli:schema`, which each wrote some.
- `schemas:check`, in `task lint`, holds those files to the schemas, and
  `schemas:go:check`, in CI, the Go types. The drift check each of the older
  tasks had is gone with it.
- One script, `gen/schema-bridge.mjs`, runs LLO's generators and names the files
  they write. The same shell stood in eight tasks.
- `cli:schema:check` holds the format versions of the command's JSON outputs
  alone, and reads their shapes from `schema/cli.schema.json`.
- `task schema-bridge:build` is gone: the script fetches a generator when it is
  not there yet.
