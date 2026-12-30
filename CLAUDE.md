# CLAUDE.md — project memory for Claude Code in this repo

This file is loaded into every Claude Code session that touches
cloister. Keep it short, high-signal, and current. If a section grows
past ~25 lines it probably wants to be its own ADR or doc.

## What cloister is

A v8-isolate hypervisor running on workerd. The public face is
MCP over Streamable HTTP (JSON-RPC POST, the one method `/mcp` serves:
the gateway sends no message a client did not ask for, so a GET gets 405);
inside, a typed capnp manifest
declares routes and backends; outside, the same TypeScript bundle runs
on workerd, serving the config its cluster directory renders
(`gateway/config.capnp`), and on Cloudflare Workers in production.

**Core, drivers, features ([ADR-0081](docs/adr/0081-cloister-is-a-core-drivers-and-features.md)).**
That paragraph describes the workerd gateway, which is one driver plus the MCP
features, and today the home of most of core. Core is what every deployment
guarantees: the declaration, authority, credentials, audit, confinement policy
and content addressing. Drivers run bundles: compose, microVM and kubernetes
each place a process, and workerd runs Workers inside one
([ADR-0089](docs/adr/0089-workerd-is-a-runtime-inside-a-placed-bundle.md)).
Features build on both. `lint/layers.mjs` maps every source file
to its layer, and `task lint` refuses a file with none, an import that points
outward, and core larger than the `core-budget` in ADR-0081's frontmatter.
Give a new file the right layer. A new core file needs a reason. The budget
is a coarse ceiling, not a target; what core must do is checked by tests of
its guarantees and by the import rule. Core reads its environment through
`CoreEnv` (`src/core-env.ts`), which the workerd `Env` extends: declare a new
core need there, typed by the calls core makes, not by a platform's binding.

Read [README.md](README.md) → [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) → ADRs in
order if you're new. The ADRs are the source of truth for *why*; the
top-level docs describe *what*.

## Source-of-truth files

- **`cluster.toml`** — the declaration at the repo root: bundles, inputs,
  routes, backends and the gateway's identity. Edit this, then
  `task cluster:toml`, which writes `gateway/` (ADR-0090): the gateway's
  declaration, `gateway.json`, and the workerd config its image serves,
  `config.capnp`, which embeds it; and `cluster.compose.yaml`. The gateway
  reads the declaration when it starts, through `readGatewayDeclaration`
  (`src/manifest/declaration.ts`), the function the CLI runs before it
  writes one. Schemas live at `manifest/cluster.capnp` and
  `manifest/cloister.capnp`. Schema-evolution rules: append-only fields,
  monotonically-increasing ordinals, never renumber. Per ADR-0004.
- **`config.capnp` + `wrangler.toml`** — must stay in sync, now ENFORCED by
  `lint:binding-parity` rather than asserted (`cloister-9aeb3f`). Same
  bindings (`BEAD_STORE`, `NOTME`, `INTERLACE_ROOT_PUBKEY`, etc.) declared on
  both paths because workerd-local and CF-prod each parse their own. The rail
  reads the workerd path where it runs: the gateway's Worker in the rendered
  `gateway/config.capnp`, evaluated.
  `config.capnp` is a template, in two halves (ADR-0090,
  `cli/lib/cluster/gateway-config.mjs`). The image's build writes its code's
  half, `code.capnp` (`gen/emit-workerd-code.mjs`): the built modules, which
  go in the one `modules` list the template marks with
  `# @cloister:built-modules` (ADR-0017), and the fields that come with them.
  `cloister cluster generate` renders the rest for one cluster directory into
  `gateway/config.capnp`, which imports the code: a connection's binding
  (`NOTME`, `MACHE_MCP`, …), whose address the placement gives on workerd's
  command line (ADR-0075 §14), the binding of an input that runs in no bundle
  (`CANONICAL_HOURS_MCP`, §17), the no-network Worker (ADR-0013), a
  socket for each port the gateway's host declares (it refuses one written in
  the template), the text the declaration names for the actor's public key
  (`[gateway.actor].pubkeyBinding`, ADR-0090 §8), the secret each vault service
  names for its credential (`credentialBinding`, ADR-0058, amended 2026-12-29),
  and the declaration. So
  only a binding the gateway's code reads whatever the cluster is declared in
  `config.capnp`: `KEK_HELPER`, and each configuration value
  (`INTERLACE_ROOT_PUBKEY`, `RECEIPT_SIGNING_KEY`, …), taken
  `fromEnvironment`. The render keeps a value so, and the actor's key and each
  service's credential, when the gateway's host declares an env row of its name
  bound to no connection, which the placement sets as a variable, and binds the
  empty text when it declares none (ADR-0090 §5). The credential's row is a
  secret. It binds the vault's key the same way: the
  variable a literal `VAULT_KEK_SOURCE = "env://NAME"` of the host's names,
  which the host declares as a secret and lists in `holdsCredential`
  (`keySourceVariable`; ADR-0014, ADR-0090 §5, amended 2026-12-20). The
  caller token the vault sends the key helper, `KEK_HELPER_TOKEN`, is a
  value of the host's too: declared as a secret and listed, and the render
  refuses a key source the helper reads when the host declares none
  (ADR-0019, amended 2026-12-23).
  Each half records the template's digest, and the gateway refuses to start
  when they differ. It also binds `CLOISTER_AUTHORITIES` from the
  environment: the authority of each address the placement gives a binding,
  which every request through that binding names, since workerd sends a
  request's URL authority as its `Host` (`addressed`, `src/core-env.ts`). The
  placement sets it with the addresses (`hostStart`), and the gateway refuses
  to start without it (ADR-0075 §18). Beside it the placement sets
  `CLOISTER_NAMES`, the name the gateway's host has on its network, which a
  declared connection into the gateway dials, or the empty text where it is
  reached by an address alone.
- **`docs/adr/`** — every architectural decision lives here. Add a new
  numbered ADR before changing the substrate. **Per-ADR design status is
  GENERATED — see [`docs/adr/INDEX.md`](docs/adr/INDEX.md)**, derived from
  each ADR's own frontmatter by `task adr:index` and CI-gated by
  `adr:index:check`. Do **not** hand-restate the ADR list or their statuses
  here (or in README/STATUS) — it rots; that's what `INDEX.md` is for.
  *Implementation* status (did an ADR actually ship) lives in its tracking
  bead + git, never in prose. Reserved numbers: 0032 (unused), 0037 (secure
  MCP ingress transports).
- **`src/index.ts`** — composition root on workerd: reads the declaration
  its config gives it (`renderedDeclaration`, `src/gateway.ts`) and hands it
  to `gatewayHandler`, which reads it with `readGatewayDeclaration` and
  `instantiate()`s it. `src/cloudflare.ts` is the Cloudflare entry, which
  imports `gateway/gateway.json`. Don't add logic to either; add routes /
  backends in their own files.

## Build & test

`@agentic-research/dpop` (notme's DPoP verifier SDK, per ADR-0047) is
published publicly on npmjs and requires no registry authentication. The SDK
used to be vendored at `src/vendor/notme-dpop.ts`; it is now a real dependency
(`notme-18450e` / `cloister-195e47`) — don't re-vendor it.

### Pinning ley-line-open

LLO crates are pinned by **git rev AND version, and both must match** — cargo
resolves on the pair, so bumping the rev alone fails with a bare "location
searched" error that does not mention the version. Every LLO crate cloister
pins moves together. `lint:upstream-pins` reads every Cargo manifest and the
lockfile each one resolves into, so it holds them all; don't list them here,
because a hand list drifts. They once drifted to five different revs with
`leyline-core` resolving three times in one lockfile, which is what
`cargo update -p leyline-core` refusing as *ambiguous* looks like.

The release tag is **not** the delivery path for the schema-bridge generator —
`task cluster:zod` builds it from the pinned git rev, so a stale pin silently
regenerates against an old generator and exits 0. As of LLO v0.12.0 the
generator ships as a downloadable release binary; moving `schema-bridge:build`
onto it is `cloister-9170d0`.

```sh
task lint            # the gate: tsc, the worker tests, every rail and their tests
task test            # workerd integration (real DOs, real SQLite)
task verify          # strict CI gate: lint + the companion stub smoke + the Rust audit
task cluster:toml cluster:ts  # cluster.toml → gateway/ (gateway.json, config.capnp) + cluster.compose.yaml, then src/generated/cluster.ts (run after cluster.toml edits; after an input's, `task cluster:resolve` first)
task dev             # wrangler dev hot-reload on :8787
task build:local serve:local  # the image's code into dist/cloister, then workerd serves gateway/config.capnp, each peer at its host port (no CF account needed)
task smoke           # end-to-end with leyline + cloister on private ports
```

The `lint` is the inner-loop gate. Run it before every commit. It needs Task
3.55.0 or newer, and an older Task refuses the Taskfile and says so.

### Substrate-property lint invariants (lint:bundle-isolation)

`lint/bundle-isolation.mjs` runs seventeen invariants per `task lint`:

| Inv | What | ADR |
|---|---|---|
| 1 | A cluster-tier Worker's `globalOutbound` is the no-network Worker, which the emitter writes into every config (an unset one is workerd's `internet`), and it sets no field of workerd's `Worker` beyond its code, compatibility date, bindings and `globalOutbound`: no compatibility flag, no `cacheApiOutbound`, `tails`, `moduleFallback`, `containerEngine` or `inherit`, no Durable Objects, and no field a later workerd adds. Its modules are of the kinds the rail reads, code and data (an ES or CommonJS module, text, data, Wasm, JSON): no Python module or requirement, and no kind a later workerd adds. Its date is admitted when every flag the pinned workerd turns on at it has been read: the rail asks workerd, and `lint/lib/workerd-flags.mjs` holds the flags, which `lint/test/workerd-flags.test.mjs` holds to the binary at the date the workerd package names. A workerd bump fails there until each flag its new date turns on is read and written | ADR-0013, amended 2026-12-05, twice 2026-12-06 and 2026-12-09 |
| 2 | Vault / credential bindings only on declared holdsCredential bundles, and each secret the gateway's host declares (the vault's key, the key helper's caller token, the key that signs receipts, a vault service's credential) is one the host lists | ADR-0013 / ADR-0074 §4 / ADR-0090 §5, amended 2026-12-20 / ADR-0019, amended 2026-12-23 / ADR-0058, amended 2026-12-29 |
| 4 | Cluster-tier service bindings resolve to an env row bound to a connection OR an `external` service | ADR-0013 / ADR-0075 §12 |
| 5 | Hypervisor-to-hypervisor service bindings are env rows bound to connections | ADR-0018 gap 5 / ADR-0075 §12 |
| 7 | A tenantDispatch row's binding reaches a bundle that an input runs in: the one of the row's name, or one that runs an instance for each tenant (`perTenant`) | ADR-0034 / cloister-ce936e / ADR-0089 §5 / ADR-0075 §20 |
| 10 | External bundle image derivable (operator `ext.image` OR the one `packages[].oci` the inputs that run in it name; two images derive neither); WARN-level | ADR-0038 / ADR-0089 §5 |
| 12 | Every `durableObjectNamespace` binding on a bundle's Worker resolves to a declared `durableObjectNamespaces` entry (same-Worker or named cross-worker `serviceName`) | cloister-f9d473 |
| 13 | Every external bundle declares an `executionMode`, and the reason a `process` bundle gives — one not yet a guest — names its exit (a bead, an issue or an ADR), with no STRUCTURAL / PERMANENT / CONTINGENT / UNDECIDED label | ADR-0048 / ADR-0062 / ADR-0080 / cloister-54b834 |
| 14 | Bundle tier / kind agrees with what the producing input declares, and each listener it declares (`httpPort`, `ipcSocket`) is one of the bundle's ports; WARN-level, operator stays authoritative | cloister-d8e8fb |
| 15 | A bundle description or rationale that cites a file in this repository names one that exists, at a line it has; another repository's file is cited `<repo>:<path>` | cloister-ca2582 |
| 16 | One name per connection, generated and bound: an env row bound to a connection is a service binding of that name on its bundle's Worker, and so is the `serviceBinding` of an input that runs in no bundle, on its host's own Worker; each is written from cluster.toml into the config the gateway's host serves (`gateway/config.capnp`) and declared by hand nowhere, and neither is the no-network Worker's service; every other binding to an `external` or `network` service is listed in its bundle's `holdsCredential`; an external service is bound under one name and its address is `127.0.0.1:0`, the placement giving the real one, and no text binding in the config is an http(s) URL; every input's `serviceBinding` is bound | ADR-0075 §13, §14, §17 |
| 17 | A cluster-tier Worker's bindings are `service` or `text` bindings, the kinds Inv 4 and Inv 16 read. Any other member of workerd's `Binding` is refused, with no list of them | ADR-0013, amended 2026-12-05 |
| 18 | Every bundle of the config's host that names a Worker (the host's own, or a Worker inside its workerd) is a Worker service its `gateway/config.capnp` declares | ADR-0089 §2, §3 |
| 19 | An edge inside a host is held by its binding: `config.capnp` names a Worker the host runs for another bundle once, as its service (the bindings to it are generated from declared connections, and its name anywhere else is refused, with no list of the fields that designate a service); every socket serves the host's own Worker, at a port the host declares, and every port the host declares is a socket the config serves; and an edge inside a host whose config the rail does not read is refused | ADR-0089 §4, amended 2026-12-05 and 2026-12-09 |
| 20 | What the config's workerd writes to disk is kept across runs: every writable `disk` service lies at or beneath `/data`, where every placement gives a bundle the state it declares, and the bundle whose workerd it is declares `state`. `lint/test/image-state.test.mjs` holds the Durable Object store to `/data` itself and the image's `/data` to its user | ADR-0078 §4 |
| 21 | What workerd applies to every Worker in its process is read: the config sets `services` and `sockets`, which the other invariants read, and leaves every other field of workerd's `Config` as the schema has it unset (`v8Flags`, `extensions`, `autogates`, the logging fields, and any field a later workerd adds), whatever the tier of the Workers it runs. `lint/test/workerd-start.test.mjs` watches an autogate the config names turn on for every Worker, and WORKERD_ALL_AUTOGATES turn every gate on by being in workerd's environment, which the render refuses as a value no binding reads (ADR-0090 §5) | ADR-0013, amended 2026-12-09 |
| 22 | What a hypervisor-tier Worker requests with no binding goes to one service, which is read: its `globalOutbound` is `internet`, named with no entrypoint and no props, or the no-network Worker, and the config declares `internet` once, as workerd's schema writes the service it defines itself (public addresses, and `tlsOptions = (trustBrowserCas = true)`). The two are compared whole, evaluated, so the service sets nothing else, with no list of its fields. A network service that sets no `tlsOptions` has no TLS, and `trustBrowserCas` trusts the certificates of the place workerd runs in: one file and one directory built into it, each replaced by the one `SSL_CERT_FILE` or `SSL_CERT_DIR` names. `lint/test/workerd-outbound-tls.test.mjs` runs each and watches the files workerd asks for; the image names its file by the first (`apko.yaml`), and `task serve:local` hands on both from the shell | ADR-0013, amended 2026-12-20 |

Inv 3, 6, 8 and 9 are the parser's, and their numbers are not used again. A
rule that `cluster.toml` alone decides is held where every cluster is read,
`parseTomlToCluster`, since an operator runs `cloister` and no lint (ADR-0025,
amended 2026-12-28): what a bundle declares of its isolation
(`assertIsolation`, `cli/lib/cluster/isolation.mjs`), that a tenant reaches a
`perTenant` bundle (`assertTenants`), and that an input's `trustedTier` is its
host's tier (`inputHosts`). So a new rule of every cluster goes there, and the
lint holds what the rendered config, the lock or this repository's files say of
one. Inv 11 is gone too, and its number with it: it read the confinement grants
a bundle declared, and a `cluster.toml` writes none. A bundle declares what it
needs, never what it may touch (ADR-0078 §9).

The rail runs over this repository's cluster and each recipe's, and reads
the config each one's `cluster.toml` renders, `gateway/config.capnp`, evaluated
with a `code.capnp` written from the template (ADR-0090 §8). It reads the
template, `config.capnp`, only for what a person writes there: Inv 16 (a),
Inv 19's names of a Worker a host runs for another bundle, and Inv 22's
`internet`, to say which of the two files is to change. It joins a Worker in
the rendered config to a bundle by host and name (`hostOf`,
`cli/lib/cluster/hosts.mjs`), never by name alone: a Worker's name is private
to its host. It holds the host link by the parser's own rule first, and
refuses a config whose Workers two hosts claim (ADR-0089).

`cloister cluster graph` reads `cluster.toml` only, so what it says of an edge
inside a host is a function of the declaration (`insideHostHold`,
`cli/lib/cluster/hosts.mjs`), and Inv 19 is what holds the config to it. The
function also reads the host's `args`: workerd's `--debug-port` reaches every
service in the process, so only `serve [--experimental] <config-file>` is read
as opening nothing. Change one of the two and change the other. An edge out
of a host is read through it too (`leavingHostHold`): the host's process
dials for every Worker in it, so the edge is `none` unless its command line
is read and every other Worker in it is cluster-tier, which Inv 1 and Inv 17
hold to no way out. Both read only what the rails read: the config
`cloister cluster generate` renders, which is the gateway's host's alone
(`runsGateway`). Inside any other host, or out of one that runs another
Worker, the edge is `none` (ADR-0089 §4, "only a rendered config holds an
edge").

The parser and Inv 7 hold the chain `tenantDispatch row.binding → env row → connection → bundle ← input.tenancy.host` for multi-tenant deployments (see [`docs/reference/tenancy-model.md`](docs/reference/tenancy-model.md)); Inv 12 enforces the parallel chain `bundle DO binding → durableObjectNamespaces entry` — config.capnp's `durableObjectNamespaces` list (line ~235) is a hardcoded host-side declaration on behalf of every bundle that binds a Durable Object, and until Inv 12 nothing checked that a binding's named class was actually declared there.

### Trust-surface rails

Further rails run per `task lint`. Each exists because an invariant was
stated somewhere (an ADR, a schema comment, a code comment) but nothing
enforced it, and it drifted. Each has a companion test asserting *the shipped
tree satisfies it*, so the rail cannot pass vacuously.

| Rail | Invariant | Origin |
|---|---|---|
| `lint:lease-gate-source` | `INTERLACE_ROOT_PUBKEY` is read only in the gate resolver and the CA-bundle source. A read is one TypeScript's checker finds in the gateway's code, however it is written (a property, a destructured name, an element access), through `envReads` (`lint/lib/env-locality.mjs`); each file the table lists reads it, and no cluster directory's declaration names it, since `bindingNamed` would read it anywhere | ADR-0053 / `cloister-220c9d` |
| `lint:trust-env-locality` | every other trust-secret binding is read only in its own resolver, held the same way | `cloister-21e42e` |
| `lint:silent-swallow` | on the trust/IO surface (`lint/lib/trust-surface.mjs`: storage, wire, routes and the two trust Durable Objects, read in the gateway's program), a catch clause uses the error it catches, or carries `lint-allow-silent: <reason>` inside it. It uses it when it binds it and the program reads a value it binds and does something with it: TypeScript's checker says which names are the binding, a write is no read, and a read whose value the program drops (`void error`, `error;`, the left of a comma) does nothing with it. What a clause does instead, a `null`, a refusal, or a log or a throw that leaves the error out, drops it all the same. A script on the surface that the program does not hold is refused | `cloister-bd7210` |
| `lint:log-shape` | on the trust/IO surface, every use of the platform's console is a structured log: a method called with one argument, `JSON.stringify` of an object (`logEvent`, `src/obs/log.ts`, is the one to write, and it takes a caught value whole, as `err`). Using `console` as a value is refused too, and `lint-allow-string-log: <reason>` on the use's line or up to three lines above exempts one | `cloister-bd7e51` |
| `lint:vault-id-source` | a vault is reached by its name. Under `VAULT_KEK_TENANT_SCOPED` a vault derives its key from the name its id carries, and one woken through an id with none derives none (`vaultKekSource`, `src/vault-store.ts`). So the gateway's code, read with TypeScript's checker, reads no member that makes an id with no name (`newUniqueId`, `idFromString`; `NAMESPACE_MEMBERS` classifies each member workers-types declares, and a new one fails until it is classified) from a value that may be the vault's namespace: a namespace whose class is the vault's or is not written, or a value of a type the vault's namespace is a value of or that extends it. A member is read by its name, so a key of no literal type may read any | ADR-0021 / ADR-0030 §A3, amended 2026-12-21 / `cloister-93b0c2` |
| `lint:timing` | the timing constants security rests on hold what each check defends: the nonce ledger keeps a nonce at least twice the lease's skew bound (`SEEN_NONCES_RETENTION_MS`, `src/storage/seen-nonces.ts`), and the gateway's maximum CA bundle age is notme's (`BUNDLE_MAX_AGE_MS`). cloister's values are imported from the modules that declare them. notme's is a record, held to notme's file where a notme checkout's history reaches the recorded commit, read at the commit checked out there and parsed, never run (`lint/lib/recorded-checkout.mjs`, `lint/lib/numeric-constant.mjs`); elsewhere that half is UNKNOWN | `cloister-7ea4c4` / ADR-0007, amended 2026-12-23 |
| `lint:dev-escape` | no `[inputs.*] from =` dev-escape (it wins over `ref`) in a cluster.toml git tracks, wherever it is (`trackedFiles`, `lint/lib/tracked-files.mjs`). One git does not track is an operator's own, and the resolver reads its `from` | ADR-0026 |
| `lint:no-dev-mode` | no configuration this repository ships turns dev mode on: `CLOISTER_MODE` is unset or the literal `prod`, and no `DEV_*` key is set. Each is read by its parser: the gateway's workerd config each cluster directory renders, `gateway/config.capnp` (evaluated with a `code.capnp` written from the template), `wrangler.toml` (its `keep_vars` refused), and every bundle's env rows in `cluster.toml` and each recipe's. A Cloudflare secret is outside what it reads | ADR-0042 / ADR-0053 |
| `config:check` | the checkout holds no `.dev.vars`. Every launch names the files `wrangler dev` binds, by path, with the settings that it bind those alone (`cli/lib/dev/wrangler-env-files.mjs`): `.env.local`, and for a run a file of its own outside the checkout, which no grant reaches. None names `.dev.vars`, but a `wrangler dev` started by hand binds one in place of `.env.local`, so `task dev` and `cloister run` refuse one too. `cli/test/dev/wrangler-env-files.test.mjs` holds the files to wrangler's own reader | `cloister-21f273` / ADR-0042, amended 2026-12-22 |
| `lint:upstream-pins` | ONE ley-line-open version across every hand-stated channel (each input that reads one of its `server.json`, in every `cluster.toml` git tracks, a recipe's included; Cargo deps, generator lock, wire vectors and each vendored spec fixture) + one full-commit rev across the Cargo pins and those inputs' refs, which every Cargo.lock records | `cloister-9170d0` |
| one pnpm (`lint/test/pnpm-pin.test.mjs`) | pnpm's version is written once, as `packageManager` in `package.json`. pnpm records it in `pnpm-lock.yaml` with its checksums, and a frozen install refuses a record of another. No other tracked file writes a version: the workflows use one pinned `pnpm/setup`, which reads `package.json`, and the image recipe and the install image ask npm for what it names, each run by the test. pnpm reads its settings from `pnpm-workspace.yaml`; it takes only registry and auth settings from an `.npmrc`, and this tree has none. `pnpm-lock.yaml` is two YAML documents, so read it through `lint/lib/pnpm-lock.mjs` | `cloister-ca2582` |
| a day before a release (`lint/test/pnpm-release-age.test.mjs`) | pnpm installs a version once it has been public for a day: `pnpm-workspace.yaml` states `minimumReleaseAge`, which pnpm then holds strictly. Its own default installs a younger version where only that one satisfies a range, and writes it into `minimumReleaseAgeExclude`, the list a frozen install lets through. The file lists none, and the test runs the pinned pnpm with it against a registry it serves on loopback: pnpm refuses a version a day old less an hour and writes nothing, and a frozen install refuses a lockfile that holds one. Outside the repository `pnpm` is the shell's own release, so a test that runs pnpm on a project of its own runs the pinned one (`lint/lib/pinned-pnpm.mjs`) | `cloister-ca2582` |
| one workerd (`lint/test/image-workerd.test.mjs`) | `pnpm-lock.yaml` resolves one version of workerd, and the image is built with it: `melange.yaml` writes no version, and the test runs the recipe's step and compares what it installs with the binary the tests run. `workerd`, `wrangler` and the vitest pool are named exactly in `package.json` and move together | ADR-0001, amended 2026-12-06 |
| one Task (`lint/test/task-pin.test.mjs`) | The gate runs on a Task that runs every task it is asked for. The root Taskfile's `version` is the first release whose JSON task listing leaves a task's up-to-date record alone (3.55.0). Task refuses a Taskfile newer than itself, and an included Taskfile that states another version, so an older Task runs nothing. CI and the install image install one exact release, no older. The test tries both refusals and the listing on the Task that is running | `cloister-ca2582` |
| one Node (`lint/test/node-range.test.mjs`) | Node's range is written once, as `engines.node` in `package.json`, and pnpm holds every install to it: `engineStrict` in `pnpm-workspace.yaml` refuses an install on a Node the range does not admit, and one of a dependency that declares it does not run there. pnpm checks only the Node it runs on, so the test holds the rest: every locked package that installs on a platform `package.json` names (`os`, `cpu`) declares it runs on every Node the range admits, an optional one included, and pnpm refuses an install below the range. The workflows and the install image choose a Node and state no range | `cloister-ca2582` |
| no loader (`cli/test/generated-typescript.test.mjs`) | `cloister` runs on a Node with no loader, which strips a file's types and does no more, and so do the Node tests and the Taskfiles' scripts: no loader is installed. So the TypeScript they run holds only syntax Node strips and names each file it imports as the file is named (`./x.ts`): `tsconfig.json` holds all of `src/` to both (`erasableSyntaxOnly`, `allowImportingTsExtensions`, `verbatimModuleSyntax`), and `lint:layers` resolves an import as Node does, adding no extension and swapping none. The test imports each TypeScript file a CLI module imports (the generated schemas and the gateway's declaration reader, every file beneath each included), whether another test does or not, in a Node whose environment names no loader, starts the harness shim as a run does, and holds `engines.node` to the releases that strip types with no flag and no warning | `cloister-ca2582` |
| a command on PATH (`cli/test/executable.test.mjs`) | the file a command's name runs is found in one place, `commandOnPath` (`cli/lib/executable.mjs`), by the rule a process started by that name is found by: the first file of the name, in PATH's order, that may be executed, never a directory. The test asks Node's spawn each PATH it asks the function. No other tracked script, read with TypeScript's parser, runs `which`, a program a machine may not have, splits PATH into its entries, or reads `X_OK`, the question whether a file may be executed, which `isExecutableFile` answers. A value read into a variable is not followed | ADR-0060, amended 2026-12-24 |
| no usage metrics (`lint/test/wrangler-metrics.test.mjs`) | every tracked `wrangler.toml` says `send_metrics = false`. Wrangler reads it from the config it runs on, which it looks for from the directory it runs in upward, and with nothing said there, `WRANGLER_SEND_METRICS` unset and no choice in the user's own Wrangler config, it sends usage metrics and records in that config that it may. The image's build test runs wrangler on the root's and reads what it recorded (`gen/test/emit-workerd-code.test.mjs`) | `cloister-ca2582` |
| where a server listens (`lint/test/server-addresses.test.mjs`) | what runs on the operator's machine listens on that machine's loopback. Node's `listen` given no host listens at every address, so each call of a member named `listen` in a tracked script, read with TypeScript's parser, writes where it listens: a `host` or a `path` in the object literal it is given, or a host written as text after the port. Outside the tests the host is 127.0.0.1, written so or a constant of the file's that TypeScript's checker says holds it, unless `ELSEWHERE` lists the script with why. No tracked `wrangler.toml` moves `wrangler dev` off this machine, or gives it a host, a route's or its own, which it would write into every request in place of the one the client named. A server that is another program is held where it is started: `task serve:local` gives workerd each socket's address (`hostRunSockets`), `task image:run` publishes a container's port at 127.0.0.1 (`dev/test/`), and a run and `task cluster:dev` tell `wrangler dev` where a Worker listens whose config is another repository's (`listenArgs`, `cli/lib/dev/wrangler-listen.mjs`) | ADR-0078 §5 and ADR-0002, amended 2026-12-26 |
| `cluster:emit:check-drift` | `cluster.compose.yaml` and `gateway/` (`gateway.json`, `config.capnp`) are what `cloister cluster generate --check` says `cluster.toml` renders — all generated and committed, and the image serves the config | `cloister-cb735c` / ADR-0090 |
| values as written (`cli/test/yaml-text.test.mjs`, `cli/test/cluster/compose-file.test.mjs`, `cli/test/cluster/kubelet-values.test.mjs`) | every value cloister writes into a file a placement reads reaches the process as declared. `cli/lib/yaml-text.mjs` writes each YAML file (the compose file, the lowered manifests, what `cluster k8s` writes): a string plain only where a YAML 1.1 and a 1.2 reader and Go's readers all read it as itself, each character a reader takes otherwise as its escape, and the file read back by both versions before it is returned. Compose interpolates values, never keys, so each `$` is doubled, and it fills in three: the workspace's source, `${CLOISTER_WORKSPACE:-.}`, and who a bundle given it runs as, `${CLOISTER_WORKSPACE_USER:-}` (ADR-0078 §3), and a secret of the gateway's host, `${VARIABLE:?…}`, which the file's header names and the file never holds (ADR-0074 §4). kubelet expands `$(NAME)` in a container's command, args and env values, so the lowering doubles each `$` there too (`cli/lib/cluster/kubelet-values.mjs`, held to kubelet's own pass). CI reads the values back where they run, the strings of `cli/test/fixtures/awkward-strings.mjs` among them: compose-hold from the engine, lowered-kind from a container's `/proc` (`dev/process-values.mjs`) | ADR-0074 §4, §7 |
| `cluster:ts:check-drift` | `src/generated/cluster.ts`, which the rails read, is what `cluster.toml` renders. `gen/cluster-ts.mjs` writes it: it is this repository's own, so `cloister cluster generate` does not write it into a cluster directory | ADR-0087 |
| `wire:fixtures:check` | `test/wire/fixtures/canonical.ts`, the bytes the wire tests decode, is what capnp evaluates `wire/cross-check-fixtures.capnp` to. The fixtures are that file's one list, and capnp reads it to the generator (`listFixtures`, `gen/wire-fixtures.mjs`), so no script lists them: the decode test fails on a fixture it says nothing of (`test/wire/cross-check.test.ts`), and `dev/test/wire-roundtrip.test.mjs` takes each through our encoder and back through capnp's. The fixtures import the schema beside them by a relative path and capnp is given no import path, so each checkout reads its own schema | ADR-0005 / `cloister-5183bc` |
| `recipes:check` | each recipe ships what its `cluster.toml` renders (canonical `cluster.toml`, `gateway/` with its `gateway.json` and, for a recipe whose gateway runs in a bundle, `config.capnp`, `cluster.compose.yaml`), written by the function `cloister cluster generate` uses, from the recipe's files alone. A recipe is a directory with a `cluster.toml`, and, when that declares an input, the `cluster.lock.toml` that `cloister cluster resolve --dir <it>` writes; `task recipes:generate` writes the rest. `gen/test/recipes.test.mjs` holds each input a recipe declares to the root's, as the root declares it, so a bump moves every one, and each bundle to an image its lock pins, the gateway's own aside | ADR-0087 / ADR-0090 |
| `lint:binding-parity` | a binding the gateway's code reads (`src/` and `vault/src/`, read by TypeScript's checker, `lint/lib/env-reads.mjs`) is declared on BOTH deployment paths, as the kind it is read as (a text, a Durable Object namespace, a service), or carries a declared asymmetry, which is refused once it stops holding: in `wrangler.toml`, and on the gateway's Worker in the config the gateway's host serves, `gateway/config.capnp` as committed, evaluated (ADR-0090 §8). A secret (`SECRET_BINDINGS`, `src/core-env.ts`, and each name a `BindingName<"secret">` field gives) is declared under workerd alone: a deploy replaces a Cloudflare secret with the `[vars]` entry of its name (§5, amended 2026-12-29). One declared on neither is refused too, except dev mode's names (`CLOISTER_MODE`, `DEV_*`), which only a dev run supplies. A value of `CoreEnv` or `Env` that loses their properties is refused outside `bindingNamed` (`src/core-env.ts`), the one reader of a name the code computes. The names it reads come from fields typed `BindingName<K, P>`: the rail holds each name every cluster directory's `gateway/gateway.json` gives on each path in `P` (the root's two, a recipe's workerd), as `K`, refuses a field left out unless its type admits `\| ""`, and refuses a name that reaches a reader from anywhere but the declaration. The variable an `env://` key spec names (`ConfiguredName`) is read only in the files `CONFIGURED_READS` lists. A binding a path declares that no code reads by name, and the directory's declaration names for no field of that path, is refused: a value given to it changes nothing. On workerd, the text the render binds for the variable the gateway host's key source names is read by that name (`keyVariables`). A Durable Object binding binds one class on every path, and the class its type writes where it writes one (`DurableObjectNamespace<TrustStore>`): each path's class name is followed through the module that path runs (`wrangler.toml`'s `main`; on workerd `WORKER_ENTRY`, `cli/lib/cluster/gateway-config.mjs`) to the class's declaration (`namespaceClassViolations`) (ADR-0090 §8, amended 2026-12-09 three times, 2026-12-20 and 2026-12-21 twice) | `cloister-9aeb3f` |
| `cluster:jsonschema:check-drift` + `cluster:toml:schema:check` | `schema/cluster.toml.schema.json` (the published cluster.toml schema) matches LLO schema-bridge's output for `cluster.capnp`, reshaped for TOML by the rules the parser reads a file by (`cli/lib/cluster/toml-shape.mjs`); the parser refuses any key it does not define | [`docs/reference/cluster-toml-schema.md`](docs/reference/cluster-toml-schema.md) |
| `lint:structured-parse` | a file in a format with a parser here (TOML, JSON, YAML) is parsed, not matched by hand. Every tracked script is read with TypeScript's parser as one program, and `lint/lib/read-flow.mjs` follows each file a script reads to each place its text is matched, as a taint analysis does, through variables, lists, objects, maps, functions and modules, and says what the program says of the file's name: a string, a path made from one, and the endings a condition, a pattern (`lint/lib/name-patterns.mjs`), a pathspec or a glob gives it. A match is refused on a file whose name may end in a parser's ending, and on one whose name the program does not say. A comment that starts `lint-allow-rawparse:` exempts the match below it where a parser will not do (a comment the parser drops, bytes compared as bytes, a file named outside the program), and one that exempts nothing is refused. A test reads a file it wrote through `cli/test/fixtures/parsed.mjs`, which keeps a YAML file's comments as the parser does. A file one module parses is parsed there alone (`READERS`): read-flow says where each read's text is parsed, and a parse of `cluster.lock.toml` anywhere but `cli/lib/cluster/lockfile.mjs`, a test's included, is refused (ADR-0083, amended 2026-12-22 again) | `cloister-2fb46a` / `cloister-ca2582` |
| gate-integrity properties | every test file runs; every recipe is instantiable; an explicit declaration is never contradicted; no task lists `sources:`, a task is skipped only by the tree stamp (`dev/tree-stamp.mjs`), and one that takes arguments runs every time it is asked; `package.json` names no script, so a command of the checkout's is a task | `846228` / `70df69` / `61c638` / `cloister-ca2582` |
| mutants that apply (`dev/test/mutation-probe.test.mjs`) | `task mutate` (`dev/mutation-probe.mjs`) is opt-in, and a mutant it cannot apply tests nothing, so the gate holds each to the tree as it is, by the check the probe makes before it runs one (`mutantProblems`): its file and its suite are tracked, its anchor occurs in the file once, and the mutated script parses, since a mutant that breaks the syntax fails any suite | `cloister-dab35a` |
| what ships is called (`lint/test/uncalled.test.mjs`) | each name the code that ships (`bin/`, `cli/`, `src/`, `vault/src/`) declares at the top of a module is read by code that is no test. Code that only its tests call runs nowhere else, so they say the program does what it does not. The tracked scripts are read as one program with TypeScript's checker (`uncalled`, `lint/lib/uncalled.mjs`), through an import, a namespace and a module imported where it is needed; it asks nothing of a method, and does not follow a module handed whole to a function. A name that waits for its reader stands in the test's `WAITS` with why, which names a bead, an issue or an ADR, and one there that is read now, or gone, is refused | `cloister-ca2582` |
| nothing left over (`lint/test/unnecessary.test.mjs`) | no tracked script holds an import, a local, a parameter or a private member that nothing in it reads, or a statement that nothing reaches. TypeScript's checker marks each (`reportsUnnecessary`), and is asked of every tracked script, each by itself (`unnecessary`, `lint/lib/unnecessary.mjs`), since no type check reads most of the CLI's scripts, the rails or the generators. A parameter that only keeps the place of the ones after it is named with an underscore first (`_key`) | `cloister-ca2582` |
| no temp left (`cli/lib/dev/test-runner.mjs`) | a run of the Node tests leaves nothing in the temp directory: the run gives the tests a TMPDIR of its own, and fails, naming each entry, when one is left there. A test removes what it makes. A cache the toolchain keeps there is the run's link to the shell's, not a test's: Node's compile cache, which npm, `tsc` and a pnpm 10 turn on. That TMPDIR's path is as long as sun_path (108 bytes), so no unix socket can be bound beneath it on any machine: a test that binds one makes its directory under `/tmp`, as `cluster up` does (`makeChannelDir`), and removes it all the same. The run reports anything made beside its TMPDIR, where macOS binds a socket whose path is too long. A run that is asked to stop (`STOP_SIGNALS`, `cli/lib/stop-signals.mjs`) kills its tests, which run in a process group of their own, removes its directories and exits with the signal's status, so only a run killed outright leaves them | `cloister-ca2582` |
| `type-duplication` | `cluster-types.ts` never diverges from generated `cluster.zod.ts` (both mirror `cluster.capnp`): the rail compares the field names each file's `Cluster` holds, at every depth, read with TypeScript's checker, which pairs types by where a `Cluster` holds them, so it compares the ones the two files name differently too; and `src/manifest/bundle-drift-guard.ts` compares their types, which the gate's tsc evaluates: a `Bundle` is the same type in both, and every `Cluster` the schema parses is one the hand types describe | `cloister-204ac9` |
| `lint:spec-citation` | every `leyline-schema-spec/...` citation in a file git tracks as text resolves to a file or directory in LLO's spec (`rs/ll-core/schema-spec/`). A citation is written in normal form (`path.posix.normalize`), so none can step out of the spec and resolve to something else, and dots that end one are the sentence's. The form is checked everywhere, the existence where LLO is checked out, and the tests run it against a checkout of their own. The bead store is not read: bd writes it, and a bead names work, often a spec not written yet | `cloister-e83a33` / `cloister-ca2582` |
| `llo-checked` (CI job) | every vendored LLO spec file is the pinned release's (`gen/vendor-llo-spec.mjs --check` against a fresh clone at the tag), and `lint:spec-citation` / `lint:sibling-bead-refs` run with `CLOISTER_LLO_REQUIRED=1`, so they fail rather than skip without a checkout | `cloister-ca2582` |
| `compose-serves` (CI job) | this repository's cluster, and a scaffold of each recipe that declares an input, starts from the images its `cluster.lock.toml` pins, and its gateway lists every tool the declaration names of each upstream a bundle runs, and calls one of each (`task smoke:compose-serves`, with a recipe's name for its scaffold). It dials each held edge's target from every other network namespace of the cluster, and kills each container in turn and starts it again with `cloister cluster up`. The one check that runs an upstream's image as its bundle declares it | ADR-0075 §19 / ADR-0091 |
| `lint:sibling-bead-refs` | no sibling-repo ADR decides a cloister bead we still hold OPEN | `cloister-4c057a` |
| `lint:harness-target-literals` | provider literals live only in the `[[gateway.harnessTargets]]` declaration: every script git tracks under the harness path is read with TypeScript's parser, and a literal is matched against its tokens, so a comment, which is none, is exempt | `cloister-742e19` |
| `lint:conflict-markers` | no merge/rebase conflict marker line (`<<<<<<<`, `=======`, `>>>>>>>`, or a diff3 base marker) survives in a tracked file git merges as text: one with no NUL in its first 8000 bytes, the count git's merge reads a file by (`buffer_is_binary`) | `cloister-991e65` |
| tracked text is text (`lint/test/tracked-text.test.mjs`) | every tracked file is UTF-8 and holds no control character but tab and the line ends, and no bidi control (Unicode's Bidi_Control, the characters of Trojan Source, which reorder what a reader sees), unless `.gitattributes` says it is not text (`-text`), as it says of dolt's storage. Which files are text is that declaration, read by `trackedTextFiles` (`lint/lib/tracked-files.mjs`), never a guess from their bytes. A file that needs such a character writes it as an escape | `cloister-ca2582` |
| `lint:changelog-fragments` | a change records itself in a file of its own, `changes/<bead-id>[-slug].md` ([`changes/README.md`](changes/README.md)), and never edits `CHANGELOG.md`: two changes that each add a file merge in either order, where every change's entry at the top of one file conflicted (ley-line-open's scheme). Each file is one entry, headed `### YYYY-MM — <title>`. `CHANGELOG.md`'s `[Unreleased]` holds none, its month sections run newest first, and `task changelog:fold` (`gen/changelog-fold.mjs`) is their one writer: it writes the files in and deletes them. `lint:doc-links` reads an entry's links from the root, where it ends up | `cloister-ca2582` |
| `lint:replacement-text` | a replacement that is a value is passed as a function, `() => value`: `String.prototype.replace` and `replaceAll` read `$&`, `$1`, `$$` and the like in replacement text, so a value came back with the match in it. Every tracked script is read with TypeScript's parser, and a replacement must be a function, literal text, or a choice between them | `cloister-ca2582` |
| `lint:mcp-error-codes` | a code MCP's schema fixes is read from the vendored schema (`src/generated/mcp/`), never written as a number. The rail reads every code the schema fixes by the rule the gateway reads one by (`fixedCodes`, `src/mcp-error-codes.ts`: a property named `code` with a `const`, at any depth, so JSON-RPC's codes and MCP's own), and refuses a negated numeric literal of one of them in a script of the gateway's code, read through its program, however the number is written. The gateway names each code it writes by `schemaCode` (`src/backends.ts`), which refuses to load a definition that fixes no code or more than one | ADR-0015, amended 2026-12-23 |
| `lint:media-type` | a message's Content-Type is read by the MIME grammar, in one place: `contentType` (`src/wire/media-type.ts`), which reads it by WHATWG MIME Sniffing's "parse a MIME type" (`MIMEType` from `node:util`, which workerd serves under `nodejs_compat`). The gateway's code, read through its program with TypeScript's checker, reads the header by its name nowhere else: no call of a member of `Headers` that reads a header by its name, given `content-type` in any case, no such member read other than called, and no member read by a key that may name any. Each member of `Headers` as workers-types declares it is classified (`HEADERS_MEMBERS`), and a new one fails until it is classified. A header name of no literal type is not followed: the receipt's committed headers are read so, each value as written | ADR-0015, amended 2026-12-23 |
| what a cache is told (`lint/test/cached-answers.test.mjs`) | a cache told that its copy is current goes on serving it, so each `ETag` the gateway writes is the digest of the content it names (`digestTag`, `src/wire/entity-tag.ts`), and each answer it writes that a cache may keep is a page one function writes under such a tag (`publishedPage`, `src/routes/published-page.ts`). The gateway's code is read through its program with TypeScript's checker: wherever it gives either header a value (a property of its name, the argument after it, the second of a pair), an ETag is of the type `digestTag` returns, which no other file asserts, and outside the page's file a Cache-Control is `no-store`. A header name the code computes is not followed. `test/routes/published-page.test.ts` asks the shipped gateway for every GET its routes claim, holds each page to its tag and its 304, and holds each HEAD they claim to its GET's answer | ADR-0007, amended 2026-12-24 |
| no global object (`lint/test/gateway-globals.test.mjs`) | the gateway's code names neither `globalThis` nor `self`, the two names of the global object: a property read off it may be one that anything in the isolate set, so code that reads one may take a path no deployment declares. What the platform provides is read by its own name (`crypto`), which the type-check holds to what workers-types declares. The names are found in the gateway's program with TypeScript's checker (`namesGlobal`, `lint/lib/gateway-program.mjs`), in a value or a type. So no store holds a path for a test: a test has the store's table refuse the row (`refuseRows`) | ADR-0012 / `cloister-ca2582` |
| an alarm kept set (`lint/test/object-alarms.test.mjs`) | an object's alarm is run by `runAlarm`, the whole of its `alarm` method, and read and set nowhere but beside it (`src/storage/alarm.ts`). workerd runs an alarm that keeps failing seven times and then no more, and a store that starts again finds none set, so a run that fails sets the next one itself. The gateway's code is read through its program with TypeScript's checker. A member's name the code computes is not followed | ADR-0012, amended 2026-12-26 |
| `lint:stop-listeners` | a stop signal is heard in one place, `listenForStop` (`cli/lib/child-processes.mjs`), which records the first one, so the CLI's root and each launcher end by it (`endWith`). Every tracked script but a test's is read with TypeScript's parser, and on `process` (or what a default or namespace import of `node:process` binds) a listener for a stop signal is refused, added as a member or with `node:events`' `on` and `once`, and so is one whose event the call does not write as text, a `removeAllListeners` that would remove `listenForStop`'s, and a listener method read as a value. `process` read into another name is not followed | ADR-0071, amended 2026-12-22 |
| `lint:shell` | every tracked shell script (named `.sh` or `.bash`, or whose first line names a shell) passes ShellCheck at its default severity, and one in a shell ShellCheck does not read is refused. No `.shellcheckrc` and no `SHELLCHECK_OPTS` is read, so a finding that is meant keeps a directive with its reason on the line before it. CI installs ShellCheck from the Ubuntu archive | `cloister-ca2582` |
| `lint:layers` | every tracked code file has a layer (core, driver or feature), by the map in `lint/layers.mjs`, and every map entry names a tracked file. Code is each script (`lint/lib/scripts.mjs`), Rust file and Cap'n Proto schema but a test's files (`isTestFile`, `lint/lib/tracked-files.mjs`) and declaration files; imports point inward, except the ones its `OUTWARD` list names, and that list only shrinks; core stays under ADR-0081's coarse `core-budget` ceiling | ADR-0081 |
| `lint:rust-exits` | cloister keeps no Rust: every Rust tree it still has is listed with its exit, the list only shrinks, and the Rust stays under ADR-0084's `rust-budget` | ADR-0084 |
| each Rust lock is audited by itself (`lint/test/rust-audit.test.mjs`) | `task rs:audit`, a part of `task verify`, runs `cargo audit` in the directory of each `Cargo.lock` git tracks, which is where it reads its exceptions, so `rs/`'s are for `rs/` alone and no other lock has any. A vulnerability let through is written in both `rs/.cargo/audit.toml` and `rs/deny.toml` and names the work that ends it, and `cargo deny` refuses an exception no crate needs. The test runs the task with stand-ins for cargo: a lock that is refused fails it, whichever it is | ADR-0019 / `cloister-ca2582` |
| `lint:runtime-processes` | the runtime commands start a process only where `PROCESS_STARTERS` lists it, each entry naming its exit. The modules they reach are read from their imports by TypeScript's parser, and one that imports anything but tracked files and the builtins and packages `INERT` lists, or runs code by a value it computes, is held as starting one. Each name the CLI's root hands the group is listed, and every list only shrinks. It also reads where the CLI connects to a unix socket: each module the CLI runs (`bin/cloister.mjs`'s imports, in turn) that imports a builtin that connects to one by its path (`SOCKET_BUILTINS`, each of which its test connects with) is listed in `SOCKET_MODULES` with what it connects to, and one connects to LLO's execution socket: `llo-client.mjs`, whose `callLloJson` checks what it sends | ADR-0063, amended 2026-12-21 / `cloister-17e502` |
| `lint:guarantees` | each of core's five guarantees, word for word as ADR-0081 §2 states it, names what holds it in core and on every placement kind: tests the gate runs to their end (`lint/lib/test-registrations.mjs` reads whether each does, with TypeScript's checker, and reports what it does not follow as not run), CI jobs that run on every pull request and that `ci-ok` fails on, and gaps that each name their exit. What a citation must be is one module's, `lint/lib/evidence.mjs`. It checks that a citation runs, not that it is right | ADR-0081 |
| `lint:test-contract` | each row of the threat model's test contract (`docs/security/threat-model.md` §11, and the tables of §13 and §20–§22) cites what holds it by name: a test by its file and its title, a rail, a CI job, or **OPEN** with the work that closes it, held by the same module. So a change that renames or removes a test changes the row that cites it, and a new row cites its test. A test registered over a list the file computes, which may hold no case, is cited by its group. The document is read with a Markdown parser (`readMarkdown`, `lint/lib/markdown.mjs`); a section headed "Status update" says what held on its date and is not read. The contract's short version, `docs/security/load-bearing-claims.md`, names each row by its ID in a code span, an open one under a heading `Open` and no other there; what the page says of a row is a reviewer's to check | `cloister-ca2582` |
| `mermaid:lint` | every mermaid diagram in a tracked markdown file parses, by mermaid's own parser, and avoids the shapes GitHub draws wrongly | `cloister-ca2582` |
| a README's table of files (`lint/test/readme-files.test.mjs`) | in a README, a table headed `File` has a row for each file of the directory it is for, and for nothing else: a row names, in a code span, a file git tracks by its path from the README, no file has two, and once one file of a directory has a row, each of them has. The page is read with a Markdown parser. So a new file in `src/routes/` needs its row. What a row says of its file is for a reviewer | `cloister-ca2582` |
| `lint:doc-links` | every link a tracked Markdown file gives to something of this repository leads there: to a file or a directory git tracks, and a `#fragment` to a heading, by the id GitHub gives it (`linksAndIds`, `lint/lib/markdown.mjs`, whose rule gave GitHub's own id for every heading of main on 2026-12-27). Links and headings are the parser's, so an example in a code block is no link. A URL of this repository's main is held as a path is, and another site's is not followed. A file `cloister init` copies into a scaffold (each recipe's README) is read there too, where nothing outside its recipe is: it names any other page by its URL on main. An entry under `changes/` is read from the root, where it ends up | `cloister-ca2582` |
| `lint:doc-invocations` | every `cloister …` and `task …` line in the docs' shell fences names a declared command, flags it declares, and tasks Task lists (mache's doc-vs-CLI gate). A file `cloister init` copies into a scaffold (each recipe's README) is read there: it names the scaffold's tasks alone, and no command declared `worksIn: "checkout"` | `cloister-ca2582` |
| `lint:tenant-docs` | `docs/tenants/` has a page for each tenant of the gateway's and for nothing else: each input that brings it a backend (`<input>-mcp.md`), each backend a `/mcp` route declares, and each kind of route that serves one. Its index has a row for each other kind of route the schema declares, and a page's table headed `Group` one for each backend its input brings, so a new kind, or an upgrade that brings a group, fails until a page says what it is | `cloister-c9df61` |
| `topology:docs:check` | `docs/reference/bundle-topology.md` is what `cluster.toml` renders: its bundles, where each runs, and each environment's connections as `cloister cluster graph` prints them. A page that restates a declaration is rendered from it or links to it | ADR-0087 |

The shared lesson: **an invariant with no rail is a comment.** When adding a
substrate rule, add the rail in the same change — and give it a test that runs
against the real tree, not just fixtures.

## Two hand-mirrored type surfaces, and why they still exist

`src/manifest/types.ts` mirrors `manifest/cloister.capnp`; `src/manifest/cluster-types.ts`
mirrors `manifest/cluster.capnp`, and most of its types are also generated
from that schema into `src/generated/cluster.zod.ts`.

**Do not "consolidate" it by deleting the hand copies yet.** schema-bridge
carries a field's `$Traits.doc` line into the generated file (below), but none
of the schema's `#` comments, which say why. capnp's `schema.capnp` declares
`docComment` and `capnp compile` fills it in, so the comments reach
schema-bridge, which drops them. The hand file is the only TypeScript that
says why, so deleting it trades duplication for lost documentation. Tracked
upstream as `ley-line-open-d554a0`; when comments are projected, re-export
instead.

Until then `lint`'s `type-duplication` rail asserts the two do not DIVERGE —
the real risk being silent disagreement, not duplication itself. It reads the
field names each file's `Cluster` holds, at every depth, with TypeScript's
checker, so it compares a type the two files name differently too;
`src/manifest/bundle-drift-guard.ts` holds the types, the generated `Cluster`
assignable to the hand one.

A one-line description that SHOULD reach generated files is written as
`$Traits.doc("...")` on the struct or field in `cluster.capnp` (the vocabulary
is LLO's, vendored at `manifest/_traits.capnp`). schema-bridge carries it into
`cluster.zod.ts`, `pkg/cluster/cluster.go` and the published cluster.toml
schema, where an editor shows it on hover. The `#` comments still say why;
the annotation says what the field is.

Also: both schemas declare `McpTool` and `VaultProxyService`. The `*Spec` /
`*Config` suffixes in the hand files disambiguate them; they are not
accidental renames to be reconciled.

## Recipes have TWO validity contracts — keep them reconciled

`lint:recipes` accepts `README.md` + `cluster.toml` and a
`gateway/gateway.json` the gateway reads. The init CLI's `listRecipes`
requires `cluster.toml`, `gateway/gateway.json` AND `cluster.compose.yaml`.
When the two disagreed the weaker one was the gate, so
`recipes/multi-tenant-smoke` passed lint, shipped a README telling users to
run `task init -- --recipe multi-tenant-smoke`, and the CLI answered
`unknown recipe` (`cloister-449f82` thread).

The reconciliation is a property, not a comment:
`lint/test/gate-integrity.test.mjs` asserts every recipe with a README is
instantiable by the CLI. Missing a compose file? `task recipes:generate --
<name>` writes every file a recipe's `cluster.toml` renders, and
`recipes:check` fails `task lint` when one does not match it.

## Where code goes

There is no `scripts/` directory. A file lives in the directory named for what
it is for, with its tests in that directory's `test/`:

| Directory | Holds |
|---|---|
| `src/` (tests in `test/`) | The worker: router, routes, vault, trust state |
| `cli/` | The `cloister` command. The only one of these that ships. `cli/lib/<area>` is tested in `cli/test/<area>` (cluster, facts, harness, runtime, dev) |
| `lint/` | The rails `task lint` runs |
| `gen/` | Code generators and build steps |
| `dev/` | Local launchers, smoke tests, benchmarks, git hooks |

`cli/` never imports from `lint/`, `gen/` or `dev/` (`cli/test/` may), and it
writes each import as a literal: `cli/test/cli-boundary.test.mjs` reads every
script git tracks under `bin/` and `cli/`, whatever its ending, `cli/test/`
aside, with TypeScript's parser (`lint/lib/script-imports.mjs`), and refuses an
import whose specifier is computed, which no rail can follow, and a call that
starts Task by its name. Code both
sides need lives in `cli/` and the script imports it, as
`gen/fetch-schema-bridge.mjs` does `cli/lib/runtime/llo-release.mjs`. A file in
those three that only re-exports `cli/` code is refused
(`lint/test/gate-integrity.test.mjs`). A
`*.test.mjs` anywhere outside the four `test/` directories (and `cli/test/<area>/`) is never run, and
`gate-integrity` fails on it.

## Taskfiles are hierarchical

The root `Taskfile.yml` is an **index**: it wires `includes:` and owns
the cross-cutting gates (`lint`, `verify`, `ci`, `pre-push`). Work belonging to one directory lives in that directory's own
Taskfile and is pulled in:

- `rs/Taskfile.yml` and `recipes/Taskfile.yml` are namespaced: `task rs:*`,
  `task recipes:*`.
- `lint/`, `gen/`, `dev/`, `cli/`, `src/` and `tools/harness-sandbox/` each have a
  `Taskfile.yml`, included
  with `flatten: true`, so their tasks keep the names they always had
  (`task lint:doc-links`, `task tool-schemas`, `task smoke`, `task cluster:toml`,
  `task test`). A task in one may depend on a task in another by name.

A rail or test that reads a task reads Task's graph, `taskGraph`
(`lint/lib/taskfiles.mjs`): the root and every include, flat or namespaced,
parsed, each task by the name `task` runs it by.

No task lists `sources:` or `generates:`, so a task runs every time it is
asked. A list of what a task reads falls short of it, a build's as much as a
check's, and Task ignores a task's arguments when it reads one
(cloister-ca2582). A build's own tool decides what it redoes (cargo, pnpm),
and a slow check has the tree stamp as its `status:` (`dev/tree-stamp.mjs`),
which skips it only when it passed on the tree as it is now. A task that makes
a file once guards it in its command, as `apk:keygen` does the signing key.

Adding a directory-scoped task means adding it there, not growing the root.
If a new area needs more than one task, give it a Taskfile and an
`includes:` entry.

## Commit conventions

Every commit must reference a bead, enforced by the commit-msg hook
(Golden Rule 11):

```
[cloister-abc123] type(scope): description
```

The hook auto-injects the prefix if `.rsry-bead-id` exists at the
repo root. Otherwise the `[bead-id]` prefix is **required** — the
hook has no `bead:` trailer escape hatch, so session work still needs
a real bead to reference. File one, or reference the bead the work
was discovered under.

**Name what you did, not what you were looking for.** This repo is public.
A message like "swept for <specific thing>, found none" is a sign reading
"no secrets here" — it advertises the concern to every reader while adding
nothing a maintainer needs. "OSS PII sweep" says everything useful and names
nothing. The same applies to bead titles and comments, which ship in
`.beads/beads.jsonl`.

This is a going-forward habit, not a reason to rewrite history: `main` is
public with forks, and re-SHAing published commits breaks cross-repo pins,
the `llo-execution-contract.lock.json` reachable-from-a-tag rule, and every
bead that cites a commit — a far louder signal than the message would have
been. Decided once already on `cloister-aa6a71`.

**A change's changelog entry is a file of its own**,
`changes/<bead-id>[-slug].md`, written as [`changes/README.md`](changes/README.md)
says. Don't edit `CHANGELOG.md`; `task changelog:fold` writes it.

## Architecture conventions

- **Routes are declarative** — declared in `cluster.toml`'s `[[routes]]`,
  written into `gateway/gateway.json`, instantiated by
  `src/manifest/runtime.ts`. Don't hand-code routes in `src/index.ts`.
- **Backends are kind-typed** — five variants (`durableObject`,
  `mcpProxy`, `serviceBinding`, `udsForward`, `leylineNet`). Canonical
  reference: [`docs/reference/backend-kinds.md`](docs/reference/backend-kinds.md)
  (don't re-enumerate here; that doc owns the table). Adding a new
  kind requires a schema field, a TS mirror in `src/manifest/types.ts`,
  and a runtime branch in `runtime.ts` — per ADRs 0002, 0005, 0015.
- **The wire is leyline-net at companion ↔ backend** — signed capnp
  manifests with AEAD. `src/wire/codec.ts` is the cloister-side encoder/
  decoder. Per ADR-0005 amendment, cloister ↔ companion is plain capnp
  IPC (no AEAD inside the trust boundary).
- **Trust state lives in TrustStore (singleton)** — per ADR-0012, the
  `peer_lease_counters`, `peer_attestations` and `pending_attestations`
  tables are on a hypervisor-layer singleton DO (`env.TRUST_STORE`,
  idFromName("cluster")), separate from per-repo BeadStore. Cross-DO writes
  use ADR-0003 content-addressed handoff so per-DO ACID still holds. Lease
  writes attest on every authenticated call (§13.2). An attestation's place
  in its peer's chain is the store's: `appendAttestation` links a row to the
  peer's last one in the synchronous step that writes it, no caller names
  that row, and the table refuses a row out of its place and a change to
  one. The store's one alarm sweeps the nonce ledger and lands the pending
  attestations that are due, each in one transaction and tried until it
  lands, then sets itself for whichever comes next, as every object's alarm
  does, a run that fails too (`runAlarm`, `src/storage/alarm.ts`; ADR-0012,
  amended twice 2026-12-24 and twice 2026-12-26). `applyAttestation` takes a
  write whatever becomes of its row: one the chain does not take, it keeps
  pending itself, known by its peer, its request and its content (amended
  2026-12-27). A test of a
  pending row puts it in the store with `holdPending` or `leavePending`, or
  runs the alarm with `runAlarmAfter` (`test/helpers/trust-store.ts`): the
  pool runs an alarm by the machine's clock. A test that needs a store's write to fail has its
  table refuse the row, or its removal (`refuseRows` and `refuseRemoval`,
  `test/helpers/refuse-rows.ts`), and one that needs a read to fail takes the
  table away (`loseTable`).
- **Lease verification lives in `src/routes/lease-middleware.ts`** —
  `verifyAndUpsertLease` runs the full pipeline: header parse → clock-
  skew bound → cert chain verify (the master's signature over the
  certificate as sent, then LLO's wasm) → claims required → epoch +
  validity-window check → the declared maximum lifetime
  (`[gateway.policy]`, which every lease-gated route is built with) →
  the body, up to the route's bound → Web Crypto Ed25519 request-sig verify →
  need check → replay check and counter upsert, in one TrustStore RPC. A
  request is known by the key that signed it and its nonce, whatever
  certificate it comes with (ADR-0007, amended 2026-12-26; interlace-spec
  0.2.0-draft REPLAY.md). A route reads no body itself: it gives the gate its
  bound, and what a request asks, as a value where its path says it (`asks`)
  or as a function of the signed bytes where its body does (`read`), and acts
  on the body the verdict hands it. What a refused request still sends is read
  past (`readPast`, `src/wire/bounded-body.ts`), so that its sender reads why
  (ADR-0053, amended 2026-12-28).
  Every scope, a certificate's or a token's, is read by one grammar
  (`readScope`, `src/routes/lease-scope.ts`; interlace-spec 0.2.0-draft
  SCOPES.md), and each route states what a request needs of a lease
  (`requestNeed` on `/mcp`): a valid lease alone, or a scope, which a
  granted one covers component by component (`meets`). Don't compare scope
  text by prefix anywhere.
  **Wired into `McpEdgeRoute.handlePost`** (cloister-b89fdb). The gate
  posture comes from `resolveLeaseGate` (`src/routes/lease-gate.ts`) per
  ADR-0053, and the **only** "off" is `CLOISTER_MODE=dev` *and* no
  authority (neither `DEV_CA_MASTER` nor `INTERLACE_ROOT_PUBKEY` set).
  Everything else enforces — including "no authority at all", which
  enforces and then fails closed at `resolveCABundle` with
  `-32005 CA bundle unavailable`. Unsetting `INTERLACE_ROOT_PUBKEY`
  alone does **not** disable the gate. Granularity is the deployment
  binding, NOT a per-request bypass. `cloister init`, `cluster generate` and
  `cluster up` say so of a cluster that gives its gateway no authority
  (`noLeaseAdmitted`, `cli/lib/cluster/lease-authority.mjs`), and a claim says
  whether a lease admits what it takes (`leased`,
  `src/manifest/route-claims.ts`; amended 2026-12-27). An open gate admits
  programs, and the web pages `ALLOWED_ORIGINS` names, an empty one naming
  none: `unnamedPage` (`src/routes/web-page.ts`) is its one reader, asked there
  and at `/mcp`, before the request is read, whatever the gate's posture
  (ADR-0015 and ADR-0053, amended 2026-12-26).
  The verified `VerifiedLease` (peerFp + scope + cert DER + sig)
  is threaded into `callTool` so the cross-DO `bead_create` orchestrator
  can write attestation rows against the same cert that authorized the
  call. Per cloister-492c08.
- **Cross-DO `bead_create` orchestration lives in
  `src/routes/bead-create-orchestrator.ts`** — runs the ADR-0012 handoff
  (BlobStore.put → BeadStore.writeBead → TrustStore.applyAttestation) for the
  one tool that makes a bead in the gateway's own store. `writeBead` carries
  the rest of it through: it stages the bead and the attestation it is owed, where no tool
  reads them, hands the attestation to TrustStore, and shows the bead once
  TrustStore has it. Its store's alarm takes up a bead left staged, and the
  runtime holds the run to its end though its caller leaves (ADR-0012, amended
  twice 2026-12-26). Step 1 puts the request's canonical
  bytes, the ones the lease signed, before the bead's, and the row names
  both digests (`request_hash`, `content_hash`; ADR-0007, amended
  2026-12-24). It reads the call's arguments by
  `bead_create`'s schema first (`toolArguments`,
  `src/tool-schemas/arguments.ts`), refusing one it does not take with
  -32602 before anything is written, and the row it writes is the bead the
  digest is over (ADR-0003, amended 2026-12-22 and 2026-12-26). `McpEdgeRoute.callTool` intercepts
  `tools/call bead_create` and delegates here when the lease gate is
  on. The store's other tools (search, list, close, comment, update)
  stay intra-DO: the `durableObject` backend sends each to the store as
  MCP's `tools/call` (`upstreamToolCall`, `src/mcp-client.ts`, the client
  every request of an MCP upstream is written and read by; ADR-0015, amended
  2026-12-22 and 2026-12-23). The `beads.content_hash` column links bead rows to
  their canonical-bytes digest. Per cloister-492c08; threat model §8 +
  §11 row H.5.
- **A call of any other tool that writes a bead is attested around the call:
  `src/routes/attested-call.ts`** (ADR-0012, amended 2026-12-27). Rosary shows
  a bead as it writes it, and the store's own `bead_update`, `bead_close` and
  `bead_comment` change one in place, so what the gateway attests is the call:
  a row of what was asked, before the backend is asked, and a row of what was
  answered, before the client is, with the two digests the call's receipt
  commits to. The `/mcp` route names the tools (`[[routes.mcp.attests]]`), and
  `checkGateway` refuses one no backend of the route can list.
  `test/manifest/attested-tools.test.ts` says of every tool of the gateway's
  own store, and of every one rosary's `server.json` names, whether it writes a
  bead for its caller, so a rosary upgrade that brings a tool fails until
  someone has read what it does. Don't map `bead_create` onto rosary's tool:
  the two take different arguments (ADR-0033, Amendment 3).
- **Inputs wire by capability, not by hand** — an input declares
  `provides` / `requires` (studs / anti-studs) and the matchmaker
  (`cli/lib/cluster/capability-matchmaker.mjs`, ADR-0027) resolves them during
  `task cluster:toml`. Unsatisfied, ambiguous, self-provided and cyclic
  declarations **fail the build** rather than resolving arbitrarily — that
  fail-closed property is the symbolic half of ADR-0054. Operator guide:
  [`docs/reference/capability-lattice.md`](docs/reference/capability-lattice.md).
  No input declares a lattice yet; the gate is wired so the first one is checked.
- **A field list that mirrors the schema is a bug waiting to happen.**
  `cluster.capnp` is projected to a strict zod schema (`src/generated/
  cluster.zod.ts`, every object `.strict()`), and consumers read the field list
  from *that* rather than enumerating it. The lock's rows are declared too
  (`struct ClusterLock`), a `[[generatedBackends]]` row as
  `struct GeneratedBackend`. Every command reads cluster.toml
  through the parser (`parseTomlToCluster`), `cluster resolve` and `add`
  included, which resolve one way (`resolveDeclaredInputs`). The parser lists
  no struct's fields and no union's members: it holds every key to the
  published cluster.toml schema, and reads each union and each struct a file
  leaves out by the capnp one (`cli/lib/cluster/toml-shape.mjs`). Hand-enumerating is
  how ADR-0051's `connection` shipped declarable-and-invisible, and how a
  typo'd `[inputs.*]` key was silently *erased* from cluster.toml by the
  round-trip. The writer (`cluster-to-toml.mjs`) still lists fields by hand,
  so a test holds it to the parser's read for every key the published schema
  offers, at each value it takes (`cli/test/cluster/roundtrip-every-key.test.mjs`).
  capnp's native `= value` defaults are honoured as of LLO f72fca,
  so a default is declared once in the schema and nowhere else. The exception
  that proves it: required-ness. capnp has no required fields, so
  `toml-to-cluster`'s check 4z states what the schema structurally *cannot* —
  that is the one case where an explicit list is right.

- **A route's path is where it is mounted, and it matches by its claims**
  (ADR-0002, amended 2026-12-24). Each kind states what it answers in
  `src/manifest/route-claims.ts`: methods, an optional host, and pathnames in
  `URLPattern`'s syntax (Web Platform standard, workerd-native, no regex). A
  kind that serves fixed paths states its mount there (`FIXED_MOUNTS`), an
  `httpProxy` takes all of its path (`beneath`), and a tenant row what its
  mode matches. A route carries its `claims`, and its `match` is
  `claimMatcher(claims)` (`src/router.ts`). A request no route takes is
  answered 405 where the claims name other methods at its path, with `Allow`
  naming them (`methodNotAllowed`), and 404 where they name none (amended
  2026-12-25). `checkGateway` refuses a claim outside its route's
  path and a route the routes before it answer in full. A new path a route
  serves is a claim, not a pattern compared in `match()`: the check reads it
  under Node, where the CLI runs it. A path read by GET is claimed for HEAD
  too (`READ`), and one answer is written for both: the runtime sends a
  HEAD's without the content. The disclosure alone takes no HEAD, since its
  receipt is over the body it sends. A route that relays a request whole
  returns `relayed(binding, peer, url, request)` (`src/routes/relay.ts`),
  which follows no redirect and answers 502 when the peer gives no answer. A
  relay hands on no field of a connection, either way (`connectionFields`,
  `vault/src/relayed-fields.ts`), and an interim (1xx) response is no answer
  (amended 2026-12-26). Before it asks a route, the Router reads which host a
  request is for (amended 2026-12-26). A tenant's host is its row's at every
  path (`HostClaim`). Any other must be one of the gateway's names
  (`unnamedHost`, `src/routes/gateway-names.ts`): an address, `localhost`, the
  placement's `CLOISTER_NAMES` or a host the operator's `ALLOWED_HOSTS` holds.
  A request for one that is not gets the 404, so a test that asks through the
  Router asks by `localhost`.
  The URL is the peer's with the client's path joined beneath it, never
  resolved against it, and a prefix comes off a path by `pathBeneath`.
- **Disclosure endpoint lives in `src/routes/disclosure.ts`** —
  `GET /interlace/peers/{fp}` streams a peer's lease counter, attestation
  chain + pending state as JSONL, with sealed cursors and constant-time
  404 error responses (threat model §9). Each attestation record carries the
  request its lease signed (`request_hash`, `request_b64`), read from
  BlobStore in one call that bounds a page's bytes (`getWithin`), so a
  holder of the page and the master key checks a row without the gateway
  (ADR-0007, amended 2026-12-24; interlace-spec 0.2.0-draft DISCLOSURE.md,
  whose §5 runs as `test/helpers/disclosure-check.ts`, held to its vector). Declared as a `disclosure`
  route kind (`manifest/cloister.capnp`). Lease-gated whenever the gate enforces
  (see `resolveLeaseGate` above — not merely "when
  `INTERLACE_ROOT_PUBKEY` is set"); scope `disclosure:<fp>`, the fingerprint
  written as a scope value (`disclosure:sha256%3A…`).
  Auth-failure collapses into the same constant-time 404 to avoid
  peer-existence + cert-validity oracles: the gateway's one 404 (`notFound`,
  `src/routes/not-found.ts`), which the Router gives a request for a path no
  route takes and a tenant row one it cannot dispatch (ADR-0002, amended
  2026-12-25).
- **What the gateway gives a client to bring back is sealed for that client**
  (ADR-0015, amended 2026-12-26). TrustStore makes the key, and makes and
  checks each seal under it (`seal`, `sealHolds`; `src/storage/seal-key.ts`),
  so no setting holds one. On MCP 2026-07-28 a tool may answer a call with a
  request for its client's input: the state it gives with it reaches the client
  sealed for that peer and that tool (`src/routes/sealed-text.ts`), and a
  call that brings any other is refused before a backend is asked. A
  disclosure page's cursor is sealed there too, for the page's peer
  (ADR-0007, amended 2026-12-27). An
  `mcpProxy` backend tells its upstream only which of MCP's kinds of request the
  client of the call declares that it takes (`inputCapabilities`,
  `src/backends.ts`), and the edge holds every backend's result to them
  (`writtenToolResult`).
- **Threat model is the contract** for the lease/attestation surface —
  `docs/security/threat-model.md` (math-friend authored, cross-linked
  from ADR-0007/0011/0012 frontmatter). Adding a new seam (cert mint,
  bundle fetch, lease step, counter write, cross-DO handoff, disclosure
  endpoint, compute substrate) means extending the model first, and each row
  of its test contract cites what holds it (`lint:test-contract`).
- **Credential injection happens in one place: `vault/src/inject.ts`**
  (ADR-0082). The vault's Durable Object applies the service's declared
  strategy to the credential, with the declared base and the route-parsed
  path. The credential is the secret in the binding the service names
  (`credentialBinding`), read at each call, or else one stored for the caller,
  which is only sent to the upstream it was stored for (ADR-0058, amended
  2026-12-29). LLO's
  injection vectors run through the Durable Object in
  `test/routes/credential-isolation-conformance.test.ts`. Don't add a second
  injection path; the egress boundary that will share this one is the north
  star ADR-0082 names. What an upstream base is, is one rule in that file
  (`upstreamBaseRefusal`: https, no username or password, no query or
  fragment, written as a URL parser writes it), held where a base is declared
  and where a credential is stored, and one function there writes every URL a
  request to an upstream is made with (`upstreamUrl`). Neither reads an
  address: where a request may go is the gateway's way out, which Inv 22
  holds and `lint/test/workerd-outbound-addresses.test.mjs` watches. Every
  request to an upstream is computed in that file, the audit passthrough's
  too: `forwardedHeaders` says which of the caller's headers it carries, and
  `outboundRequest` makes it, following no redirect (ADR-0082, amended
  2026-12-21). What of the answer returns is said there too
  (`returnedResponse`: every header but its connection's own and the cookies an
  upstream sets for the vault's credential), and `wireResponse`
  (`src/routes/vault-proxy.ts`) writes what happened to a call
  (`VaultOutcome`): a refusal in the constant shape of its class, the
  upstream's answer as it was written, but for the two headers the capability
  keeps for the proxy (`RESERVED_RESPONSE_HEADERS`).
- **What cloister sends LLO's execution provider is checked in one place:
  `callLloJson` (`cli/lib/runtime/llo-client.mjs`)** (ADR-0063 §1). Before it
  connects, it checks the line it writes, read back, against the pinned
  artifact (`src/generated/llo-execution-tools.json`), and it checks the reply
  against the same artifact, with the validator ADR-0067's checks use
  (`cli/lib/runtime/json-schema-subset.mjs`), which refuses a keyword it does
  not implement. Build a request through `lloExecutionRequest`. No other
  module the CLI runs connects to LLO's socket: `lint:runtime-processes`
  lists each that imports a builtin that connects to a unix socket, with what
  it connects to (`SOCKET_MODULES`).
- **A declared skill's state is read in one place: `readSkills`
  (`cli/lib/harness/skills.mjs`)** (ADR-0061). A run, `cloister run --dry-run`
  and `cloister skills` ask it, and take the directory from the declared
  harness (`harnessStateDir`, `cli/lib/harness/targets.mjs`). Which states
  refuse a run is stated once beside it (`skillRefusal`): ABSENT, CHANGED and
  UNREADABLE, the state of a skill holding anything but directories and files
  it can read. The dry run reads the declaration with the function a run reads
  it with (`describeRun`), so it refuses what a run refuses of it. Don't
  classify a skill, decide what a state refuses, or name a harness's
  directory, anywhere else.
- **A placement runs a bundle's image by digest, through one resolution in
  `cli/lib/oci-artifact.mjs`** (ADR-0083). `bundleImageSource` decides which
  image: the operator's, else a producer's, else the one its inputs name.
  `pinnedImage` pins it: a digest the declaration writes, then the lock's
  pin, then unpinned, named in the render's header. A reader with
  cluster.toml and the lock takes the decision through `decidedImage`: the
  Kubernetes lowering, `cluster k8s --locked` and `inspect` do, and the
  microVM placement reads the deciding lock row through `lockedPin`. A bare
  name (no registry, no digest) is a local build: never looked up in any
  registry, since Docker would read it as Docker Hub's, and pinned by the
  operator's `[[localBuilds]]` row. Pass `writeLockfile` the cluster as the
  parser reads it (`parseTomlToCluster`), so declared rows survive:
  `operatorImages` refuses one read as TOML alone, whose bundles name no
  image. Don't have a placement read `image` directly.
  A reference is read as Docker reads it, as written, by `parseImageRef`
  (`imageRefProblem` says why one is refused), and its digest is sha256:
  `cli/test/runtime/image-reference.test.mjs` holds the reading to Docker's
  (ADR-0083 §2, amended 2026-12-22). Don't split or trim one by hand.
  Every command reads `cluster.lock.toml` through `readLock`
  (`cli/lib/cluster/lockfile.mjs`). A lock names its format first
  (`cloister/lockfile/v2`, and a v1 lock is read as v2), its rows are the
  ones `struct ClusterLock` declares, read strictly by the schema generated
  from it, and `heldLock` holds them to the rows the lock's writers write,
  naming a row it refuses. Every writer writes the lock through `lockText`,
  and a regeneration reads the lock it replaces with `previousLock`
  (ADR-0083, amended 2026-12-22: the lock is read one way, and its rows are
  declared). Don't parse the lock anywhere else. A command that acts on
  `cluster.toml` too reads the two together, by `readResolvedCluster`
  (`cli/lib/cluster/cluster-lock.mjs`), which refuses a lock another
  `cluster.toml` resolves to: it compares what the resolver writes of the
  declaration, by the functions the resolver writes it with (ADR-0026, amended
  2026-12-27). So a test that pairs the two pairs what a resolve would leave.
- **Each bundle has a network namespace of its own** (ADR-0091). A program that
  serves a port on loopback alone, whatever address it is told, says so on the
  port (`loopbackOnly`), and the placement presents it: compose with a relay, a
  container of the gateway's image that serves `relay.capnp`, and a microVM's
  runner by itself. The relay has the port's number, so under compose the program
  is told another (`relayedPorts`, `cli/lib/cluster/connections.mjs`). The relay
  holds the namespace, and `cluster up` stops a container left in one the relay
  no longer has (`leftBehind`, `cli/lib/cluster/compose-containers.mjs`).
- **A run starts from its bundle's image and the state its bundle declares**
  (ADR-0078 §8). Compose starts a container that has ended again as it was left,
  so `cluster up` removes each that has, and compose makes a new one
  (`clearLastRun`, `cli/lib/cluster/compose-containers.mjs`). What a bundle needs
  from one run to the next is its `state`, never a file it left behind.
- **A bundle given the workspace runs as the workspace's owner under compose**
  (ADR-0078 §3, amended 2026-12-27): `cluster up` asks the engine which user of
  a container that is, and refuses by name where none is
  (`cli/lib/cluster/workspace-user.mjs`). So don't let a check of such a bundle
  give it a directory every user may write.
- **A command acts on the cluster directory it is asked of**, `--dir`'s or else
  the current one (ADR-0026, amended twice 2026-12-27); `cloister run`, which
  starts the checkout's gateway, reads the checkout's. It finds that
  directory's two files through `cli/lib/cluster/cluster-directory.mjs`, whose
  functions have no directory to fall back on, and declares `--dir` in
  `cli/surface.mjs`. So a test that runs one in its own process names the
  test's directory: with none named, it acts on this checkout.
  `cli/test/cluster/cluster-directory.test.mjs` runs every such command, and
  refuses a script of the CLI's that joins either file's name to a directory
  itself.
- **One call to a Durable Object carries at most 32 MiB**, so the registry's
  blobs cross to and from the blob store in parts of at most 8 MiB
  (`BLOB_PART_SIZE`), and what has arrived of an upload is held in the store
  (`src/storage/blob-uploads.ts`), never in an isolate's memory: a push's next
  request may reach another one (ADR-0003 and ADR-0029, amended 2026-12-25).
  Send a part as a copy (`slice`), not a view (`subarray`), which crosses as
  the whole buffer it looks into. The registry takes a manifest once its
  repository holds what the manifest names (`pushedManifest`,
  `src/routes/oci-manifest.ts`). A membership row is written by a push of its
  own content and nothing else, so a manifest gives its repository nothing it
  names (ADR-0029, amended 2026-12-25).
- **Two CAS hash algorithms, intentionally distinct.** SHA-256
  (`crypto.subtle.digest`) is the application-layer digest: bead
  `content_hash`, attestation references, default BlobStore keying.
  BLAKE3-256 (wasm32 FFI to LLO `leyline-cas-ffi`, synchronous via
  `src/wire/cas-hash.ts`) is the substrate digest: blob identity in
  build-cache/v1, arena roots. The build-cache/v1 wire overloads the
  OCI `sha256:` prefix with BLAKE3 hex — `algorithmOf`
  (`src/storage/canonical.ts`) checks a digest a caller names against both
  algorithms, for a `put` and for an upload's commit. See
  `leyline-schema-spec/build-cache/v1/wire/digest-encoding.md` for the full
  encoding rule.

## In-flight substrate work (ADRs 0007–0036)

Per-ADR **design** status is generated at
[`docs/adr/INDEX.md`](docs/adr/INDEX.md) from each ADR's frontmatter;
**implementation** status lives in the ADR's tracking bead + git — never
hand-restated in prose (see the source-of-truth note above; this is why
we don't keep a parallel status ledger). The table below is the
decade-thread index only: it names the post-0007 decade additions +
their decade-thread home.

| ADR | Decade thread |
|---|---|
| 0007 — Interlace substrate (Signet leases + attestation + discovery) | `interlace-substrate/identity-lease`, `/attestation`, `/discovery` |
| 0008 — companion pool / load balancing | `interlace-substrate/adrs` |
| 0009 — compute substrate portability (Linux / Firecracker / WASM / unikernel) | `interlace-substrate/adrs` |
| 0010 — vault + bundle clusters | `interlace-substrate/vault` |
| 0011 — hypervisor / bundle boundary (three-criterion test) | `interlace-substrate/adrs` |
| 0012 — TrustStore vs BeadStore (DO classification correction) | `interlace-substrate/adrs` |
| 0013 — slice-grant enforcement (V8 isolate + service-binding-as-syscall) | `interlace-substrate/vault` |
| 0014 — pluggable KEK source (Keychain / libsecret / file / env) | `interlace-substrate/vault` |
| 0015 — MCP-Proxy-Server alignment (`mcpProxy` backend rename) | `interlace-substrate/adrs` |
| 0016 — cloister as private MCP registry | `interlace-substrate/adrs` |
| 0017 — workerd-config generator rationale | `interlace-substrate/adrs` |
| 0018 — notme co-location (Alternative 4: split surface) | `interlace-substrate/vault` |
| 0019 — sign-only trust-anchor-helper protocol | `interlace-substrate/vault` |
| 0020 — adversarial red-team rotation charter | `interlace-substrate/adversarial` |
| 0021 — per-bundle vault DO instances (ADR-0013 design impl) | `interlace-substrate/vault` |
| 0022 — *reserved-but-not-drafted* (schema-bridge positioning, `cloister-ae587d`) | — |
| 0023 — host-path resolution (`CLOISTER_DO_PATH` macOS unblocker) | `interlace-substrate/adrs` |
| 0024 — `cloister/credential-isolation/v1` capability | `interlace-substrate/credential-isolation` |
| 0025 — bidi TOML ↔ capnp pipeline (`cluster.toml` operator surface) | `interlace-substrate/adrs` |
| 0026 — tool composition model (Nix-flakes-shaped, MCP-registry-resolved, content-addressed, Interlace-signed) | `interlace-substrate/adrs` |
| 0027 — substrate-as-kernel: capability matchmaker (n-dim) | `interlace-substrate/adrs` |
| 0028 — capability identifier scheme (three concerns, three names) | `interlace-substrate/adrs` |
| 0029 — per-repo membership boundary for OCI registry | `interlace-substrate/adrs` |
| 0030 — multi-workerd substrate (process-level tenant isolation) | `interlace-substrate/adrs` |
| 0031 — `cloister.capnp` as build artifact | `interlace-substrate/adrs` |
| 0032 — *reserved-but-unused* | — |
| 0033 — bd as cloister-mediated bead substrate (rsry MCP + bd storage) | `interlace-substrate/adrs` |
| 0034 — true multi-tenant access spec across rosary/mache/ley-line/notme/signet | `interlace-substrate/adrs` |
| 0035 — cloister ↔ LLO boundary (bridge crates in cloister, leyline-* in LLO) | `interlace-substrate/adrs` |
| 0036 — schema-bridge multi-output IR (Phase 1 in cloister, Phase 2 lift to LLO) | `interlace-substrate/adrs` |
| 0037 — *reserved* (secure MCP ingress transports, `cloister-22a5ca`) | — |
| 0038 — derive bundle image from `server.json` `packages[].oci` | `interlace-substrate/adrs` |
| 0039 — securing local Durable Object SQLite at rest | `interlace-substrate/vault` |
| 0040 — harness-in-cloister (control + credential + audit plane) | `interlace-substrate/adrs` |
| 0041 — OCI image-publish contract (each backend repo publishes its own distroless image) | `interlace-substrate/adrs` |
| 0042 — turnkey local harness run (`task harness:dev`; dev-mode seams behind `CLOISTER_MODE=dev` + `lint:no-dev-mode` rail) | `interlace-substrate/vault` |
| 0043 — cloister as the isolated delivery plane for skills/agents/tools (harness gets skills via cloister not the filesystem; load-event receipts) | `interlace-substrate/adrs` |
| 0044 — compute-isolation substrate (libkrun microVM, HVF+KVM one mediator; host-mediated policy fs) | `harness-substrate/compute-substrate` |
| 0045 — leyline-sign lift to LLO (signing-substrate consolidation; cloister bridges LLO `ll-sign` like cloister-cas bridges leyline-cas-ffi) | `interlace-substrate/adrs` |
| 0046 — mediated-capability core (syscall / rpc / ipc as 1:1 transport adapters over one core) | `harness-substrate/compute-substrate` |
| 0047 — vault bundle-identity (per-bundle DO instances + notme DPoP-token verify) | `interlace-substrate/vault` |
| 0048 — unified tool primitive (cloister defines tooling; definition-inside-the-boundary) | `interlace-substrate/adrs` |
| 0049 — cloister host-runtime (one composed native runtime: nono + leyline-fs + libkrun) | `harness-substrate/compute-substrate` |
| 0050 — FS-mediation approach (content-addressed rootfs + VM isolation as the substrate) | `harness-substrate/compute-substrate` |
| 0051 — same-host UDS as an input transport | `interlace-substrate/adrs` |
| 0052 — bead merge algebras converged twice — unify into one specification | `interlace-substrate/adrs` |
| 0053 — unified lease-gate authority resolution (one resolver; empty authority fails closed) | `interlace-substrate/identity-lease` |
| 0054 — neuro-symbolic dispatch (the model parses, the substrate decides) | `interlace-substrate/adrs` |
| 0055 — RFC 9728 protected-resource metadata (discoverable OAuth resource server) | `interlace-substrate/adrs` |

Decade `interlace-substrate` is the active workstream. `rsry_decade_list`
+ `rsry_thread_list --decade interlace-substrate` show the live queue.

In-flight MCP-spec-alignment work (cloister-as-MCP-Proxy-Server formalization)
is tracked in the `mcp-spec-alignment` thread; draft SEP at
[`docs/mcp-seps/`](docs/mcp-seps/).

## What NOT to add

- **Auth bypass.** ADR-0007 amendment 2026-05-08 explicitly removed
  `INTERLACE_DEV_BYPASS`. When the lease middleware lands, it ships
  always-on. Dev workflow uses `notme` to mint short-lived dev certs
  against a real master.
- **Userspace WireGuard in cloister.** Workerd has no kernel access;
  apko runs unprivileged. Off-platform peers use CF Tunnel / WARP per
  `docs/deployment/off-platform-peers.md`.
- **A credential outside the vault.** A credential for an upstream is a
  secret the deployment gives the gateway, under the binding a vault service
  names (`credentialBinding`, ADR-0058, amended 2026-12-29), and the vault
  alone reads it. It is never a `[vars]` entry, a literal in `cluster.toml` or
  another bundle's variable. A connection's `vaultSlice` is withheld until a
  transport carries a credential (ADR-0051 §5).
- **Hand-coded route registration.** Goes in the manifest, not in TS.
- **New Rust.** Cloister keeps none (ADR-0084). When it needs LLO's Rust, it
  asks LLO for a surface that is not Rust, and `lint:rust-exits` refuses a new
  crate.
- **A permanent or structural exemption.** A placement a bundle cannot use yet
  is an engineering effort, not an impossibility (ADR-0080). The host runs
  only the platform; every bundle is a guest, the gateway included. A
  `process` rationale says what the bundle needs that no guest placement gives
  it yet, and names the work that ends that. Inv 13 refuses one that names no
  exit or opens with a retired label.

## Operator-facing knobs (2026-06-24 additions)

- **`perTenant: Bool` on BundleSpec** (cluster.toml, default false) —
  per ADR-0034 + cloister-cedcf3. Operator declares a bundle as
  tenant-scoped, and the compose file runs it as one service per tenant
  (`tenantInstances`); every other placement runs a bundle once, so the
  parser refuses a perTenant bundle placed there, and one that no tenant
  reaches (ADR-0078 §6, amended 2026-12-28). An input that runs once per
  tenant runs in such a bundle: `tenancy.mode` is withheld (ADR-0030 §A5). See
  [`docs/reference/tenancy-model.md`](docs/reference/tenancy-model.md).

## When to write an ADR

If you're about to:
- Add a new manifest schema field on `Gateway`, `Bundle`, `Backend`, or `Route`
- Change the wire format at any seam (public face, IPC, companion ↔ backend)
- Touch the trust boundary (auth, identity, vault scoping, attestation)
- Pick a new substrate target (host runtime, deployment shape)
- Make a decision someone might want to reverse later

…draft a numbered ADR in `docs/adr/` before the implementation. The
ADRs are written for "the careful reviewer in six months who has
forgotten everything and needs to understand why." Keep that reader
in mind.

## Working in worktrees

`rsry dispatch` creates worktrees under `~/.rsry/worktrees/cloister/<bead-id>/`.
Three gotchas to know:

1. **`pnpm install` doesn't auto-run** when `git worktree add` creates
   a new tree. Run it manually before `task lint`.
2. **The pre-push hook enforces the pinned pnpm.** It reads
   `package.json#packageManager` and refuses to run the gate with a
   `pnpm` that reports another version. Any pnpm 10 or newer switches to
   the pinned release by itself inside the repository, and the hook falls
   back to Corepack, so it fails only where `PATH` holds neither. If it
   fails before Task starts, put a pnpm on `PATH` (`npm install -g pnpm`).
3. **The hook is the repository's, not the worktree's.** Git runs hooks
   from one directory for every worktree (`git rev-parse --git-path
   hooks`), so `task install-hooks`, run in any checkout, installs it for
   all of them, and each push runs the pushing checkout's own
   `dev/git-hooks/pre-push`. The hook clears git's repository variables
   before the gate, so a test's git in a fixture of its own writes only the
   fixture.

Tracking bead for these: file one when they bite a real piece of
work.
