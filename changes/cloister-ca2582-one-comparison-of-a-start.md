### 2026-12 — what a workload is started with is compared in one module (`cloister-ca2582`)

`cloister inspect --env` holds what a workload runs to what its bundle declares:
its image, its command and arguments, its variables and its limits (ADR-0074
§4). That comparison is a module of its own now,
`cli/lib/cluster/bundle-start.mjs`. It takes the declaration and what a workload
runs, and knows nothing of a Terraform plan, so another command that reads a
workload can hold it to the same. `inspect` says what it said.
