### 2026-12 — The worker tests bind wrangler.toml's [vars] and what vitest.config.ts declares, and nothing beside them

- **The pool reads the checkout's `wrangler.toml` alone in a directory of its
  own** (`dev/worker-test-config.mjs`): made for the test process, and removed
  when it exits. It had read it through a link in `test/`, where wrangler,
  named no file to bind, bound a `test/.dev.vars`, or else `test/.env` and
  `test/.env.local`, over `[vars]`. The tracked link,
  `test/wrangler.vitest.toml`, is gone.
- **What the pool's process would take from the shell is set, before the pool
  is imported**: wrangler reads no `.env` file, so binds none of the process's
  variables, and writes no debug log under the home, which each run of the
  tests left there, the warning it logs as its module starts where the shell
  names a proxy among them; Miniflare gives `Request.cf` its own placeholder,
  where a shell's `NODE_ENV` or `CLOUDFLARE_CF_FETCH_PATH` had it fetched from
  Cloudflare and kept on disk. The pool starts no remote session
  (`remoteBindings: false`), whatever `wrangler.toml` declares. Both vitest
  configs take the pool from `dev/worker-test-config.mjs`, which imports it
  once the settings are set.
- `dev/test/worker-test-config.test.mjs` holds each to wrangler's and
  Miniflare's own readers, run with a shell that sets each of them and names a
  proxy, and the Wrangler config each vitest config gives the pool to binding
  `wrangler.toml`'s `[vars]` alone and leaving nothing behind.
  `lint/test/tracked-text.test.mjs` reads a tracked link in a fixture of its
  own.
- [Config sources](docs/reference/config-sources.md#the-worker-tests-task-test)
  says what the worker tests bind.
