### 2026-12 — wrangler dev binds the files a launch names, and a run's variables are its own

- **Every launch names the files `wrangler dev` binds**
  ([ADR-0042](docs/adr/0042-turnkey-harness-dev-run.md), amended
  2026-12-22), by absolute path, with two of wrangler's settings over the
  shell's, `CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=true` and
  `CLOUDFLARE_INCLUDE_PROCESS_ENV=false`, so wrangler binds those files
  alone and no variable of its own process (`cli/lib/dev/wrangler-env-files.mjs`).
  `task dev`, `task cluster:dev` and the cold-start bench name the checkout's
  `.env.local`, `task smoke` an empty file of its own, and `cloister run`
  `.env.local` and then the run's own file. Named no file, wrangler bound
  `.dev.vars` in place of `.env.local` whenever one existed, so a run dropped
  every value of `.env.local`, the vault's key among them.
- **A run gives the gateway its variables in a file of its own**,
  `gateway.env`, readable by the operator alone, in a directory of the run's
  own beneath `~/.local/state/cloister/harness-runs/`
  (`$CLOISTER_STATE_DIR/harness-runs/` when that is set), and removes the
  directory when it ends. It had written them into `.dev.vars` in the
  checkout. No grant of a confined run reaches the runs directory, and a
  `--repo` that holds it is refused. `--setup-only` removes what it writes.
- **A run writes every dev-mode name the gateway reads**, one its mode does
  not use empty, which the gateway reads as unset, and each value as
  wrangler's reader reads it back. One that reader would read as another is
  refused before anything is minted, naming the variable. The vault's seed
  is the JSON the vault parses: written as a quoted JSON string, it reached
  the vault with its quotes still escaped, and a custody run seeded nothing.
- **A `.dev.vars` in the checkout is refused** by `task dev`, `cloister run`
  and `config:check`, which `task lint` runs, naming the file and nothing in
  it. `config:check` had compared the two files' values.
- `cli/test/dev/wrangler-env-files.test.mjs` holds the writer and the
  settings to wrangler's own reader, through `getPlatformProxy`, with the
  strings of `cli/test/fixtures/awkward-strings.mjs` and of dotenv's syntax;
  `cli/test/harness/run-variables.test.mjs` holds the names to the ones
  TypeScript's checker finds the gateway reading, and the file's place,
  modes and removal.
