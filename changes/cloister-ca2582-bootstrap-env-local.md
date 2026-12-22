### 2026-12 — Dev bootstrap adds to .env.local what it does not set, and changes nothing it sets

- **`cloister dev bootstrap` reads `.env.local` as `wrangler dev` binds it**
  ([ADR-0042](docs/adr/0042-turnkey-harness-dev-run.md), amended
  2026-12-22): with the checkout's own wrangler, by the function `wrangler dev`
  binds with, in a process of its own (`wranglerReads`,
  `cli/lib/dev/wrangler-env-files.mjs`). It had read the file with a reader of
  its own, which cut each line at its first `=`, and written it again from that
  reading, so a `NAME: value` line, a value over several lines past its first,
  and every comment were lost.
- **It adds only what the file does not set**, after what the file holds, and
  writes only when wrangler reads every value as before, each added one as
  written, and nothing more. A vault key source the file sets is kept
  ([ADR-0014](docs/adr/0014-pluggable-kek-source.md), amended 2026-12-22), and
  so are the authority's key and the actor fingerprint. A value the Worker
  cannot use is named, never shown, and nothing is written: an empty key source
  or key, a key the runtime cannot read, or a fingerprint that is not the
  key's. `INTERLACE_PUBKEY_REFRESH` is retired.
- **Each launch of `wrangler dev` also empties `DOTENV_KEY`, and refuses a file
  with `<file>.vault` beside it**: where `DOTENV_KEY` is set, dotenv reads that
  encrypted vault in the file's place, and a file wrangler is named can set it.
- `cloister dev bootstrap` exits 1 when a value stands in its way, and a stop
  signal ends it and what it started.
- `cli/test/dev/bootstrap.test.mjs` reads each file it writes with this
  checkout's wrangler, and `cli/test/dev/wrangler-env-files.test.mjs` holds
  `wranglerReads` to what `getPlatformProxy` binds, the vault refusal to a
  vault dotenv decrypts, and this checkout's `wrangler.toml` to declaring no
  `secrets`: given them, `wrangler dev` binds the names they list alone, from
  its own environment as well as the files.
