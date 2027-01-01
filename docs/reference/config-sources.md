# Config sources & resolution order

cloister reads configuration from several sources depending on how it's run.
Historically their precedence was implicit, and one overlap silently turned the
lease gate off (cloister-d2db6d). This doc is the source of truth for **which
source wins**, and which one should *own* each binding.

Related: ADR-0053 (lease-gate authority resolution), ADR-0042 (dev-mode seams),
ADR-0058 (a vault service names the secret that holds its key). Enforcement:
`task config:check` (`cli/lib/dev/config-sources.mjs`), part of `task lint`.

## The sources

| Source | Committed? | Read by | Holds |
|---|---|---|---|
| `wrangler.toml [vars]` | yes | Cloudflare (prod), `wrangler dev` **and** the worker tests | each setting of the gateway, empty where a deployment gives the value; no secret |
| `config.capnp` bindings | yes | `cloister cluster generate` (`task cluster:toml`), which renders `gateway/config.capnp` from it and `cluster.toml`, the config `workerd serve` serves (the image, `task serve:local`) | the workerd launch surface: every binding the gateway's code reads whatever the cluster, with no address or URL in it (the placement gives each address at launch, ADR-0075 §14); a connection's binding is written from `cluster.toml` |
| `.env.local` | no (gitignored) | `wrangler dev`, named it by every launch (`task dev`, `cloister run`, `task cluster:dev`) | dev `VAULT_KEK_SOURCE` + `DEV_VAULT_KEK`, optional `INTERLACE_ROOT_PUBKEY`, and any other value of yours |
| a run's `gateway.env` | no (outside the checkout) | `wrangler dev`, named it after `.env.local` by `cloister run` | the ADR-0042 dev-mode seams (`CLOISTER_MODE=dev`, `DEV_CA_MASTER`, …), and the binding each vault service names for its key (`ANTHROPIC_API_KEY`, …), every one, an unused one empty |
| prod secrets | no | Cloudflare (prod), given each by `wrangler secret put` or the dashboard | `RECEIPT_SIGNING_KEY`, the binding each vault service names for its key, and the variable an `env://` `VAULT_KEK_SOURCE` names |

No launch reads a `.dev.vars`, and the checkout holds none: see below.

## Resolution order — the load-bearing rule

The two runtimes resolve differently. This is the part that bit us:

### `wrangler dev` (`task dev`, `cloister run`, `task cluster:dev`)

```
--var  >  the run's gateway.env  >  .env.local  >  wrangler.toml [vars]
```

Each launch names the files `wrangler dev` binds (`--env-file`, by absolute
path; `cli/lib/dev/wrangler-env-files.mjs`), and wrangler binds those alone, a
later file's value over an earlier one's and every file's over `[vars]`. A run
names `.env.local` and then its own file; every other launch names
`.env.local` alone, and `task smoke` names an empty file of its own. Each file
named exists, since the Node that runs wrangler ends at one that does not:
`task dev` and `cloister run` refuse a checkout with no `.env.local`, and
`task cluster:dev` names an empty file there, `/dev/null`, and says so in its
plan. Each launch gives wrangler three settings over the shell's,
`CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=true`,
`CLOUDFLARE_INCLUDE_PROCESS_ENV=false` and an empty `DOTENV_KEY`, so the shell
can neither turn the files off, nor have wrangler bind its own variables, nor
have it bind an encrypted vault, `<file>.vault`, in a file's place: a value
reaches the Worker only from a file it is named, as the file writes it, or as
a `--var`. A launch refuses a file with a vault beside it, since a file it
names can set `DOTENV_KEY` before wrangler reads the next.
`cli/test/dev/wrangler-env-files.test.mjs` holds this to wrangler's own reader.

Each launch also turns off wrangler's local explorer, a page at the gateway's
own port that reads and changes the gateway's stores. To have it under
`task dev`, `cloister dev serve` or `task cluster:dev`, set
`X_LOCAL_EXPLORER=true` in the shell. A run takes no such setting
([ADR-0042](../adr/0042-turnkey-harness-dev-run.md)).

Named no file, wrangler chooses: `.dev.vars` when one exists, else `.env` and
`.env.local`. So what it bound once turned on which files existed: the
`.dev.vars` a run wrote dropped every value of `.env.local`, the vault's key
among them, and an `INTERLACE_ROOT_PUBKEY` there fell back to
`wrangler.toml`'s `= ""` default, which silently disabled the gate
(cloister-d2db6d). No launch reads a `.dev.vars` now, and a run keeps its
variables outside the checkout. A `wrangler dev` started by hand still binds
one in place of `.env.local`, and an old run's may hold what it gave the
gateway, so `task config:check` (part of `task lint`) fails on a `.dev.vars` in
the checkout, and `task dev` and `cloister run` refuse to start beside one,
naming the file and nothing in it.

The run's file is written as wrangler reads it: each value quoted, each `$`
escaped. One wrangler would read as something else is refused before anything
is minted, naming the variable and never its value. wrangler also loads each
file it is named into the environment of its own process, which it starts
workerd with; the Worker reads only what is bound.

### `workerd serve` (`task serve:local`)

Serves `gateway/config.capnp`, which `task cluster:toml` renders from
`config.capnp` and `cluster.toml`, with the code `task build:local` builds into
`dist/cloister` (ADR-0090 §1, §2); no env file is involved. Each external service's
address is given at launch, on workerd's command line (`dev/serve-local.mjs`,
ADR-0075 §14), and the authority of each in `CLOISTER_AUTHORITIES`, without
which the gateway stops at start (§18). `CLOISTER_NAMES` is empty: this gateway
is reached by an address and has no name on a network (§18). A configuration
value reaches the
gateway only when `cloister-router` declares it in `cluster.toml` (ADR-0090
§5). A literal is given as written. A secret is the value of the variable
compose reads it from, in the shell that runs the task, and the run stops
while that variable is unset or empty (ADR-0074 §4). Nothing else of the
shell's environment is given, but for `SSL_CERT_FILE` and `SSL_CERT_DIR`,
each when it is set and not empty: they say where this host keeps the
certificates the gateway checks an `https://` upstream against, in place of
the file and the directory workerd has built in (`/etc/ssl/cert.pem`,
`/etc/ssl/certs`; ADR-0013, amended 2026-12-20).

`task cluster:dev` runs the gateway through `wrangler dev`, so the rule
above it applies there: it passes each literal `cloister-router` declares as
`--var`, and a secret is read from `.env.local`, under the env row's name.

### The worker tests (`task test`)

```
vitest.config.ts's bindings  >  wrangler.toml [vars]
```

The tests `task test` runs, and `task lint` with them, run the gateway's
Worker in Miniflare, through Cloudflare's vitest pool, which reads
`wrangler.toml` with wrangler and names it no file to bind. So wrangler would
choose as above: a `.dev.vars` beside the config, else `.env` and
`.env.local`, and the shell's variables where the shell says so. The pool is
given the checkout's `wrangler.toml` linked into a directory of its own, made
for the test process and removed when it exits, and wrangler is told to read
no `.env` file (`dev/worker-test-config.mjs`). So the test Worker is bound
`[vars]` and the bindings `vitest.config.ts` declares over them, and nothing a
file or the shell holds: the tests need no bootstrap, and an `.env.local`
changes none of them. The same process gives Miniflare's `Request.cf` its own
placeholder, never one fetched from Cloudflare, has wrangler write no log, and
has the pool start no remote session, whatever `wrangler.toml` declares.
`dev/test/worker-test-config.test.mjs` holds each to wrangler's and
Miniflare's own readers.

### Cloudflare (prod)

```
wrangler deploy --var  >  wrangler.toml [vars]
```

A deployment gives each setting its value in one of the two. A secret is in
neither. `wrangler secret put` gives it to the deployed Worker, and a deploy
keeps it, unless it binds a value of the same name, which takes the secret's
place though it is empty. wrangler says so in a check of its own, which it runs
only when it is interactive or given `--strict`. So `[vars]` has no entry for a
secret, and `lint:binding-parity` refuses one (ADR-0090 §5, amended
2026-12-29). `.env.local` and a run's file never exist in prod.

## Ownership: one source of truth per binding (cloister-21f273)

The requirement is that **each binding has one owner** — no silent
config-vs-env override dups:

- **Dev mode is a run's, and so is the key of the vault service its harness
  uses.** A run's file sets every dev-mode name the gateway reads
  (`CLOISTER_MODE` and each `DEV_*`), and the binding that service names for its
  key, which is empty in audit, so a value of one in `.env.local` never reaches
  a run. Every other key is `.env.local`'s, another vault service's among them
  (ADR-0042, amended 2026-12-31).
  `cli/test/harness/run-variables.test.mjs` holds the names to the ones
  TypeScript's checker finds the gateway reading, and to the declaration's.
- **The `= ""` entries of `wrangler.toml [vars]` are settings a deployment
  gives a value**, there or as `--var`. An empty value never means "off" on a
  gated path — ADR-0053 makes the lease gate fail **closed** unless
  `CLOISTER_MODE=dev` is explicit (cloister-21e42e).

- **A secret is the deployment's store's**: `wrangler secret put` on
  Cloudflare, and under workerd the store of the placement, which an env row
  of the gateway's host names (ADR-0074 §4). No committed file holds one.
