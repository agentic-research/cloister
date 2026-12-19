# Changelog

All notable changes to cloister are tracked here. Format roughly follows
[Keep a Changelog](https://keepachangelog.com/); the project is pre-1.0,
so we batch changes by month rather than ratcheting semver per release.

## [Unreleased]

Tracking via the bead store (`rsry_list_beads --repo cloister --status open`).

A change adds its entry as a file of its own under
[`changes/`](changes/README.md), so two open changes never edit the same
lines of this file. `task changelog:fold` writes those files into the month
sections below and deletes them. Everything above `## [0.1.0]` is unreleased.

## 2026-12

### 2026-12 — The test run keeps Node's compile cache out of what it counts as left

- `task lint` failed on a checkout where the `pnpm` found first on PATH was
  a pnpm 10, which switches to the release `package.json` pins, as this
  repository documents. A pnpm 10 turns Node's compile cache on before it
  switches, and Node keeps it in `node-compile-cache` under the temp
  directory. The test that starts pnpm inherits the run's temp directory, so
  the run counted the cache as something a test left, and failed with every
  test passing. With the pinned pnpm first on PATH, as in CI, nothing was
  left.
- The run now links `node-compile-cache` to the shell's temp directory, as
  it links tsx's cache: a tool's cache is kept from one run to the next and
  is nothing a test made. npm and TypeScript's `tsc` turn the cache on too.
- A test starts a Node that turns the cache on and holds the name to where
  Node keeps it.

### 2026-12 — The runtime commands start a process only where a list names it

- `task done`'s rule 50 counted the lines naming a call that starts a
  process in two directories, against a baseline of 9. It counted import
  lines and a renamed injection, missed the two command modules split from
  `runtime.mjs`, and failed on main at 10, and no CI job runs `task done`.
- `lint:runtime-processes`, in the gate, reads the modules the runtime
  commands reach from their imports, with TypeScript's parser, from the
  group's module and each module whose function the CLI's root hands it. A
  module that imports anything but tracked files and the builtins and
  packages `INERT` lists, or runs code by a value it computes (a computed
  `import()`, `eval`, `process.getBuiltinModule` and the like), is held as
  starting a process, and `PROCESS_STARTERS` lists it with its exit
  (ADR-0063, cloister-17e502). Each name the root hands the group is listed
  too, and an entry no longer needed is refused, so the lists only shrink.
- It holds three modules: the compatibility client and its installer, which
  go with the host runtime (ADR-0079, ADR-0084), and the generated schema's
  loader, whose tsx starts esbuild's service in a checkout to strip the
  schema's types. That one goes when the CLI loads the file with Node's own
  type stripping.

### 2026-12 — `task serve:local` gives workerd only what a placement writes

- `task serve:local` started workerd with the shell's environment, the
  gateway host's declared values set over it. workerd reads variables of
  its own: WORKERD_ALL_AUTOGATES turns every autogate on for every Worker in
  the process, and SSL_CERT_FILE and SSL_CERT_DIR name the certificates it
  trusts. One set in the shell reached it, where no placement sets one.
- It now gives workerd what a placement writes for the gateway's host and
  nothing else: each literal the host declares, the empty text included, as
  compose writes it; each secret from the shell's variable of its row's
  name; and the authorities (ADR-0075 §18). A trust store or time zone set
  in the shell no longer applies: workerd finds the host's own, as the image
  finds its own.

### 2026-12 — `cloister run` reads cluster.toml through the CLI's one reader

- The harness read `[[gateway.harnessTargets]]`, `[[gateway.vaultProxyServices]]`
  and `[[gateway.skills]]` with a bare TOML parse, unchecked. A `stripEnv`
  written as one string was spread into its characters, so the variable it
  named, the target's key, stayed in the confined harness's environment.
- It reads them through `parseTomlToCluster`, which every cluster command
  uses. A value of the wrong type, a key the schema does not define, and a
  target the reader refuses (a repeated name, no owner's URL, an undeclared
  service) stop the run with a usage error that names the file.
- The harness's strict type-check reads the reader's type from
  `toml-to-cluster.d.mts`, and its targets, services and skills are the
  generated schema's types, read-only as the reader returns them.

### 2026-12 — Every task runs when it is asked

- No Taskfile task lists `sources:` or `generates:`. Task skipped a build
  while the files its list named were unchanged, and the lists fell short of
  what the builds read: `bundle` bundles the gateway's declaration reader,
  `src/manifest/declaration.ts`, which its list left out; `cluster.capnp` and
  `cli.capnp` import `manifest/_traits.capnp`, which no generator's list
  named; and `tool-schemas` writes what the locked zod makes of its input. A
  change to one of those left the earlier output in place. The checks dropped
  their lists earlier for the same reason.
- A build's own tool decides what it redoes: cargo and pnpm keep their own
  records, and each generator and bundler took 0.4 to 2.5 seconds warm. A
  slow check is still skipped by the tree stamp, only when it passed on the
  tree as it is now.
- `apk:keygen` makes the image's signing key once, and its command makes none
  while the key is there, so no run of Task replaces it, `--force` included.
- `lint/test/gate-integrity.test.mjs` refuses a task that lists `sources:` or
  `generates:`, and a `status:` other than the tree stamp.

### 2026-12 — `serviceBindingProxy.upstreamHost` retires

- It named the host of the identity route's upstream URL. The route wrote
  that host as a literal and never read the field, and since ADR-0075 §18 it
  writes the authority the gateway's host dials. The gateway's check held
  the field to `"notme-bot"`, so every cluster declared a value that changed
  nothing.
- Both schemas keep its ordinal (ADR-0004), and the generated files describe
  it as retired. The `cluster.toml` parser and the gateway's declaration
  reader each refuse a value and say to remove it, and the canonical
  `cluster.toml` leaves the key out. The gateway's types leave it out, as
  they leave out the `httpForward` backend kind.
- This repository's cluster and the `agent-cluster` and `rosary-dev` recipes
  no longer write it.

### 2026-12 — A request through a connection names the authority its host dials

- workerd sends a request's URL authority as its `Host`, and drops a `Host`
  header the Worker sets. The gateway addressed each request through a
  binding to a made-up host (`upstream`, `companion`, `notme-bot`,
  `internal`, `kek-helper`), and tenant dispatch sent the client's own. A
  peer that reads `Host` read a name not its own: mcp-go answers 403 to a
  non-loopback `Host` on a loopback listener, and Knative routes by it
  (ADR-0075 §18).
- Every request through a binding is now `http://<authority><path>`, built
  by `addressed` (`src/core-env.ts`). The authority is what the gateway's
  host dials: the host and port of the address the placement gives the
  binding, as a URL writes them, or `localhost` for a unix socket and for a
  binding given no address. Tenant dispatch sends the client's path and
  query, its prefix stripped, to the tenant's.
- The placement gives the authorities with the addresses, in one variable of
  the host's environment, `CLOISTER_AUTHORITIES` (a JSON object from binding
  name to authority). `hostStart` replaces `hostFlags` and returns both the
  flags and the variable. Compose and `task serve:local` set it, and the
  render binds it on the gateway's Worker. The parser refuses an env row of
  that name on the gateway's host.
- The gateway's workerd entry refuses to start when the variable is unset,
  is not a JSON object, or holds a value that is not an authority, naming
  the binding and never the value. A host started by hand sets it, `{}` when
  no binding leaves it: `task image:run` does, and GETTING-STARTED's
  `docker run` of the image.
- An address given with `task serve:local -- --external-addr=…` is read in
  any spelling workerd reads (`-e` or `--external-addr`, joined by `=` or as
  the next argument), the last one winning, and its authority is given with
  it.
- `gen/test/emit-workerd-code.test.mjs` runs the built gateway with a peer
  over loopback and over a unix socket, and each refusal.

### 2026-12 — One function provides the Worker's wasm modules, to the CLI and the Taskfile

- The Worker imports two wasm modules no checkout tracks. `cloister dev serve`
  provided them through `ensureWorkerArtifacts`, and the Taskfile provided
  them again from two tasks of its own, `llo:wasm` and `rs:cas:wasm`, which a
  test held to the CLI's list by the files they said they made.
  `cloister dev wasm` runs only that function, and `worker:wasm`, which every
  task that bundles the Worker runs, runs `cloister dev wasm`. `llo:wasm`
  and `rs:cas:wasm` are gone: `task test` runs `worker:wasm`, and `rs:test`
  runs only the Rust test suites.
- It fetches `leyline_sign.wasm` and checks it against the digest
  `schema-bridge.lock.json` pins, and cargo builds `cloister_cas.wasm`, so a
  run with nothing to do takes under a second.
- `lint/test/worker-wasm.test.mjs` holds `worker:wasm` to
  `cloister dev wasm`, each task that bundles the Worker to running it, and
  every other task to making none of the modules.
  `cli/test/dev/cli-dev.test.mjs` holds `dev wasm` to the function, whose own
  test holds what it provides to the modules `src/` imports.

### 2026-12 — A port's listen address is given by its placement

- A bundle's `args` name the address of one of its ports, and each placement
  writes it as it gives that port: `${CLOISTER_ADDR_<port>}` (host and
  number), `${CLOISTER_HOST_<port>}` or `${CLOISTER_PORT_<port>}`. The host
  is every address, `0.0.0.0`, where peers reach the port over the
  placement's network (compose on a network of its own, a pod, Knative,
  Cloud Run), and loopback where nothing outside the process's namespace may
  reach it (a microVM guest, compose in another bundle's namespace, a port
  exposed `none`, a run on this host). The number is the port's own
  (ADR-0078 §5). Before, each bundle wrote a literal, and one written for a
  placement was wrong in the next.
- `cluster.toml` is refused when an argument names what no placement can
  give: a port the bundle does not declare, a port served on a unix socket,
  or `${CLOISTER_` beginning no token. The prefix is refused in an
  `entryPoint` and in an env row, where nothing gives it.
- mache declares `--http ${CLOISTER_ADDR_mcp}`, which each placement it has
  gives as `127.0.0.1:7532`, what its `args` wrote before; the three recipes
  that wrote `localhost:7532` write the token too. mache listens only on
  loopback, so a placement that gives it every address is one where it stops
  at start, naming the address (ADR-0075 §16).
- `cloister inspect` compares a workload's arguments with the address its
  placement gives each port.
- `task serve:local` reads the address of each peer that is a bundle reached
  at a TCP port, mache and notme, from `cluster.toml`, as the dev launcher
  does when it starts mache and gives a bundle its connections' addresses:
  one function, `hostTarget`, finds what a connection reaches on this host.

### 2026-12 — What a knative bundle's directory applies is created where `cluster k8s` says

- `cluster k8s` writes a knative bundle's directory to be applied in the
  namespace its Knative Service states (`kubectl apply -n`), and kubectl
  refuses a namespaced object there that states another. A ConfigMap, Secret
  or workload in the bundle's manifest that stated another namespace passed
  the checks, and the apply line failed on it. It is now refused by name, with
  the namespace the directory is applied in. A Namespace may still be
  declared, and a Service that states no namespace keeps a directory applied
  in none, where each object is created in the one it states.
- A file several bundles name is copied into each of their directories, and
  each is applied whole, so another bundle's Knative Service in it was
  created from every one of them. It is now refused unless it is the Service
  of another bundle placed knative, exactly as that bundle's manifest defines
  it, and states the namespace of each directory that copies it and is applied
  in one. A Service no bundle has was created and never checked. One that
  stated no namespace was created in two: the namespace of the other bundle's
  directory, and kubectl's current one.

### 2026-12 — Every tracked shell script passes ShellCheck

- Nothing read a shell script before it ran. `task lint:shell`, in
  `task lint`, runs ShellCheck over every tracked file that is one: named
  `.sh` or `.bash`, or with a first line that names a shell. A script in a
  shell ShellCheck does not read is refused. No `.shellcheckrc` and no
  `SHELLCHECK_OPTS` is read, so a machine's own settings do not change what
  it reports.
- What it found is fixed. `dev/e2e-smoke.sh` read seven results as
  `test && pass || fail`, which runs `fail` too if `pass` fails; each is an
  `if` now. `tools/dolt-grpc-demo/microvm/build-images.sh` split a string into
  arguments to check each tool's version; a function takes them. Three loop
  variables in `dev/lowered-kind.sh` were never read. The pre-push hook's
  `node -e` held a JavaScript template literal in single quotes, which reads
  as a shell expansion left unexpanded.
- Two kinds stay, each with a directive and its reason: a cleanup function a
  trap runs, which ShellCheck reads as unreachable and, from 0.11.0, as never
  invoked, and two commands whose
  `$` is for the container's shell.
- CI's lint and verify jobs install ShellCheck from the Ubuntu archive, and
  the README names it beside the gate's other tools. A later ShellCheck
  reports what an earlier one does not, so a tree an older one passes can
  still fail in CI, whose report a merge is held to.
- Shell written inside a workflow step or a Taskfile command is not read by
  it yet.

### 2026-12 — A check is skipped only when it passed on the tree as it is now

- Task skips a task as up to date when the files its `sources:` list are
  unchanged. A list fits a build: it names what the build's outputs are made
  from. It did not fit a check, which reads what it reads. Traced, most of
  the checks `task lint` ran read files their lists left out, so a change to
  one of those passed the gate without running the check. A list ignores the
  task's arguments too: after `task inputs:pull -- --print`, a preview,
  `task inputs:pull -- --yes` pulled nothing, and after
  `task cluster:toml:export` printed the TOML,
  `task cluster:toml:export -- --write <path>` wrote nothing.
- A task that makes no file lists no `sources:` now, so it runs every time it
  is asked. The slow ones, `type-check`, `test` and `test:node`, are skipped
  only when they passed on the tree as it is now: `dev/tree-stamp.mjs` hashes
  every file git sees (tracked, and untracked but not ignored: its content,
  exec bit or link target), the Node that runs it and each `CLOISTER_`
  variable, and records a pass only when the tree did not change while the
  task ran. CI starts with no record, so it runs them all.
- `lint/test/gate-integrity.test.mjs` holds both: a task that makes no file is
  skipped by the tree stamp alone, and a task that takes arguments runs every
  time it is asked.
- A build keeps its list. Whether each list names everything its build reads
  is not checked yet.

### 2026-12 — What cloister writes for Kubernetes is named as Kubernetes names it

- `cluster lower` refuses a bundle whose name does not start with a letter
  when it writes a Service of that name: a bundle on kubernetes that exposes
  a port, and every bundle on knative, which Knative serves at a Kubernetes
  Service of its name. Kubernetes creates a Service only under a DNS-1035
  label (`ValidateServiceName`, Kubernetes 1.37). A cluster with the
  `RelaxedServiceNameValidation` gate on takes more, and a Service cloister
  writes is held to the rule every cluster takes. A job that exposes no port
  has no Service, and its name may still start with a digit.
- A port's name is held to the rule Kubernetes holds a container port's name
  to (`IsValidPortName`): at most 15 characters, with a letter, and no two
  hyphens in a row, beside the characters and ends the parser held already.
  The lowering writes it as the container port's name, so a longer name was
  lowered to a pod the cluster refused.
- `cluster k8s` refuses a kubernetes bundle's Service port that states a
  protocol other than TCP. A declared port is a TCP number, and each
  NetworkPolicy the command writes admits TCP to it, so the cluster dropped
  what reached a UDP or SCTP port.

### 2026-12 — Node's range is stated once, and every install is held to it

- `engines.node` in `package.json` is `^22.20.0 || ^24.12.0 || >=25.0.0`,
  what every locked package declares it runs on. It said `>=22`, and the
  lockfile held mermaid, its parser and commander at `>=22.12.0`, vite at
  `^20.19.0 || >=22.12.0`, vitest at `^20.0.0 || ^22.0.0 || >=24.0.0`, and
  @napi-rs/lzma-linux-x64-gnu, which rollup lists as an optional dependency,
  at `^22.20 || ^24.12 || >=25`.
  `package.json` names the platforms the repository runs on, `os` darwin and
  linux and `cpu` arm64 and x64, which decide the packages that count.
- `pnpm-workspace.yaml` sets `engineStrict`: pnpm refuses an install on a
  Node the range does not admit, and one of a dependency that declares it
  does not run on the Node installing it. pnpm warned on both and installed.
- `cloister install` no longer compares Node's major with 22 by hand: pnpm
  refuses, names the range and the Node it was given, and does so with
  `node_modules` already installed too. The install docs point at
  `engines.node` and state no version of their own; CI and the install image
  choose a Node, and pnpm holds the choice to the range.
- `lint/test/node-range.test.mjs` holds the range to every locked package
  that installs on a platform `package.json` names, an optional one included,
  read as pnpm reads a range (a prerelease of Node in it), and runs pnpm with
  this repository's `pnpm-workspace.yaml` below the range and at its lowest
  release. It replaces a test that asserted the literals.
- `lint/test/tsx-invocation.test.mjs` says why the loader is still needed:
  every Node the range admits strips types itself, and refuses a
  constructor's parameter properties and an import of `./x.js` that means
  `./x.ts`, which `src/` writes. It said CI runs Node 20.

### 2026-12 — CI installs Ubuntu packages from the archive it names

- A workflow step that installs Ubuntu packages uses
  `.github/actions/ubuntu-packages`, which adds the Ubuntu archive for the
  runner's release as an apt source and installs exactly the packages named.
  Runner image ubuntu-26.04 20261207.23.1, on AWS-hosted runners, configured
  no Ubuntu archive, only Microsoft's repository, so `apt-get install
  capnproto` found no package and the regen job failed before it ran a check.
  The image's own sources are left as they are.
- `lint/test/ci-gate.test.mjs` refuses an apt command written in a workflow.
- The Go schema workflow's step no longer claims capnp 1.3.0 or newer. It
  installs what the release's archive has, which is 1.1.0 on 26.04.

### 2026-12 — The wire fixtures are evaluated against the schema beside them, and held to it

- `wire/cross-check-fixtures.capnp` imported the wire schema by an absolute
  path, `/cloister/wire/cloister.capnp`. That needs an import root holding a
  `cloister/` directory, and in a worktree `gen/schema-root.mjs` found the
  main checkout's parent. So a worktree's fixtures were evaluated against the
  schema of whatever branch the main checkout had. The import is now
  relative, as `cloister.capnp`'s import of `go.capnp` already was. capnp is
  given no import path, and `gen/schema-root.mjs` and `CLOISTER_SCHEMA_ROOT`
  are gone.
- `task wire:fixtures:check`, in `task lint`, holds
  `test/wire/fixtures/canonical.ts` to what capnp evaluates the fixtures to.
  Nothing regenerated that file before, so a fixture changed in the capnp
  file and not regenerated was never what the tests decoded.

### 2026-12 — ws 8.23 in the test toolchain

- The `ws` override in `pnpm-workspace.yaml` lifts every `ws` below 8.23.0 to
  8.23, for GHSA-37g9-w4hg-h9qr: memory exhaustion through unbounded
  automatic pong responses. miniflare and jsdom reach `ws`, both only in the
  test and local tools; the Worker runs on workerd's own WebSocket.
- zod GHSA-mrhx-c7xc-m3w5 stays, as the override's comment records: the
  vitest pool depends on zod 3, which has no fix. The renamed pool,
  `@cloudflare/vitest-plugin`, depends on a fixed zod and moves miniflare to
  5.x, so it is a change of its own.

### 2026-12 — A test's unix socket is bound under /tmp, however deep the temp directory is

- `cli/test/cluster/edge-relay.test.mjs` bound a socket beneath the temp
  directory the test run gives, so it failed wherever that directory is deep
  enough that the socket's path does not fit sun_path. It now binds in the
  directory `cluster up` gives a bundle's sockets (`makeChannelDir`, under
  `/tmp`), and so does the nono unix-socket test.
- The run's temp directory is as deep as sun_path (108 bytes), so a socket
  bound beneath it fails on every machine, not only where the temp directory
  happens to be deep. The run also reports anything a test makes beside that
  directory: macOS binds a socket whose path is too long there.

### 2026-12 — What workerd applies to every Worker in its process is read

- `lint:bundle-isolation` Inv 21 refuses a gateway config that sets a field
  of workerd's `Config` beside `services` and `sockets`, by the field's name,
  in every cluster directory. `v8Flags`, `extensions`, `autogates` and the
  logging fields act on every Worker in the process, the gateway's own
  included, and no rail read them. The fields are not listed, so one a later
  workerd adds is refused when a config sets it (ADR-0013, amended
  2026-12-09).
- Inv 1 refuses a cluster-tier Worker's module of a kind the rail does not
  read, by the kind's name. Its modules are code and data: an ES or CommonJS
  module, text, data, Wasm or JSON. A Python module or requirement, the
  schema's obsolete kind and a kind a later workerd adds are refused.
- `lint/test/workerd-start.test.mjs` watches the pinned workerd turn on an
  autogate the config names for every Worker in it, take a gate's name it
  does not know and say nothing, and turn every gate on when its environment
  holds WORKERD_ALL_AUTOGATES, whatever the value. The render refuses an env
  row of that name on the gateway's host, as it refuses any value no binding
  reads (ADR-0090 §5).
- `lint/lib/workerd-config.mjs` reads a value of any type of workerd's schema
  left unset (`unsetValue`), and names the fields a value sets beyond those a
  rail reads (`fieldsSetOutside`), for a Worker, the config and a module
  alike.

### 2026-12 — `skills pin` reads cluster.toml with the parser, and re-pins a skill on its own row

- `cloister skills list` and `pin` read the declared skills with the parser
  every command reads `cluster.toml` with. They matched rows with a pattern
  that knew one layout, so a row written with single quotes, another key
  order or a comment read as undeclared, and `pin` added a second row for the
  skill. A run then held the directory to both pins.
- `pin --force --write` sets a changed skill's new digest on its own row. It
  added a second row, so the run kept refusing on the first. `--write` writes
  the file the way `cloister cluster generate` writes it, and refuses a file
  not already in that form, since writing one would change more than its
  skills. Without `--write`, `pin` prints a row to add only for a skill
  `cluster.toml` does not declare, and the digest to set on the row of each
  declared one. It quotes every name and digest as TOML quotes them.
- `skills list` reports a declared skill missing from the skills directory as
  ABSENT, and exits 1: a run refuses to start without it, and `list` said
  nothing.
- The parser refuses a `[[gateway.skills]]` row no run can satisfy: a name
  declared twice, a name that is no directory entry (empty, `.`, `..`, or one
  with a `/` or a NUL), and a digest that is not `sha256:` and 64 lowercase
  hex. Each refused every run instead. The canonical writer refuses a row with
  no name, which it left out of the file.
- ADR-0081's core ceiling is 25,000 lines. Core was 13 lines under the last
  one: the declaration gained the gateway's rendered config, the one image
  decision and the skill rows, and support gained the YAML writer two drivers
  share. ADR-0081 §4 lists what grew.

### 2026-12 — CI caches each Rust build at one set of dependencies

- The lint, verify and smoke-e2e jobs cache the cargo registry and their Rust
  builds with Swatinem/rust-cache, at the commit ley-line-open and notme pin.
  Before it saves, it drops what the current dependencies do not use. The
  actions/cache steps it replaces restored the previous lockfile's target
  directory by prefix and saved all of it back. The lint job's cache had
  reached 3.4 GB and took one to four minutes to restore.
- The lint job's limit is 15 minutes, up from 8. Its recent runs took five to
  seven and a half minutes, and one ran past the limit while its cache was
  still restoring.
- `lint/test/ci-gate.test.mjs` refuses an actions/cache step that holds a
  cargo target directory or the cargo registry. It also holds every
  rust-cache step to one full commit.
- A task that bundles the Worker provides the wasm modules it imports.
  `worker:wasm` fetches LLO's leyline_sign.wasm and builds cloister_cas.wasm.
  `build`, `build:local`, `smoke`, `apk`, `test:watch` and the benches depend
  on it. The smoke-e2e job used to find cloister_cas.wasm only in the cargo
  cache it shared with lint and verify, and it failed once each job kept its
  own cache. `lint/test/worker-wasm.test.mjs` holds each task that bundles
  the Worker to the modules, and holds each such task that lists its sources
  to list them.

### 2026-12 — Every command is parsed from its declaration, `runtime`'s too

- The eleven `runtime` commands are parsed by `cli/lib/flags.mjs` from their
  entries in `cli/surface.mjs` before any provider is asked anything, so a
  command line is refused the same way whichever provider would run it
  (ADR-0077 Part 3). No command parses by hand now, and
  `cli/test/flags.test.mjs` holds every one to its declaration through the
  real entry, with no list of exceptions.
- `runtime cancel` and `runtime cleanup` took the first word after the command
  as the run id, so `runtime cancel --idempotency-key k run-1` cancelled a run
  named `--idempotency-key`. The run id is the command's argument now.
- `runtime inspect` reads its `<after-sequence>` as decimal digits; `Number()`
  read `0x10` as 16 and an empty word as 0. It and `runtime collect` refuse
  `--idempotency-key`, which they ignored, and a word after the run id.
- Under LLO, `runtime run` took its first word as the envelope and dropped the
  rest. It refuses a second path, and `--stop-on-stdin-eof`, which only the
  compatibility runtime has. Help now lists that switch, and `runtime import
  --from-registry`, which the host runtime took and no declaration named.
- `runtime storage init --backend` takes `native` or `microVm`; any other word
  went to LLO. `--idempotency-key` is required whichever provider is set.
- `cloister runtime` and `cloister runtime storage` with no command print the
  group's help to stderr and exit 2, and an unknown command is named.
  `runtime plan`'s refusals say `cloister runtime plan:`, not
  `emit-host-launch-plan:`, and `cli/commands/runtime-plan.mjs` no longer runs
  as a script.

### 2026-12 — Ten more commands are parsed from their declarations

- `install`, `uninstall`, `run`, `dev bootstrap`, `dev serve`, `dev test`,
  `skills list`, `skills pin`, `init` and `inspect` are parsed by
  `cli/lib/flags.mjs` from their entries in `cli/surface.mjs`, and answer
  `--help` from them however they are reached (ADR-0077 Part 3). Only
  `runtime`'s commands still parse by hand, and `cli/test/flags.test.mjs`
  holds the rest to their declarations through the real entry.
- The declarations now list what the hand parsers took and help hid: `run`'s
  `--repo` and `inspect`'s `--wrangler`, `--crd` and `--mapping` repeat,
  `init` takes `--force` and `-r`, `-o` and `-p`, and `skills pin` takes skill
  names. `skills list` refuses `--write` and `--force`, which it ignored, and
  `init --port` takes digits only (`80x` was read as 80).
- A required flag may say why, and the refusal says it. A refusal names a
  flag by its `--long` name, also when its short alias was given.
  `cloister init` without `--recipe` lists the
  recipes there are. `cloister dev` and `cloister skills` with no command
  print the group's help to stderr and exit 2, as `cloister cluster` does;
  `cloister dev` exited 0.

### 2026-12 — The actor's key is bound under the declaration's name, and a binding nothing reads is refused

- `config.capnp` declared the actor's public key for every gateway as
  `INTERLACE_MASTER_PUBKEY`, though `[gateway.actor].pubkeyBinding` names it.
  `cloister cluster generate` now binds the text the declaration names there,
  as it binds a configuration value (ADR-0090 §5): taken from the gateway
  host's environment when the host declares an env row of that name, and the
  empty text when it declares none. It refuses a name the config binds as
  something else, and one a Worker cannot read as `env.<name>`.
- `cloister cluster generate` refuses an `httpProxy` route where it renders a
  workerd config. The route reaches its upstream through a URL var, which a
  workerd config does not hold, so under workerd it reached nothing. Its
  `urlBinding` is typed as Cloudflare's alone.
- `lint:binding-parity` refuses a binding a path declares that no code reads
  by name and the cluster directory's declaration names for no field of that
  path, since a value given to it changes nothing (ADR-0090 §8, amended a
  third time).
- `task cluster:dev` passes `CLUSTER_DEV_INTERLACE_MASTER_PUBKEY` under the
  name the declaration gives the actor's key.

### 2026-12 — `lint:binding-parity` holds each name the declaration gives

- The code reads a backend's binding and URL var, the actor's key and a
  tenant's binding through `bindingNamed`, by the names the declaration gives
  (`gateway/gateway.json`), so the rail held none of them to a path. Each
  field that gives one is typed `BindingName<K, P>` now (`src/core-env.ts`):
  `K` is the kind its reader takes, and `P` the paths that bind it. A
  backend's `urlBinding` is Cloudflare's alone, and its `serviceBinding`
  workerd's.
- The rail reads each cluster directory's declaration as the gateway's type,
  and holds each name it gives on each path its field names, as that kind:
  the root's on workerd and Cloudflare, a recipe's on the workerd config its
  `cluster.toml` renders. A field left out is refused on those paths unless
  its type admits it (`| ""`), as the actor's key does.
- It refuses a name that reaches a reader from anywhere but the declaration:
  a value given to a parameter of type `BindingName` is a field of that type
  or such a parameter, naming kinds the parameter reads. The variable an
  `env://` key spec names is a `ConfiguredName`, read only in the vault's key
  source (`CONFIGURED_READS`), and an entry there that reads none is refused.
- It found canonical-hours unreachable under workerd: its backend named no
  service binding. The input declares `serviceBinding =
  "CANONICAL_HOURS_MCP"`, which the render writes into the gateway's config
  as it writes the LLO daemon's (ADR-0075 §17), and `task serve:local` gives
  its address.
- `config.capnp` no longer declares `LLO_MCP_URL`, `MACHE_MCP_URL` and
  `CANONICAL_HOURS_MCP_URL` empty, and `Env` no longer lists them: the code
  reads none of them by name.

### 2026-12 — `lint:binding-parity` reads the code by type

- The rail took the names the gateway's code reads from its text, by a
  pattern for `env.X` over `src/`. It counted a name written in a comment, did
  not read `vault/src/`, and saw no read spelled any other way, and fourteen
  places erased the environment's type before reading it. It now reads the
  code with TypeScript's checker (`lint/lib/env-reads.mjs`): every read of a
  property `CoreEnv` or `Env` declares, with the kind of value its type is (a
  text, a Durable Object namespace, a service), which each path must declare
  it as (ADR-0090 §8, amended 2026-12-09).
- A value of `CoreEnv` or `Env` that loses their properties is refused,
  except in `bindingNamed` (`src/core-env.ts`), the one reader of a binding
  whose name the code computes; `bindingText` and `bindingEndpoint` narrow
  what it returns. The Durable Objects are typed by `Env`, and the vault's key
  source takes a port of two readers, so its read of `KEK_HELPER` is one the
  rail sees.
- A declared asymmetry is refused once the code stops reading its name or a
  second path declares it. `MACHE_MCP` and `LSP_MCP` left the list.
- A name the code knows is read as a property. The disclosure route read its
  two keys, and the `udsForward` backend the companion's URL, through names
  written in the code, which the pattern saw only where a comment spelled
  `env.COMPANION_URL`. The root key is read through `rootPublicKey`, in the
  CA-bundle source, and `INTERLACE_DISCLOSURE_HMAC_KEY` joins
  `lint:trust-env-locality`'s list.
- The threat model (§21, row 21.2) and the proxy backend said this rail held
  a backend's `urlBinding` and `serviceBinding` to both paths. It never read
  the declaration that gives them. An input's `serviceBinding`, which the
  backends generated from it inherit, is bound on the workerd path by Inv 16
  (d); the change above holds the rest (ADR-0090 §8, amended a second time).

### 2026-12 — The vault refuses a `file://` key source

- `file:///path` read the vault's key-encryption key through `KEK_DISK`, a
  workerd disk service an operator added to `config.capnp`. Since ADR-0090
  the gateway's config is rendered from a template its image fixes, and
  nothing binds `KEK_DISK`, so no deployment could resolve the scheme. The
  vault now refuses a `file://` spec when it builds the source, saying why and
  naming `env://` and the helper schemes, and `KEK_DISK` leaves `CoreEnv`
  (ADR-0014, amendment of 2026-12-09). A key delivered as a file returns with
  a placement that gives a bundle a secret as a file.

### 2026-12 — Compose gives the gateway's host its secrets from its environment

- The gateway's configuration takes the platform's own keys from its host's
  environment (ADR-0090 §5), and compose refused every secret row, so under
  compose `RECEIPT_SIGNING_KEY` and `INTERLACE_DISCLOSURE_HMAC_KEY` were
  literals in `cluster.toml` and the compose file, or absent. A secret row of
  the gateway's host is now written `NAME=${VARIABLE:?…}`: compose takes the
  value from the environment it runs in or the `.env` file beside the
  compose file, and refuses to start while the variable is unset or empty.
  The file's header names each variable and holds no value (ADR-0074 §4,
  amendment of 2026-12-09).
- The variable is the secret's name, or the one a
  `[[bundles.placements.secrets]]` row on the compose placement gives. A
  variable holds one value, so that row may not set `secretKey`, and the
  emitter refuses a row that reads another key with no variable named for
  it, a name that is not a variable's, and one variable read for two
  secrets. Any other bundle's secret row is still refused: a bundle holds no
  credential (ADR-0081 §2, which now states guarantee 3's scope).
- `cloister cluster down` gives compose each variable the file requires as a
  text that says it is not read, so taking a cluster down needs no secret,
  and `cluster up` reads a service's image and the project's name without
  one. `task smoke:compose-up-images` runs it on a real engine: refused
  without the variable, given it from the shell and from `.env`, and taken
  down without it.

### 2026-12 — inspect reads a Kubernetes or Knative workload as kubelet starts it

- kubelet expands `$(NAME)` in a container's command, args and env values (an
  env value from the rows before it, the command and args from the whole
  list) and reads `$$` as one `$`. `inspect` read the text as the plan writes
  it. So a bundle that declared `--level=$(LOG_LEVEL)`, which every placement
  gives its process as written, was evidenced against a workload that kubelet
  starts with `--level=info`, a bundle that declared `--level=info` was
  contradicted, and the draft wrote the reference. An address an env value
  built from another variable was not read as that address. `inspect` reads
  a `kubernetes` or `knative` workload as kubelet starts it now. A reference
  to what the plan does not show (a row after it, a secret's value, a
  ConfigMap read whole, a variable kubelet sets for a Service) leaves the
  value `unknown`, and the draft does not write it, nor a command or
  arguments kubelet expands that way. Text built from a value that may differ
  by environment is not drafted unless it is a workload's address. Cloud Run
  expands no reference, so its values are read as written. Each forwarded
  placement kind names the pass its values go through (`VALUE_PASS`,
  `cli/lib/cluster/kubelet-values.mjs`), and a test holds that table to every
  forwarded kind and to each kind the lowering writes for.
- An address whose port is given through a reference that is not shown, as
  in `http://ledger.ops.svc:$(LEDGER_PORT)`, was read at the port its scheme
  implies. `cluster k8s` refused it when the declared connection reached
  another port, and `inspect` read the dial as one to port 80. It names no
  known port now: `cluster k8s` holds it to the declared connection at
  whatever port that reaches, and `inspect` reads a dial at no port the text
  gives.

### 2026-12 — What no process can be given is refused where it is declared

- A process takes each argument and environment variable as a C string,
  which a NUL ends, and a variable as NAME=VALUE. Only the microVM launch plan
  refused a NUL, an `=` in a name and an env row with no name. Compose wrote
  them into the compose file, so the engine refused the container or started
  the process with another variable, and Kubernetes and Knative left them to
  the API server or the container runtime. The parser refuses each now, by
  bundle and field and never by value, so every placement refuses it alike:
  a NUL in `entryPoint`, an argument, or an env row's name, value or path; an
  env row with no name; and an `=` in a name, the rule `EnvVar.name` already
  stated in `manifest/cluster.capnp`. A name declared twice was refused there
  already. The launch plan's own copies of these checks are gone.

### 2026-12 — A replacement that is a value is passed as a function

- `String.prototype.replace` and `replaceAll` read `$$`, `$&`, `` $` ``,
  `$'`, `$1` and `$<name>` in a replacement given as text. Three calls passed
  a value there. The harness launcher expanded `~` in a companion Worker's
  directory with a HOME holding `$&` into the `~` it matched, and the facts
  report wrote a service account holding `$&` into a workload's principal as
  the `{}` it replaced, so the access row that named it went unmatched. The
  mutation probe applied a mutant's text the same way. Each passes a function
  now, and a test of each of the first two fails on the old call.
- `lint:replacement-text` (`lint/replacement-text.mjs`) reads every tracked
  script with TypeScript's parser and refuses a `replace` or `replaceAll`
  call whose replacement is not a function, literal text, or a choice
  between them. The 44 test calls it refused pass a function now; a run of
  their tests with each call checked showed none of them changed what it
  wrote.

### 2026-12 — Every value reaches a Kubernetes container as declared (ADR-0074 §7)

- kubelet expands `$(NAME)` in a container's command, args and env values
  from the container's environment, and reads `$$` as one `$`. The
  Kubernetes and Knative lowering wrote each value as `cluster.toml` declares
  it, so one with `$(NAME)` in it reached the process as kubelet filled it
  in. The lowering doubles each `$` now (`kubeletLiteral`,
  `cli/lib/cluster/kubelet-values.mjs`), and the process gets the declared
  value. `cluster k8s` reads an operator's manifest with kubelet's own pass,
  one left to right. It read `$$$(NAME)` and an unclosed `$(` differently.
- kubectl and kind read YAML with Go's YAML 1.1 reader, and the lowering and
  `cluster k8s` wrote YAML 1.2, so `no`, `0755` or `1_000` written plain
  reached kubectl as a boolean or a number. Every file both write is written
  by `cli/lib/yaml-text.mjs`, which the compose file now shares. A string is
  plain only when it is printable ASCII, does not start with a digit, a sign
  or a dot (Go's readers take `0X1F` and `1e_3` for numbers), and a YAML 1.1
  and a 1.2 reader both read it as itself, as a key where it is one (`<<` is
  a merge key). A character a reader takes for a line break, or refuses, is
  written as its escape, in a value and in a header comment. Each file is
  read back by both versions before it is returned. One committed compose
  value starts with a dot and is quoted now: the gateway's mount of
  `gateway/`.
- Deciding whether a string is written plain printed a YAML warning for a
  directive (`%x`) or an unknown tag (`!x`). The warning is read now, and
  nothing is printed.
- CI's lowered-kind job runs a bundle declared with every string of
  `cli/test/fixtures/awkward-strings.mjs` that a command line can hold, and
  references to names its environment holds, and reads its process's command
  line and environment back from `/proc` (`dev/process-values.mjs`). `task
  lint` runs the same check on a model of kubelet. The compose-hold job
  declares the strings Go's readers read differently from both YAML versions.

### 2026-12 — Every value reaches compose as written (ADR-0074 §4)

- Compose interpolates every value of a compose file, so a `$` in a bundle's
  arguments, entry point, environment or description reached the container
  as compose's own environment filled it in, or stopped `docker compose` with
  an error. The emitter now doubles each `$`, and the container gets the
  value `cluster.toml` declares. The one value compose fills in is the
  workspace's source, `${CLOISTER_WORKSPACE:-.}` (ADR-0078 §3).
- The file is built as one YAML document and written by
  `cli/lib/cluster/compose-file.mjs`, which reads it back with a YAML 1.1 and
  a 1.2 reader before it returns it, and throws when either reads a value
  other than the one written. A value is written plain only when both read
  it as itself, so `n`, `no`, `0755` and `1_000` are quoted. The
  dispatch-match label was quoted by hand and went unescaped; it is written
  like every other value now.
- `cluster up`'s image override, the second compose file cloister writes, is
  written the same way, and `cluster up` reads the compose file's services as
  compose does.
- CI's compose-hold job declares arguments, an environment value and a
  description with `$`, quotes and `#` in them, and reads each running
  container's command, entry point, environment and labels back from the
  engine.

### 2026-12 — Every value the gateway reads is declared on both paths (ADR-0090 §5)

- `VAULT_KEK_TENANT_SCOPED`, `RECEIPT_ACTOR_FP`, `BEAD_STORAGE_BACKEND` and
  `ALLOWED_ORIGINS` were read in `src/` and declared in neither
  `config.capnp` nor `wrangler.toml`, so under workerd nothing could set
  them. `config.capnp` takes each `fromEnvironment`, as it takes the seven
  values before them, and `wrangler.toml` declares each empty in `[vars]`.
  None is a secret: a deployment writes its value there. One a deployment
  set as a Cloudflare secret moves to `[vars]`, since a deploy replaces a
  remote secret with the var of its name (wrangler's deploy check says so,
  and runs only when wrangler is interactive or given `--strict`).
- Each reads `null` as unset, with a test, and the receipt fingerprint pin
  has its first tests. `kekTenantScoped` (`src/vault-store.ts`) is the one
  reading of the vault's per-tenant flag, for the pin and the key alike.
- `lint:binding-parity` refuses a name read in `src/` that neither path
  declares. It skipped one before. Dev mode's names (`CLOISTER_MODE`,
  `DEV_*`) are the exception: only a dev run supplies them.

### 2026-12 — The gateway's configuration values come from its host's environment (ADR-0090 §5)

- `config.capnp` takes each value of one deployment from the environment:
  the trust anchors, the disclosure HMAC key, the receipt key and epoch,
  `INTERLACE_ACTOR_FP` and `VAULT_KEK_SOURCE`, seven bindings written
  `fromEnvironment`. `cloister cluster generate` keeps one when
  `cloister-router` declares an env row of its name bound to no connection,
  and binds the rest to the empty text, so the gateway reads no variable
  `cluster.toml` does not declare. Under workerd each was the empty text
  before, whatever the deployment.
- A placement sets the host's value rows as variables of its process.
  Compose writes a literal into the compose file and refuses a secret row,
  so under compose a secret value has no path yet. `task serve:local` sets
  each literal over the shell's environment, which gives the secrets.
  `task cluster:dev` passes each literal to `wrangler dev` as `--var`, and
  refuses a `CLUSTER_DEV_<NAME>` for a name `cluster.toml` declares.
- The parser accepts an env row bound to no connection on the gateway's host
  alone; any other Worker host's is refused, as before. The render refuses a
  value row the template takes no binding for.
- workerd binds `null` to a declared value its process lacks. The code reads
  it as unset, with a test for each of the seven, and `CoreEnv` types each
  `string | null`. `kekSourceSpec` (`src/vault-store.ts`) is now the one
  reading of `VAULT_KEK_SOURCE`.
- The guide's hardening section said an unset `INTERLACE_ROOT_PUBKEY` leaves
  `/mcp` unauthenticated. It does not: the gate enforces, and fails closed
  without an authority, unless `CLOISTER_MODE=dev` (ADR-0053).

### 2026-12 — lint:binding-parity reads what the gateway runs (ADR-0090 §8)

- `lint:binding-parity` reads the workerd path in the config the gateway's
  host serves: the bindings of the gateway's Worker in `gateway/config.capnp`
  as committed, evaluated by capnp. Before, it matched `name = "X"` in the
  template's text and added a model of what the render writes. That counted
  a binding of any Worker in the file, and a binding the template declares
  that the committed config does not have yet.
- Its task has no `sources:`. The list did not name `src/`, so a binding
  first read there was not checked until another listed file changed.
- `templateWorkers` (`cli/lib/cluster/workerd-bindings.mjs`), which only this
  rail called, is removed.

### 2026-12 — Only a rendered config holds an edge (ADR-0089 §4, amended)

- `cloister cluster graph` reads an edge inside the gateway's host for the
  config `cloister cluster generate` renders for it, which every placement
  of the host serves. The reason it prints named "an image built from this
  declaration" before.
- Nothing renders any other host's config, so nothing holds what it names.
  An edge inside such a host is `none`, and so is an edge out of one whose
  process runs another declared Worker: the rails that hold the binding and
  the other Workers' reach (Inv 16, Inv 1, Inv 17) read the gateway's host's
  config alone. The graph read the first `capability`, and the second at
  the strength its placement gives. The parser refuses a `minStrength`
  above `none` on either. No committed cluster declares one.
- `runsGateway` (`cli/lib/cluster/hosts.mjs`) is the one reading of which
  host is the gateway's, for the graph, the parser and `gatewayHost`.
  `checkableBundle` carries the Worker a bundle names, so both shapes a
  bundle is read in answer the same.

### 2026-12 — The rails read what the gateway runs (ADR-0090 §8)

- `lint:bundle-isolation` runs every invariant over this repository's root
  and over each recipe, and reads, for each, the `gateway/config.capnp` its
  `cluster.toml` renders, evaluated with a `code.capnp` written from the
  template, joining its Workers to the bundle that runs the gateway. It read
  one cluster before, the root's, and one config, the template with the
  root's bindings added, so the sockets the render writes and every recipe
  went unread. It reads the template only for what a person writes there
  (Inv 16 (a), and Inv 19's names of a Worker a host runs for another
  bundle). A finding says whether the template declares what it found or the
  rendered file is not what `cluster.toml` renders; a missing file is
  explained by running the render. A cluster directory that runs the gateway
  in no bundle has no rendered config: no Worker is read for it, and an edge
  inside a host is refused there.
- Each recipe's `cluster.toml` declares what the invariants hold it to: an
  `executionMode` for each external bundle, with the exit of each `process`
  one (Inv 13), and `KEK_HELPER` among the router's `holdsCredential`
  (Inv 16).
- `lint:no-dev-mode` reads each rendered config, in place of the template.
- The render writes the sockets list, a socket for each port the gateway's
  host declares, and refuses a socket written in `config.capnp`, which it
  replaced unread. The template's list is empty.
- `withConnectionBindings`, the model of the render the rails read, retires.

### 2026-12 — The gateway runs what its cluster directory declares (ADR-0090, slice 2)

- The gateway image carries code and no config. Its build writes
  `code.capnp` beside the modules wrangler bundles
  (`gen/emit-workerd-code.mjs`): the modules, the compatibility date and
  flags, and the Durable Object namespaces of the gateway's Worker, with the
  digest of `config.capnp`, the template they were built from. The image
  installs them under `/usr/share/cloister`, and its command is
  `serve --experimental -I/usr/share /etc/cloister/config.capnp`.
  `gen/emit-workerd-config.mjs` and `dist/config.capnp` retire.
- `cloister cluster generate` renders `gateway/config.capnp` beside
  `gateway/gateway.json` when a bundle runs the gateway: the template, with
  the code's fields imported from the image, each connection's binding and
  external service, the no-network Worker, a socket for each port the host
  declares, the declaration as the `json` binding `CLOISTER_GATEWAY`, and the
  template's digest. `--check`, `recipes:check` and `cluster up` compare it.
- Two entries. On workerd, `src/index.ts` reads the declaration from
  `CLOISTER_GATEWAY` once the config's digest and the code's agree, and the
  Worker stops before it serves when they differ or the config was not
  rendered. On Cloudflare, `src/cloudflare.ts` (`wrangler.toml`'s `main`)
  imports `gateway/gateway.json`.
- The compose lowering mounts the cluster directory's `gateway/` read-only at
  `/etc/cloister`, and so does `task image:run`. The parser refuses a gateway
  host whose placements do not give it the directory, and one whose `args`
  serve another config. Kubernetes and Knative are refused first, since they
  give no state yet (ADR-0078 §4), and a microVM until the gateway runs as a
  guest.
- `task serve:local` serves `gateway/config.capnp` with the code
  `task build:local` builds into `dist/cloister`, and reads `CLOISTER_DO_PATH`
  when it starts, so moving the store needs no rebuild.
- A scaffold's gateway serves its own declaration and connections.
  `recipes/multi-tenant-smoke`'s tenants, which name the gateway image as a
  placeholder, stop at start.

### 2026-12 — An input that runs in no bundle is bound from cluster.toml (ADR-0075 §17)

- The binding an input's `serviceBinding` names, for a peer that is not a
  bundle, is written into the config the image ships the way a
  connection's is: an external service named for the host's own Worker and
  the binding, at `127.0.0.1:0`, and a service binding of the declared name
  on that Worker (`inputBindings`, `cli/lib/cluster/workerd-bindings.mjs`).
  `config.capnp` no longer declares `LSP_MCP`, the LLO daemon's binding. It
  bound that name in every gateway image, and three recipes declare no `llo`
  input.
- The LLO daemon's service is `cloister.LSP_MCP`. `task serve:local` gives
  it the daemon's address. A flag written for `LSP_MCP` stops workerd, which
  refuses a flag for a service its config does not define.
- Inv 16 refuses a binding or service of a generated input name declared in
  `config.capnp`, and takes an input's `serviceBinding` as leave for a
  binding written by hand no more: an input that runs in a bundle is reached
  through a connection to it, and the refusal says so. A binding written by
  hand is one a bundle's `holdsCredential` lists.

### 2026-12 — A recipe's README names what a scaffold runs

- `lint:doc-invocations` reads each file `cloister init` copies into a
  scaffold (every recipe's README) where it ends up, in a cluster directory:
  a `task …` line names a task of the scaffold's Taskfile
  (`recipes/_shared/Taskfile.yml`), and a `cloister …` line names no command
  that works on a Cloister checkout. It used to check them against the
  repository's tasks too, so every recipe's README passed while telling a
  scaffold to run `task dev:bootstrap`, `task dev` and `task cluster:up`,
  which a scaffold does not have.
- `cloister dev bootstrap`, `dev serve` and `dev test` declare that they work
  on a checkout (`worksIn: "checkout"`, `cli/surface.mjs`) and refuse a
  directory whose `package.json` does not name the package the CLI's own
  checkout names. In a scaffold, `dev bootstrap` wrote an `.env.local`
  nothing there reads, and reported the identity surfaces on.
- The READMEs say what a scaffold runs: `task up` and `task down`, the port
  the gateway is published on, and `cloister cluster generate` after an edit.
  agent-cluster and rosary-dev say that a scaffold's gateway reads no
  fingerprint until ADR-0090's second and third slices, so their identity
  routes 404 in one; agent-cluster says how its gateway reaches its peers.
  multi-tenant-smoke says its scaffold's gateway does not start yet: the
  image's config defines no external service for either tenant, and workerd
  refuses the `--external-addr` for each.

### 2026-12 — The host port an edge port is published on is declared with its placement (ADR-0069 §2, amendment 2026-12-09)

- A `compose` or `microvm` placement's `[[bundles.placements.ports]]` row may
  set `hostPort`, the port on the host an `edge` port is published on at
  `127.0.0.1`. The workload still listens on the port's own number, and its
  peers still dial it there. No row, or 0, means the port's own number.
- `cloister init --port N` writes `hostPort` into the gateway's compose
  placement row in the scaffold's `cluster.toml`, and renders the compose
  file and the gateway's declaration from it. It used to rewrite the compose
  file's `ports:` line, and `cluster up` refused every such scaffold, since
  its compose file was not what its `cluster.toml` rendered (ADR-0087). A
  recipe that publishes no port, or more than one, is refused by name.
- Each recipe's gateway (`cloister-router`) declares its compose placement
  row, which `--port` writes into. `init` writes no placement row itself: a
  bundle with none runs in every environment, and only the recipe can narrow
  that. multi-tenant-smoke's compose file now says it runs the bundles placed
  `compose`; they are the same three.
- Two bundle ports wanting one host port in one environment are refused
  when `cluster.toml` is parsed, with the row that would move one named. The
  compose emitter used to write both, and the host could bind only one.
- A constructed placement's ports row sets only `hostPort`; its `port` and
  `expose` are for forwarded kinds and are refused as before, now saying
  so. A forwarded placement's row takes no `hostPort`.
- The compose emitter, `cluster up`'s edge relay and `init` read every host
  port through one function (`portsFor` and `publishedPorts`,
  `cli/lib/cluster/connections.mjs`).

### 2026-12 — The gateway reads `gateway/gateway.json`, and `cloister.capnp` retires (ADR-0090, slice 1)

- `cloister cluster generate` writes `gateway/gateway.json`, the gateway's
  declaration: the `Cloister.Gateway` value of `manifest/cloister.capnp` in
  capnp's JSON form, with the lock's generated backends added to the `/mcp`
  route. It writes the file after `readGatewayDeclaration`
  (`src/manifest/declaration.ts`) reads it, and `--check` compares it.
- The gateway imports `gateway/gateway.json` and reads it through the same
  function while its module is evaluated: the schema's generated zod, the
  gateway's own tool schemas, and the checks `instantiate` runs
  (`src/manifest/check.ts`, which the build used to run a second copy of). A
  bad declaration stops workerd before it serves. A scaffold's gateway still
  runs this repository's declaration, which the image carries, until a
  placement gives it its own (ADR-0090 slice 2).
- Retired: the root `cloister.capnp` and each recipe's, `task manifest`,
  `gen/build-manifest.mjs`, `src/generated/manifest.ts`, and
  `gen/sync-rsry-tools.mjs`, which printed rosary's tools for pasting into
  `cloister.capnp`: the rosary backend takes its tools from rosary when asked
  (`dynamicTools`). `lint:recipes` reads each recipe's `gateway.json`
  through the gateway's function, and `lint:tenant-docs` reads the routes
  from `cluster.toml` through its parser, so it no longer needs a capnp
  compiler. CI's smoke job no longer installs one.
- A `[gateway]` table that set only `metadata.metaNamespace` was read as
  unset, and the default gateway was written in its place. A `[gateway]`
  that sets any field is now the operator's.
- `cloister init` scaffolds `gateway/gateway.json` with a recipe's other
  files.
- Upgrading: run `cloister cluster generate` in a cluster directory. It
  writes `gateway/gateway.json`, and names a `cloister.capnp` left from
  before, which nothing reads, for you to remove.

### 2026-12 — `cluster up` starts only what cluster.toml renders (ADR-0087, amended 2026-12-09)

- `cloister cluster up` without `--env` refuses, before it asks the engine
  anything, a `cluster.compose.yaml` that is not what
  `cloister cluster generate` would write now from `cluster.toml`,
  `cluster.lock.toml` and this machine's `CLOISTER_DO_BIND`: one written
  before an edit to them, or edited by hand. The refusal names
  `cloister cluster generate --dir <dir>`, which writes it. `up` does not
  rewrite the file itself, since `generate` also rewrites `cluster.toml` in
  canonical form. `generate` and `up` render the file through one function.
- Upgrading: a cluster directory whose compose file was generated before an
  edit, or under another `CLOISTER_DO_BIND`, is refused until
  `cloister cluster generate` writes it again. This repository's
  `task cluster:up` generates first, and `task cluster:emit` and
  `task cluster:toml` now run the command every time: their cache of
  `sources:` could not see `CLOISTER_DO_BIND` or a hand edit.
- `--locked` keeps its digest rule: an image with no digest. The lock out of
  date with the declaration, which only `--locked` refused, is refused on
  every run (ADR-0083 §5, amended).

### 2026-12 — Each recipe ships what its cluster.toml renders, and `cluster generate` writes only what a cluster directory runs from (ADR-0087, amended 2026-12-09)

- `task recipes:check`, in `task lint`, fails while a recipe's
  `cluster.toml`, `cloister.capnp` or `cluster.compose.yaml` is not what its
  `cluster.toml` renders. `gen/recipes.mjs` writes them with the function
  `cloister cluster generate` uses, from the recipe's own files, so a setting
  of the machine that renders them (`CLOISTER_DO_BIND`) does not reach what a
  recipe ships. `task recipes:generate` replaces `task recipes:compose`, which
  rendered a recipe's compose file with this repository's
  `cluster.lock.toml`. A recipe is a directory with a `cluster.toml`, and the
  task writes the rest. Each recipe's `cluster.toml` is now in canonical key
  order; its other files already matched.
- `cloister cluster generate` no longer writes `src/generated/cluster.ts`,
  which nothing a cluster runs reads. `gen/cluster-ts.mjs` writes this
  repository's (`task cluster:ts`), and `task cluster:ts:check-drift`, in
  `task lint`, holds it to `cluster.toml`. `task cluster:toml` stays an alias
  for the command, so after editing this repository's `cluster.toml`, run
  `task cluster:toml cluster:ts`.
- The script entries of `emit-compose.mjs` and `toml-to-cluster.mjs` are
  removed. The first, which only `recipes:compose` ran, read a lockfile it
  could not parse as one with no pins.

### 2026-12 — `inspect --locked` holds a plan's workloads to the digests their bundles are pinned by (ADR-0083 §5, amended 2026-12-09)

- `cloister inspect --env <name> --locked` holds each workload a plan
  describes (Kubernetes, Knative or Cloud Run) to the digest cluster.toml
  writes or cluster.lock.toml pins for its bundle, as `cluster up --locked`
  and `cluster k8s --locked` hold what they start. Any other image is
  contradicted: another digest, an image with no digest (the same tag
  included), or a bundle whose image nothing pins. Unlocked, the same
  reference on both sides is still evidence. An image the plan does not
  show stays unknown, locked or not.
- `--locked` needs `--env` and a cluster.toml, and `--draft` refuses it. The
  report says when it was locked, and `InspectReport` gains `locked`
  (format 1.9).
- The plan-check Action takes `locked: true`. Its CI job runs a locked check
  of the sample that matches, which must fail on the three images it names
  by tag.
- `lint:guarantees` no longer lists the unlocked plan as a gap of guarantee 1
  on Kubernetes, Knative and Cloud Run, and cites the tests that hold the
  locked check in its place.

### 2026-12 — No configuration this repository ships turns dev mode on, each read by its parser (ADR-0042, amended 2026-12-09)

- `lint:no-dev-mode` reads the workerd config the gateway image ships
  (`config.capnp` as `capnp eval` gives it, with the bindings the emitter
  writes into it), the vars of each environment in `wrangler.toml`, and the
  env rows of every bundle in `cluster.toml` and each recipe's. It had matched
  each file's text against one pattern, which a binding written over two
  lines, or one whose text is a capnp constant, passed.
- It refuses a `CLOISTER_MODE` that is not the literal `prod`: a binding that
  is not that text (one that reads the process environment among them), a
  var that is not that string, and an env row bound to a connection or read
  from a secret. It refuses a `DEV_*` key with any value, which takes in
  `DEV_PASSTHROUGH_SERVICES`, missing from the list it used to keep, and
  `keep_vars = true`, which keeps the vars set in Cloudflare's dashboard on
  each deploy. A Cloudflare secret is kept outside the repository, and no rail
  reads it.
- It no longer reads `cluster.lock.toml` or `src/generated/`: the lock
  declares no environment, `cluster.ts` is `cluster.toml`'s projection, and
  the manifest names bindings, never their values.
- `lint/test/no-dev-mode.test.mjs` holds the rail, against the shipped tree
  and against each way of writing a binding, and ADR-0081 §2 cites it for the
  scope of guarantee 4. The rail and `lint:bundle-isolation` evaluate the
  checkout's `config.capnp` through one function, `evalCheckoutConfig`.

### 2026-12 — Each of core's guarantees names what holds it, on every placement (ADR-0081 §2, amended 2026-12-09)

- `lint:guarantees` holds a map, `GUARANTEES` in `lint/guarantees.mjs`, of
  ADR-0081's five guarantees: in core, the tests of the code every placement
  shares; on each placement kind (microVM, compose, Kubernetes, Knative and
  Cloud Run), the tests and CI jobs that check its driver keeps the
  guarantee, and the gaps where it does not yet, each naming the work that
  ends it. The map states the guarantees word for word as the ADR does, and
  a placement kind with neither a check nor a gap is refused.
- A cited test must be one the gate runs, registered once under that title,
  and run to its end. `lint/lib/test-registrations.mjs` reads that with
  TypeScript's parser: a test registered with `.skip`, `.todo`, `.skipIf`,
  `.only` or an option that skips it, on a condition, in a loop or once per
  case, or whose body or a hook may skip it or return early, is not one that
  runs, and neither is one written in a way the reader does not follow.
- A cited CI job must run on every pull request into main, with no condition
  of its own, `ci-ok` must fail when it fails, and one of its steps must run
  exactly `task <name>` from the root. Whether a task exists is what Task
  lists (`lint/lib/task-list.mjs`, which `lint:doc-invocations` now uses too).
- Compose refuses a per-tenant bundle that publishes a port: one host port
  cannot serve every tenant's instance. It wrote a comment in place of the
  port, which dropped the need the declaration states (ADR-0078).
- ADR-0083's Still open gains `inspect`'s missing locked mode: it takes the
  same unpinned reference on both sides as evidence, where a locked run
  refuses an image no digest pins.

### 2026-12 — A Worker host declares only what its config serves (ADR-0089 §4, amended 2026-12-09)

- `lint:bundle-isolation` Inv 19 holds each listener a Worker host declares
  to a socket its `config.capnp` serves: each `[[bundles.ports]]` row, its
  `ipcSocket` and its `httpPort`. Fields that name one listener are one
  listener. Inv 19 held only the other direction, each socket to a port the
  host declares, so a listener the config never served passed.
- `cluster.toml` and four recipes no longer give the gateway an `ipcSocket`
  (`/run/cloister-uds/router.sock`). Its config served no socket there, and
  no connection dialed it. In three of the recipes, compose no longer mounts
  that socket directory into the gateway, since nothing else of the
  gateway's is in it.

### 2026-12 — `cluster resolve` reads an oci entry in the MCP server.json format's current form, and pins every image it records (ADR-0041, amended 2026-12-09)

- Since schema 2025-10-11 the MCP server.json format writes an oci package's
  tag inside `identifier` (`ghcr.io/owner/image:1.0.0`) and does not use
  `version` for it. `cluster resolve` asked a registry for a digest only when
  `version` was set, so an entry in that form was neither pinned nor refused,
  and the lock ran its tag. It now reads both forms, and the lock records the
  image's name, its tag and its digest apart, whichever form the document
  writes. An entry with no tag asks for `latest`, as Docker reads it. One
  that states its tag or digest two ways that disagree is refused.
- Every image the lock records is pinned by digest, or refused: the input's
  own and each one a bundle in the producer's topology block runs. A
  producer's second image kept its tag when the registry did not resolve it,
  with nothing to say why. Under a `mutableTagReason` its row now records
  `unresolved`, as the first image's does.
- An identifier that names no registry and writes no digest (`acme/db:1.0`)
  is refused before any registry is asked, whatever the input states. The
  probe read its first path component as a host.
- A bundle in the topology block is matched to its image before any registry
  is asked.

### 2026-12 — Kubernetes and `inspect` read a bundle's image from the same decision (ADR-0083, amended 2026-12-09)

- `cluster lower` writes the image every placement runs for a bundle. That
  is the operator's image, else the image a producer names for the bundle,
  else the one image the inputs that run in it name, by the digest the
  lock pins. It wrote the operator's image only, and refused a bundle that
  declared none. A bundle nothing gives an image is still refused, and the
  refusal says what would give it one. A lowered manifest's header says
  where an image it did not take from `cluster.toml` is recorded.
- `cluster k8s --locked` holds a container to its bundle's image as that
  decision makes it. Before, only an operator's image was held to its pin.
  The refusal says which image the bundle runs, and that a manifest is
  updated, or removed and lowered again, since lowering never overwrites
  one.
- `inspect` compares a workload's image with the same image. A bundle
  whose image its inputs name was not compared. When the inputs name two
  images the finding is unknown, and it names neither image.
- `dev/compose-hold.mjs` pulls the images the compose file it starts runs,
  as compose lists them, instead of reading `cluster.toml`'s.

### 2026-12 — the microVM placement runs the image every placement runs (ADR-0083, amended 2026-12-09)

- **Breaking: the microVM placement runs the image `cluster.toml` decides
  for a bundle**, as compose does: the operator's image, else the image a
  producer names for the bundle, else the one image the inputs that run in
  it name. It read `[inputs.<bundle>.oci]`, an input named after the
  bundle, whatever the bundle declared. `runtime import`, `runtime plan`
  and `cluster up` read the pin, and record the rootfs, on the lock row
  that decided the image:
  - `[[images]]`, for an operator's image that names a registry or is
    written by digest;
  - `[[localBuilds]]`, new, for a local build: a name with neither a
    registry nor a digest. The operator records the digest of the build to
    run, its OCI layout's manifest digest;
  - `[[inputs.<input>.ociBundles]]`, for a producer's image;
  - `[inputs.<input>.oci]`, for the image the inputs name.
- **Breaking: a lock that pins a bundle's image only at
  `[inputs.<bundle>.oci]` is refused**, and the refusal says where the row
  moves. Both dolt-grpc-demo locks are moved, and the rootfs digests they
  record are unchanged.
- `runtime import --bundle` reads the `cluster.toml` beside the lock, and
  refuses a bundle it does not declare.
- `runtime import --bundle` without `--layout` pulls what `cluster up`
  pulls for compose: a pin by its digest, a name with no registry from
  Docker Hub as Docker reads it, and every byte checked against the digest.
  A local build is never pulled. The published demo names Dolt
  `docker.io/dolthub/dolt-sql-server:1.86.1`, which `cluster resolve` pins.
- `cluster resolve` records every operator image written by digest in
  `[[images]]`, at that digest, and asks no registry for it.
- Every command that rewrites the lock keeps the row of each image
  `cluster.toml` still declares, and drops the rest. `cloister add` rewrote
  the lock without `[[images]]`.
- A launch plan's `artifact.image` is the image's name: its registry and
  repository, with no tag or digest.

### 2026-12 — state kept across runs is declared on the bundle (ADR-0078 §4)

- **Breaking: `[storage]` is retired, and the parser refuses it.** Compose
  gave a store by name: a volume to the bundle named `cloister-router`,
  and one to each tenant's instance of every `perTenant` bundle, at the
  path `[storage]` named. A bundle now declares the state it keeps,
  `state = "<name>"` in its `[bundles.external]` table, and every
  placement gives it at `/data` or refuses by name: compose mounts a
  volume of that name, a microvm or process launch plan is refused until
  the host runtime can give one, and any other placement is refused when
  cluster.toml is parsed. A bundle that declares none is given none. The
  refusal names, for each store `[storage]` gave, the line that keeps
  it: `state = "cloister-do"` for the gateway, `state =
  "cloister-do-<bundle>"` for a `perTenant` bundle.
- **Breaking: the gateway's image keeps its Durable Object store at
  `/data`, where it kept `/data/do`.** This repository's gateway and
  every recipe's declare `state = "cloister-do"`, the volume they had,
  now mounted at `/data`; its store is at the volume's root either way.
  The image makes `/data/do` an empty file, so a compose file written
  before this fails to start instead of starting the gateway on an empty
  store and a new signing key. Run `cloister cluster generate`. A host
  run keeps `/data/do`, or `CLOISTER_DO_PATH`.
- Under `CLOISTER_DO_BIND`, a state is the directory of its name. The
  gateway's store was `<dir>/cloister-router`: compose refuses to start
  it while only that exists, and names the `mv` that keeps it.
- `cloister inspect --draft` writes no `[storage]` table. A draft written
  before this is refused until its empty `[storage]` is removed, and the
  refusal says so.
- ADR-0081's core ceiling is 24,000 lines: the declaration gained `state`.
  Compose's part of it is in the compose driver, and the launch plan's in
  its own.
- Lint Inv 20 holds every writable disk in `config.capnp` at or beneath
  `/data`, and the gateway to a declared state. With
  `lint/test/image-state.test.mjs` it replaces `lint:paths`, which
  matched three files' text for one path.

### 2026-12 — no bundle joins a namespace by its name (ADR-0075 §16)

- **Breaking: a cluster with no placement row that declares external
  bundles named `mache` and `cloister-router` is refused when it is
  parsed.** mache ran inside `cloister-router`'s network namespace there
  because of its name. The message gives the row that keeps it there: a
  compose placement on mache with `sharesNetworkOf = "cloister-router"`.
  The `agent-cluster`, `oss-launch-minimal` and `rosary-dev` recipes
  declare it now, and run the same bundles under compose.
- mache is in the gateway's namespace because it serves only on loopback:
  `mache serve` refuses any other listen address. So the gateway's edges to
  mache, and to each HTTP target it shares a network with, stay `none`
  under compose. ADR-0075 §16 names the two ways to hold them.
- Every connection a cluster this repository ships holds declares
  `minStrength = "capability"`, so `cluster generate` refuses a change
  that weakens one.

### 2026-12 — an input's host is `tenancy.host`, read one way (ADR-0089 §5)

- **Breaking: `[inputs.X.tenancy] workerdId` and `sharesWorkerdWith` are
  retired.** The parser refuses a value in either and says what to write:
  `host` names the bundle the input runs in, and `sharesHostWith` the
  inputs that run in it too. The bundle need not run workerd. The schema
  keeps both ordinals.
- **Breaking: an input with no `host` and no bundle of its name runs
  outside the cluster.** It was placed in the first hypervisor-tier bundle
  declared, so the order of `[[bundles]]` decided where it ran, and a
  cluster with none was refused. Nothing is read from a bundle's tier or
  declaration order now. One function, `inputHosts`, reads an input's host
  for the parser, the compose emitter and `lint:bundle-isolation`; there
  were four.
- **The parser refuses a `host` that is no declared bundle, and a
  `sharesHostWith` that names the input itself, a name that is no input,
  or an input that runs in another bundle.** `sharesHostWith` places no
  input.
- **`lint:bundle-isolation` Inv 6 has no exemption.** It refused an input
  without a trusted tier in a hypervisor-tier bundle except when the
  third rung put it there. It now refuses `trustedTier = true` on an input
  that runs in no bundle. Inv 7 says whether a tenant row's bundle is not
  named for the row or has no input in it.
- **Breaking: a bundle with no image takes one from the inputs that run in
  it only when they name one.** Two images derive neither, and the warning
  names both; the first input declared won before.
- The committed compose files lose `cloister-router`'s label naming `llo`,
  `notme` and `canonical-hours`, which nothing read. No image changes.

### 2026-12 — a Worker inside a host may leave it, through its host (ADR-0089 §4)

- **A Worker inside a host may declare a connection out of it.** The parser
  refused it. Its binding is an external service named
  `<worker>.<binding>`, and every placement gives its address on the
  host's command line, as for the host's own Worker (ADR-0075 §15). The
  edge is the host's: compose puts the host on the edge's network and
  mounts a socket's directory into it, the Kubernetes and Knative lowering
  admit the host's pods to the target, the microVM plan gives the host the
  connect grant (one per port), and `cluster up` starts the host after the
  target. `cluster graph` shows the carrier as `<kind> (through "<host>")`.
  `inspect --env` holds the flag to the connection's target, and names the
  Worker that binds it.
- **Breaking: an edge out of a bundle that runs workerd is `none` when its
  process is not shown to carry it for the declaring Worker alone**: when
  the bundle's `args` are not `serve [--experimental] <config-file>`, or
  when another Worker in the process is not cluster-tier. This holds for
  the host's own edges too, which read the placement's strength until now.
  A `minStrength` above `none` on such an edge fails the build, in every
  placement, compose included. No committed cluster changes: `cluster
  graph` prints the same for each.
- **`runtime plan` refuses a host and a Worker inside it that bridge a
  connection of one name, or reach one bridged port**, by name: LLO's broker
  names an entry after its connection and listens on each endpoint once.
- A message about a connection a host dials for a Worker inside it names
  both: `connection "api" (from "tool", a Worker inside "edge")`.

### 2026-12 — every placement gives a Worker's bindings their addresses (ADR-0075 §15)

- **`cluster lower` and `runtime plan` give a bundle that runs workerd the
  address of each binding that leaves it, on workerd's command line**,
  after the bundle's args, as compose did:
  `--external-addr=<worker>.<binding>=<address>`. They wrote each as an
  environment variable, which a Worker does not read, so every such binding
  dialled `127.0.0.1:0` and failed. One function writes the flags for
  every placement (`hostFlags`), and such a bundle has no variables in any
  placement.
- **Breaking: the external service is named `<worker>.<binding>`.** The
  gateway's are `cloister.MACHE_MCP`, `cloister.ROSARY_BUNDLE`,
  `cloister.NOTME` and `cloister.COMPANION`. A flag written for the old
  name (`--external-addr=NOTME=…`) stops workerd, which defines no service
  of that name. `task serve:local -- --external-addr=cloister.MACHE_MCP=…`
  is the spelling now. `LSP_MCP` and `KEK_HELPER` keep their names.
- **Breaking: the parser refuses**, when `cluster.toml` is read, a bundle
  that runs workerd with a binding that leaves it and no `args` (every
  placement's arguments replace the image's command), such a Worker whose
  name holds `=`, an external service whose name is a Worker's in the same
  workerd, and a row of the host's own Worker that is no binding. Compose's
  emitter refused the first, and the emitters the last, only when a file was
  written.
- **`inspect --env` holds those flags**, binding by binding, under the new
  field `binding` (`InspectReport` 1.8): each to the workload or Service
  its connection reaches there. A binding with no flag is `contradicted`,
  and so is another argument after the bundle's args. A flag for a service
  no binding declares is `undeclared`, and so is a variable of a binding's
  name. A finding names the binding, never the address.

### 2026-12 — a connection can name a Service cloister does not place (ADR-0069 §1)

- **A connection's target may be a Kubernetes Service cloister does not
  place**, by its name, namespace and port:
  `[connections.targets.kubernetesService]` with `name`, `namespace` and
  `port`, in place of `bundle` and `port`. Only a bundle placed
  kubernetes or knative in that env may name one, and not in the namespace of
  a bundle cloister places.
- **The edge's strength is `none`**: cloister writes no NetworkPolicy in
  that namespace. A `minStrength` above `none` fails the build, and
  `cluster graph` shows the edge with the role `unplaced`. `--json` gives
  the Service as `service`, with `to` empty, and a bundle edge's `service`
  is empty.
- `cluster lower` writes the address as
  `<scheme>://<name>.<namespace>.svc.cluster.local[:<port>]`. `inspect`
  reads a value as the Service by its full cluster DNS name, and holds a
  variable bound to such a connection to the whole URL: the Service, its port
  and the path.
- **Breaking: `cluster k8s` refuses a cluster DNS name no connection
  declares**, without being asked. It was a note, `undeclared`, and passed
  unless `--fail-on undeclared` was given. The message names the
  `kubernetesService` target to declare. **`cluster k8s --fail-on
  undeclared` is refused** (exit 2), and says what took its place:
  `--fail-on unknown` is the one kind left. `inspect --fail-on undeclared`
  is unchanged.
- The kind smoke applies a Service in a namespace nothing of cloister's is
  in, as its operator would. The declared caller reaches it at the address
  `cluster lower` wrote, and a pod with no declared connection reaches it
  too, as `none` says.

### 2026-12 — a pod on its node's network is refused (ADR-0070 §3)

- **`cluster k8s` refuses a pod with `hostNetwork`** in any kubernetes or
  knative bundle. What it sends comes from its node, which every
  NetworkPolicy admits, so it reaches every pod on that node whatever was
  declared, and it serves on the node's addresses.
- **It refuses a container `hostPort`** on a kubernetes bundle no microvm
  bundle dials, where it refuses a `NodePort` Service. Knative refuses a
  `hostPort` itself.
- Both are read from the pod template of every workload kind `cluster k8s`
  reads addresses from, init containers included.

### 2026-12 — every edge into a bundle a microvm dials is `none` (ADR-0070 §3)

- **A microvm → kubernetes edge, and every other edge into its target, now
  reads `none`**, in `cluster graph` and in the build's `minStrength`
  check. They read `policy`, which did not hold. The bridge reaches the
  target through a node port, so its NetworkPolicy admits every source on that
  port, and the target's one Service publishes its other ports the same way,
  where NetworkPolicy admits whatever arrives from the node. **A bridged
  connection with `minStrength = "policy"` now fails the build**, and so does
  any edge into its target that asks for more than `none`.
- **`cluster k8s` refuses a Service that publishes its ports outside the
  cluster** (type `NodePort` or `LoadBalancer`, or `externalIPs`) on a
  kubernetes bundle no microvm bundle dials, since `policy` holds only for a
  caller inside the cluster's network. It refuses type `ExternalName`, which
  reaches no pod, and a type the API does not define, on every bundle.
- `cluster lower` writes on a bridged bundle's manifest that the node port
  is yours to set there, and `cluster k8s` refuses the Service until it has
  one.
- The kind job runs a bridged edge: the node port published on `127.0.0.1`,
  a dial from the host through it, and a pod with no declared connection
  reaching the same bundle.

### 2026-12 — `cluster k8s` writes how its output is run (ADR-0070 §4)

- Beside the bundle directories, `cluster k8s` writes `apply.sh`, which
  applies each directory in the namespace its printed line names, and
  `kind.conf`, a kind cluster to apply them to. It prints how to use them:

  ```sh
  kind create cluster --name cloister --config <out>/kind.conf
  sh <out>/apply.sh --context kind-cloister
  ```

  It runs neither. The script gives its arguments to every `kubectl apply`,
  so it applies to any cluster you name, and a namespace it writes for a
  directory stands against a `-n` you give it.
- `kind.conf` publishes each node port a microvm bundle dials on
  `127.0.0.1`, which the bridged line already said the cluster must do.
  Nothing in it names the cluster, an image or Knative: load a locally built
  image and install Knative Serving yourself.
- **A bundle placed `kubernetes` or `knative` must be named with a DNS
  label**, because its name is a directory under `--out`. A bundle with no
  port and no connection was held to nothing, and one named `../x` had its
  directory written outside `--out`.
- The kind job in CI creates each cluster from `kind.conf` and applies with
  `apply.sh`.

### 2026-12 — a placement's manifest may be several files (ADR-0070 §2)

- A `kubernetes` or `knative` placement row may list more files of its
  manifest, beside `manifest`: `extraManifests = ["web-config.yaml"]`. A
  ConfigMap or Secret kept in a file of its own is then read, and the address
  in it is held to the declared connections. Before, a reference to one was
  `unknown`, and `cluster k8s --fail-on unknown` could not pass for a
  manifest kept that way.
- The files are one manifest. Every check reads them together. A message
  about one object names the file it is in, and a message about the manifest
  as a whole names every file.
- Each file is copied unchanged into the bundle's directory, named in the
  order `kubectl apply -f <directory>` must take them: a file that declares a
  Namespace, then the listed files as the row writes them, then `manifest`. A
  bundle with one file keeps `10-<file>`. With several they are
  `10-<position>-<file>`, so **a row that gains a file changes the names in
  `--out`**, and `cluster k8s` refuses an `--out` that still holds the old
  ones. Clear it.
- **A copy is always named so that kubectl reads it.** `kubectl apply -f
  <directory>` reads only the files named `.json`, `.yaml` or `.yml`, and
  skips any other without a word. A manifest called `rendered` was copied as
  `10-rendered`, and applying the directory left the workload out. Such a
  copy now has `.yaml` added to its name. This was so before, for the one
  `manifest`.
- `cluster lower` writes `manifest` and never a listed file. Its header
  says, beside a Secret it asks for to hold a connection's address, that
  listing the Secret's file lets `cluster k8s` read the address and hold it.
- Two notes of `cluster k8s` are reworded, because a Secret in a listed file
  is read. `…, as cluster.toml declares. No manifest read here defines it, so
  its value is not read` said `A secret's value is never read`. `…:
  cluster.toml says its address is in secret "s" (env V), and no value read
  here names it, so this edge is declared, not observed` said the same. A
  script that matched either line needs the new text.
- A manifest file that cannot be read is refused with the bundle that names
  it (`bundle "web" manifest web-config.yaml cannot be read: …`), where it
  was the bare error of the read.
- `docs/reference/bundle-topology.md` left two fields out of a placement
  row's cell, `container` and `secrets`. The page now takes the fields from
  the schema, and its build fails on one it has no wording for.
- The kind smoke runs this on a real cluster: `reader` takes its address
  from a Secret in a file of its own, in a Namespace its operator wrote in
  another, and reaches the server.
- Still open: a ConfigMap or Secret that something else creates in the
  cluster is not read, and neither is a file mounted into a container.
  `cluster k8s` does not write what a kind run needs yet. A cluster address
  that is no bundle placed here is a note unless `--fail-on` names it.

### 2026-12 — mermaid 12 for the diagram rail

- `mermaid` moves from 11.17.2 to 12.4.1. Only `task mermaid:lint` uses it:
  the rail parses each diagram in a tracked markdown file with mermaid's own
  parser, in Node, and renders nothing. All 34 diagrams parse on the new
  release.
- With it `katex` moves from 0.16.47 to 0.18.10, past GHSA-238p-pmpm-9mq7.
  mermaid 11 holds katex to 0.16, which is why mermaid moves a major.
- `dompurify` moves from 3.4.18 to 3.5.1, past GHSA-hrxw-jjj6-2g2j. It was
  inside mermaid's range already, and the lockfile held it back.

### 2026-12 — `cluster k8s` holds more names, and `--fail-on` refuses what it could not hold (ADR-0070 §2)

- **`cluster k8s` refuses three manifests it accepted.** Each is named, with
  what to change:
  - An address written with a name under a bundle's Service, with no
    connection declared to that bundle. A pod of a headless Service
    (`db-0.db.shop.svc`) and a port's SRV record
    (`_http._tcp.orders.shop.svc`) were not read at all. Both are now the
    Service they sit under, and held like its own name.
  - A cluster DNS name in a `kubernetes` bundle's namespace that is not that
    bundle's Service. The namespace is the bundle's own and holds at most
    one Service, so nothing the run applies answers there. It was a note.
  - An object a `knative` bundle's manifest puts in a `kubernetes` bundle's
    namespace, or that Namespace declared there. A Knative Service there
    would be cut off from Knative's ingress by the default-deny policy, and
    a ConfigMap there would be read by another bundle's pods.
- `cluster k8s --fail-on undeclared,unknown` exits 3, with nothing written,
  when the address check reports a note of a named kind. The words and the
  exit code are `inspect --fail-on`'s. `undeclared` is a cluster DNS name
  that is no bundle placed here. `unknown` is what could not be read: a
  ConfigMap or Secret reference that resolved to nothing, and a declared
  connection no value names. Without the flag both are notes, as before.
- A variable that reads the key of the Secret `cluster.toml` declares for it
  is `declared`, and `--fail-on` does not refuse it: a secret's value is
  never in a manifest, so there is nothing to read. A reference to another
  Secret or key is `unknown`, and the note says what `cluster.toml`
  declares for the variable.
- A ConfigMap or Secret reference is resolved in the pod's namespace, among
  every manifest the run reads, where it was only looked for in the pod's own
  manifest. Two definitions that differ are not read, and both files are
  named. This helps `knative` bundles that share a namespace. A
  `kubernetes` bundle's namespace holds only its own manifest, so a
  ConfigMap kept in a file beside one is still not read.
- Each note is printed with its kind first, whether or not the run is
  refused: `cloister cluster k8s: undeclared: "web" container "app" env
  METRICS names …`. A note about an unread reference now reads `comes from
  key "k" of Secret "s", which no manifest read here defines in namespace
  "n"; not read`, where it said `which is not in this manifest`. A script
  that matched either line needs the new text.
- The kind smoke runs `cluster k8s --locked --fail-on undeclared,unknown` in
  all three scenarios. What `cluster lower` writes leaves no note of either
  kind.
- Still open: a connection cannot name a target that is not a bundle, which
  is why an `undeclared` name is refused only when asked. A placement names
  one manifest file. And `cluster k8s` does not write what a kind run needs
  beyond the manifests.

### 2026-12 — pnpm 12, and its version written once

- pnpm moves from 10.30.3 to 12.26.0. **A checkout needs a pnpm 10 or newer
  on `PATH`, and nothing else by hand:** inside the repository pnpm switches
  to the release `package.json` names. Both directions were run: a pnpm 10
  ran the pinned 12, and a pnpm 12 ran a pinned 10.
- The version was written in four files and they disagreed. `package.json`
  named a release. `melange.yaml` named a major, so the image was built with
  whichever pnpm 10 npm served that day. One workflow named the release
  again as an action input, and the install image named it in a Corepack
  command. Two tests asserted the literal. Now `packageManager` in
  `package.json` is the one statement. The
  recipe and the install image ask npm for what it names, and every workflow
  uses pnpm's own action, which reads it. `lint/test/pnpm-pin.test.mjs`
  refuses a second statement, and runs the recipe's step and the image's
  instruction with an npm that records what it is asked for.
- **`pnpm-lock.yaml` is now two YAML documents.** pnpm 12 writes, before the
  project's lockfile, a record of the pnpm the project pins, with a checksum
  for pnpm and for each platform's executable. A frozen install refuses a
  pin with no record and a pin that disagrees with its record. A reader
  takes the last document for the project's dependencies:
  `lint/lib/pnpm-lock.mjs`. Two tests read the file as one document. One
  stopped with a parse error. The other read pnpm's record for the project
  and found no Miniflare. Both use the reader now.
- The project's document is the one pnpm 12 resolves, written by
  `pnpm dedupe`. pnpm 10 resolved the one before it, and pnpm 12 settles
  peer dependencies differently: a plain install left the file alone, and
  the first dependency bump tried under pnpm 12 rewrote entries the bump
  had nothing to do with. Done here, a later bump shows only its own
  change. Thirteen packages go and none is added: `lightningcss` and its
  eleven platform packages, which only Vite's optional peer asked for, and
  `tinyexec` 1.1.1, where 1.3.1 was already resolved. `debug` is now
  resolved with the `supports-color` the tree already held. Nothing checks
  in CI that the lockfile stays what `pnpm dedupe` writes: the answer
  depends on what the registry serves that day.
- `.npmrc` is gone. pnpm 12 takes only registry and auth settings from one,
  and this tree had neither. `package-import-method=hardlink` is
  `packageImportMethod: hardlink` in `pnpm-workspace.yaml`. Left in
  `.npmrc`, pnpm 12 reported the setting as unset. **Under pnpm 12 a
  filesystem that refuses hard links fails the install, where pnpm 10
  copied.** `pnpm_config_package_import_method=copy` in the environment
  overrides it. `confirmModulesPurge=false` is dropped: pnpm 12 has no such
  setting, and with no terminal it recreated a `node_modules` that pnpm 10
  made, with a warning and no prompt.
- CI installs pnpm with `pnpm/setup` at a pinned commit, where it used
  Corepack, which pnpm's documentation says not to use there. The action
  keeps the store cache, since it knows where pnpm put the store: the path
  the workflows wrote by hand is not where it is any more. The lint job
  saves the store and the jobs that need it restore it.
- Not run here: the image build and the install image, for want of melange
  and Docker. CI builds the install image. Nothing builds the image in CI.
### 2026-12 — the gate runs every task it names

**From 2026-11-21 until 2026-12-01, CI passed without running the worker
tests and, in all but two of its jobs, without type-checking the code.**
Nothing those tasks check was broken when they ran again. No commit to this
repository made them run again.

- What happened. `task lint` skips a task whose `sources:` are unchanged
  since it last ran. Task before v3.55.0 also wrote that record when it was
  asked only to list tasks as JSON, and ran nothing. Its changelog for v3.55.0
  has the fix: "Fixed a task not running after its sources changed when
  `--list --json` was run in between" (go-task/task#3109).
  `lint:doc-invocations` landed in 3ae0576 on 2026-11-21 and lists tasks that
  way, to hold the task names the docs use. In a fresh checkout the listing
  ran first, and Task reported the tasks whose turn came after it up to date.
- What it skipped. All 39 `lint` jobs on `main`'s pushes from 3ae0576 to
  4714456 skipped `type-check`, `test` (the worker suite) and
  `rs:host-runtime:test`. 35 of them also skipped `manifest`, and six
  skipped one of the generated-file drift checks. All 39 `verify` jobs on
  those pushes skipped `test`, `rs:host-runtime:test`,
  `wire:verify-roundtrip`, `smoke:leyline-stub` and `test:harness-binary`,
  and 37 skipped `type-check`. Pull requests ran the same workflow. The
  eleven `lint` jobs on `main` in the day before 3ae0576 ran on the same
  Task release, 3.54.0, and skipped nothing.
- How it ended. CI named no Task version, so its action installed the newest
  3.x. v3.55.0 came out on 2026-12-01. The next run on `main`, 77a64f9 on
  2026-12-03, installed it and ran every one of those tasks, and they passed.
  That run's one failure was `rs:audit`, on a crate yanked that week.
- A developer's machine did the same on an older Task. On 3.54.0, with
  `.task/` emptied first, `task lint` reported `manifest`, `type-check`,
  `rs:host-runtime:test` and `test` up to date and exited 0.
- Every Taskfile now states `version: "3.55"`. Task refuses a Taskfile newer
  than itself, so an older Task stops with a message and runs nothing. That
  also covers an editor that lists tasks in the background, the case the
  upstream fix names, which no change to this repository's own listing could
  reach. **`task` now needs Task 3.55.0 or newer.**
- CI and the install image install Task 3.55.0 exactly. The image was on
  3.49.1.
- `lint/test/task-pin.test.mjs` holds the stated version. On the Task that is
  running it tries both of Task's refusals, and it lists tasks and checks
  that a changed task still runs. It holds CI and the image to one release.
- `lint:doc-invocations` asks Task for names only (`--no-status`).

### 2026-12 — a cluster-tier Worker's compatibility date is read by the flags it turns on (ADR-0013)

- `lint:bundle-isolation` Inv 1 reads a cluster-tier Worker's
  `compatibilityDate`, which it let through before. workerd starts no Worker
  without a date, and a date turns flags on without naming them. The rail
  asks the pinned workerd which flags are on for a Worker of that date, once
  for each date, and admits the date when every one has been read for what
  it reaches. It refuses a date that turns on a flag nobody has read, by the
  flag's name, a date workerd will not start a Worker of, in workerd's
  words, and a Worker with no date.
- `lint/lib/workerd-flags.mjs` holds the flags that have been read: the 83
  the pinned workerd turns on at the date its package names, each with what
  it changes, under the reason it leaves a Worker no way out but its
  bindings. `lint/test/workerd-flags.test.mjs` holds the list to the binary
  both ways. **A workerd bump whose package names a later date fails there
  until each flag the new date turns on has been read and written.**
- One of those flags gives a Worker another way to ask for a URL:
  `navigator.sendBeacon()`. `lint/test/workerd-global-outbound.test.mjs`
  now asks by five ways, at two dates, and sends each to a Worker that
  records what it is handed. The beacon arrives there, so it goes where
  `fetch()` goes.
- `lint/test/workerd-network-calls.test.mjs` runs workerd under strace. With
  only Workers held to the no-network Worker, workerd makes no system call
  that dials an address or sends to one, from its start to its exit. With a
  Worker allowed loopback it makes the calls to the listener's port. The
  test needs Linux and strace, is skipped elsewhere with the reason, and
  fails instead in CI, which installs strace and sets
  `CLOISTER_STRACE_REQUIRED=1`.
- `lint/test/workerd-start.test.mjs` holds that workerd refuses a Python
  module on a Worker that does not set `python_workers`.
- A date on the pinned workerd also gives the stub of a service binding
  every method of the Worker it is bound to, and not `fetch()` alone. So an
  edge inside a host reaches each method of the entrypoint it names.
  Nothing declares what a hosted Worker offers its callers (ADR-0089 §4).
- The rail starts workerd only for a config with a cluster-tier Worker. No
  committed cluster has one, so `task lint:bundle-isolation` starts none on
  this tree, and nothing this repository ships is held differently.
- Still open, in ADR-0013's amendment: most flags were read in workerd's
  schema and not run; workerd's `Config` has fields that act on every
  Worker in a process (`v8Flags`, `extensions`, `autogates`) and no rail
  reads them; a Worker's module kinds are not read.

### 2026-12 — one workerd: the tests', the tools' and the image's (ADR-0001)

- The image is built with the workerd `pnpm-lock.yaml` resolves.
  `melange.yaml` wrote a version of its own (1.20250718.0) and fetched that
  release, while every test that starts workerd ran 1.20260511.1. Its step
  now installs the binary `pnpm install --frozen-lockfile` put in
  `node_modules`, and the recipe writes no version. **An image built from
  this tree runs workerd 1.20260511.1 where it ran 1.20250718.0.**
- `workerd`, `wrangler` (4.87.0 to 4.91.0) and
  `@cloudflare/vitest-pool-workers` (0.15.2 to 0.16.5) are named exactly, at
  releases that share one workerd. The Worker's unit tests ran a third
  version before (1.20260430.1), the one miniflare depended on.
- `lint/test/image-workerd.test.mjs` holds both: the lockfile resolves one
  workerd, and the recipe's step, taken from the parsed recipe and run,
  installs the binary the tests run.
- Watched on the release the image had: it serves the config today's build
  writes, and the no-network Worker holds a Worker there as on the newer one.
- Still open: the gate does not build the image, and
  `@cloudflare/vitest-pool-workers` has been renamed upstream.

### 2026-12 — a Worker inside a host is held to no network in the config the build writes (ADR-0013, ADR-0017)

- The emitter writes the no-network Worker into every `dist/config.capnp`,
  at the services marker, whether or not a Worker names it. A cluster-tier
  Worker writes `globalOutbound = "no-network"` and its config declares
  nothing for that. Before, nothing wrote the entry, so a config that named
  it had to declare it by hand and Inv 1 compared the two field for field.
- `lint:bundle-isolation` Inv 16 (a) refuses a service named `no-network`
  declared in `config.capnp`. workerd refuses a config with two services of
  one name.
- Inv 1 refuses a compatibility flag on a cluster-tier Worker. It let flags
  pass before, on the reasoning that a flag only changes what a Worker's
  APIs do. On the pinned workerd one flag had workerd look a name up as it
  started, whatever the Worker's global outbound. A flag is admitted when
  what it turns on has been read. The gateway's workerd is started with
  `--experimental`, so workerd itself keeps no flag from a Worker there.
- The build script wrote the modules wrangler bundles into the first
  `modules` list in the text, after the generated entries were written.
  With the no-network Worker written before the gateway's Worker, that
  list was the no-network Worker's. The template now marks the list with
  `# @cloister:built-modules`, the script replaces the list that holds the
  marker, and it stops when the marker is missing, written twice or
  outside every `modules` list. Generated entries are written last.
- One test takes a declaration of a host that runs a cluster-tier Worker
  for another bundle, has the rail accept it, has the build write its
  config, and runs the pinned workerd on that config: the host's binding
  reaches the Worker, and the Worker's `fetch()` and `connect()` reach
  nothing. `lint/test/workerd-start.test.mjs` runs the workerd behaviour
  the decisions rest on. The tests that run workerd share one harness,
  `lint/lib/workerd-run.mjs`.
- `task lint:bundle-isolation` no longer skips itself on a hand-kept list
  of files: it reads every tracked file (Inv 15), and the list had it
  report "up to date" after a change to a file that was not on it.
  `task build:local` names the CLI's library whole for the same reason.
- Still open: a cluster-tier Worker's compatibility date is not read.
  workerd refuses a Worker without one, and a date turns flags on without
  naming them. ADR-0013's 2026-12-06 amendment says what closes it.
  *(Closed by the entry above.)*
- No committed cluster has a cluster-tier Worker, so nothing this
  repository ships is held differently. Every built config gains one
  service.

### 2026-12 — an edge inside a host has a strength, and a rail holds the config to it (ADR-0089 §4)

- `cloister cluster graph` reads an edge between two bundles of one host
  from the declaration (`insideHostHold`, `cli/lib/cluster/hosts.mjs`). To a
  Worker the host runs for another bundle it is `capability`. To the host's
  own Worker it is `none`: the host's sockets serve that Worker, so the
  binding adds a caller and holds none back. It was `none` for both.
- The host's command line is part of the reading. workerd's `--debug-port`
  reaches every service in the process, and other options move a listener.
  One shape is read as opening nothing: `serve [--experimental]
  <config-file>`. With any other, or with no `args`, the edge is `none` and
  the reason names what was not read. No list of options is kept.
- The parser holds a connection's `minStrength` to the same function, so a
  minimum the edge does not meet is refused when the file is read, with the
  reason.
- `lint:bundle-isolation` Inv 19 is new, and holds `config.capnp` to what the
  graph says. A Worker the host runs for another bundle is named once, as
  its service: the bindings to it are generated from declared connections,
  and its name anywhere else in the evaluated config is refused, by path.
  Every socket serves the host's own Worker, at an address that is a port
  the host declares. An edge inside a host whose config the rail does not
  read is refused. Before, nothing refused a binding written by hand from a
  hypervisor-tier Worker to a cluster-tier one.
- Two tests hold the graph to the emitters. One writes a host's workerd
  config and compose file from one declaration and requires what the graph
  says of an edge inside the host, and of one that leaves it, to be in
  them. The other requires, on every rendered compose file, that a host
  runs the command it declares followed by one address per connection,
  where the graph says that edge is carried.
- The reading is for an image built from the declaration, and the reason
  the graph prints says so. Nothing ties the image a host runs to a
  declaration yet (ADR-0075 §14, "Not done").
- No committed cluster has an edge inside a host, so no strength
  `cloister cluster graph` prints for this repository changes.

### 2026-12 — workerd is a program a placed bundle runs, and a Worker names its host (ADR-0089 §1 to §4)

- A placement row of `kind = "workerd"` is refused, and the refusal says
  what to place: the bundle whose image runs workerd. It parsed before, and
  every emitter refused it.
- A bundle of kind `workerd` is a Worker inside another bundle's workerd,
  and names that bundle: `[bundles.workerd] host = "<bundle>"`. A host is an
  external bundle that names its own Worker in `workerdServiceName`. One
  function reads the link, `hostOf` (`cli/lib/cluster/hosts.mjs`). Two
  bundles are in one workerd when they have the same host. Before, a bundle
  was taken to be inside the gateway's workerd because it named a Worker, so
  one with an image of its own was given no address while compose still ran
  its container.
- The parser refuses by name: a Worker with no host or no Worker name; a host
  that is not declared, is the bundle itself, is another Worker, or names no
  Worker of its own; two bundles of one host with one Worker name; and what
  only a process has, on a Worker (a placement row, a port with a number or
  a socket, `perTenant`, a confinement facet, and an env row that is not a
  service binding to a connection). `[bundles.workerd] entryPoint` is
  retired: nothing read it, and a value is refused.
- A connection between two bundles of one host is a service binding in that
  workerd, written into the host's config from the declaration. It has one
  target, exists where the host is placed, speaks what a binding carries
  (`art.http`, `art.mcp-jsonrpc`), and reads `none` until a rail holds the
  host's config to it, so a `minStrength` above that is refused. A hosted
  Worker is reached only from inside its host, and its connection out of its
  host is refused by name: no placement gives that binding an address yet.
- No placement writes anything for a hosted Worker or for an edge inside a
  host: compose, `cluster lower`, `cluster k8s`, `runtime plan` and
  `cluster up` each write what they write for the cluster without them, and
  a test holds each to that. `cluster lower` says in the file's header that
  such a row is a binding in the image's config. `cluster graph` draws the
  edge as a service binding inside the host's workerd, under the host's
  placement.
- `lint:bundle-isolation` joins a Worker in `config.capnp` to a bundle by
  host and name, holds the host link by the parser's rule first, and refuses
  a config whose Workers two hosts claim. Inv 18 is new: every bundle of the
  config's host that names a Worker is a Worker service the config declares.
- `cloister inspect` reads a hosted Worker's rows where its kind keeps them,
  matches no workload to a hosted Worker by name, and reports an edge inside
  a host as `unknown` unless the inputs hold the source's Worker. A Worker
  in the inputs that two bundles match is joined to neither, and each is
  told why.
- The published `cluster.toml` schema changes: a placement's `kind` no
  longer lists `workerd`, and `[bundles.workerd]` gains `host` and `env`.
- Not built, and named in ADR-0089's table: strength through the host and
  the rail for an edge inside one; a hosted Worker's connection out of its
  host; `tenancy.host`. A host's own Worker is given a peer's address on
  workerd's command line by compose and `task serve:local` only.

### 2026-12 — a cluster-tier Worker has no way out but the bindings a rail reads (ADR-0013 amendment)

- ADR-0013 said a tool bundle's Worker has no network exit because its
  config sets no `globalOutbound`, and that `fetch()` is then undefined.
  workerd's schema gives the field a default, the service called
  "internet", so such a Worker reaches public addresses. Inv 1 read "no
  `globalOutbound`" as "no egress" and passed it. No cluster-tier Worker has
  shipped, so no configuration ran under the premise. The ADR, the rail and
  the documents that repeated it are corrected.
- `cli/lib/cluster/workerd-no-network.mjs` writes the one global outbound
  that carries nothing: a Worker with one inline module that answers every
  request with a 403, no binding, and its own `globalOutbound` set to
  itself. A `network` service that allows no address is not that: workerd
  looks a hostname up before it applies the allow list, so the name a Worker
  chooses still reaches the host's resolver.
- Inv 1 reads the config with the schema's default written in
  (`lint/lib/workerd-config.mjs` reads it from the pinned schema with
  `capnp eval`), evaluates the no-network entry, and requires a cluster-tier
  Worker's global outbound to equal it field for field. The hypervisor
  tier stays exempt.
- The global outbound is not a Worker's only way out that is not a binding:
  `cacheApiOutbound`, `tails`, `streamingTails`, `moduleFallback`,
  `containerEngine` and `inherit` each send something of the Worker's
  somewhere, or make it a copy of another Worker. Inv 1 lists none of them.
  It evaluates a Worker that sets nothing, and refuses a cluster-tier Worker
  any field, outside the ones a rail reads, that is not as that Worker has
  it. A field a later workerd adds is refused when set. The Durable Object
  declarations are refused the same way: ADR-0013's table gives a tool
  bundle no storage, and no rail held that row.
- Inv 17 is new: a cluster-tier Worker's bindings are `service` or `text`
  bindings, the kinds Inv 4 and Inv 16 read. workerd's schema has twenty
  other kinds, and some are ways out in themselves (a KV or queue binding
  names a service, `fromEnvironment` reads the host's environment,
  `workerdDebugPort` connects to an address the Worker chooses). Each is
  refused, with no list of them in the rail.
- `lint/test/workerd-global-outbound.test.mjs` runs the pinned workerd: an
  unset `globalOutbound` goes to "internet", and a Worker sent to the
  no-network Worker is answered by it while a listener it names accepts no
  connection; the cache API throws with no `cacheApiOutbound`, and dials
  the service when one is set. `lint/test/workerd-config.test.mjs` holds
  the schema's defaults and the two sentences the rule rests on to the
  schema's text.
- Not read, and named in the amendment: a Worker's compatibility flags,
  and what a `text` binding says beyond an address. Nothing writes the
  no-network Worker into a config yet, because no cluster-tier Worker
  exists to name it.

### 2026-12 — a bundle's CPU and memory are declared once, and applied exactly (ADR-0088)

- `[bundles.external.limits]` declares a bundle's `cpu` and `memory`, each a
  Kubernetes quantity (`cpu = "500m"`, `memory = "512Mi"`). The bundle holds
  them, so they are the same in every environment, like its image.
- `limits.mjs` reads a value as one exact number. `cluster.toml` is refused,
  naming the bundle and the field, for a value that is not a quantity, is
  zero or less, has more than three decimal places or is more than 2^63-1
  (Kubernetes would round or cap it), or is a fraction of a byte. A CPU
  limit is a whole number of millicores, and a memory limit a whole number
  of bytes.
- Kubernetes and Knative are given the limits as declared, as the
  container's `resources.limits`, and no requests, which Kubernetes defaults
  to them. Compose is given `cpu_period: 100000`, a `cpu_quota` of 100 µs per
  millicore, and `mem_limit` in bytes: integers, never a suffix compose
  reads in other units (`512M` is 2^20 bytes to compose, 10^6 to Kubernetes).
- A launch plan carries them in LLO's units (`memoryBytes`, `cpuQuotaUs`,
  `cpuPeriodUs`), and the host runtime asks LLO for them whatever the tier
  enforces, so LLO refuses by name what a tier cannot apply. That bridge
  stays in the host runtime until it leaves (ADR-0084 §5). What a bundle does
  not declare keeps cloister's defaults, as before. A signed run (ADR-0079)
  takes its RunSpec and RunGrant limits from the plan by the same rule, so
  the two paths cannot ask for different limits.
- `inspect --env` holds each workload's limits to its bundle's, by number:
  `"1"` and `"1000m"` are the same CPU, and `"512M"` is not `"512Mi"`. A
  difference is `contradicted` and gives both values, since a limit is not a
  secret. A limit the plan withholds, gives as a number rather than text, or
  states in a form the declaration refuses is `unknown` where the bundle
  declares one, and so is one the workload does not state, which leaves the
  platform's default. Read from Cloud Run services and jobs, the Kubernetes
  provider's workloads, and Deployments, StatefulSets, DaemonSets, Jobs and
  Knative Services written as `kubernetes_manifest`, each as
  `resources.limits` (ADR-0088 §5).
- `inspect --draft` writes `[bundles.external.limits]` as the workload states
  them, however the configuration sets them, and its notes say why one is
  not written. The drafted kind run checks that its server is given, inside
  its container, the one CPU and 512Mi the GCP plan gives it.

### 2026-12 — a secret may be called something else in each environment (ADR-0074 §4)

- A placement row may say, per variable, what a secret the bundle reads is
  called in that environment, and which key or version is read there:
  `[[bundles.placements.secrets]]` with `variable`, `secret` and
  `secretKey`. What it leaves empty is the env row's. Cloud Run names a
  secret in another project `projects/{project}/secrets/{secretName}` and
  reads it at a version, and a Secret Manager ID may hold uppercase letters
  and underscores; a Kubernetes Secret's name is a DNS subdomain, read at a
  key. One env row could not name a secret both ways.
- `secretIn` (connections.mjs) is the one reading of a secret's name and key
  in an environment. Lowering for Kubernetes and Knative and `inspect --env`
  read it, and so does the report of a connection whose address is kept in
  a secret. `inspect` says whether a workload was held to the env row or to
  its placement; a value finding names the variable, never its secret.
- A row is refused, by name, when it names no variable, a variable its bundle
  does not declare or one that reads no secret, a variable twice in one
  placement, nothing to change, or a control character. Compose, microVM and
  workerd placements refuse it, since each refuses a secret row.
- A secret that cannot name a Kubernetes Secret and key is refused when
  lowered, and the refusal says a `[[bundles.placements.secrets]]` row gives
  its name in that environment. `cluster.toml` round-trips the rows, and
  writes no empty list or field.

### 2026-12 — a bundle starts the same way in every placement (ADR-0074 §4)

- Compose lowers a bundle's `entryPoint` as the service's `entrypoint`. It
  wrote only `args`, as `command`, so the image's own entrypoint ran them,
  while Kubernetes, Knative and the microVM plan started `entryPoint`. In
  this repository that was mache, whose compose service now starts
  `/usr/local/bin/mache`, as its microVM plan does.
- `startOf` (connections.mjs) is the one definition of a bundle's start:
  `entryPoint` replaces the image's entrypoint, and the image's own arguments
  are then not passed; `args` follow it, or, with no `entryPoint`, replace
  the image's arguments. Every placement and `inspect` read it, and the
  schema's descriptions of `entryPoint` and `args` say so.
- `cli/test/cluster/start.test.mjs` holds every placement to it, and every
  compose service this repository ships.

### 2026-12 — what each workload runs is held to its bundle (ADR-0074 §4, decisions 3 and 4)

- With `--env`, `inspect` compares the workload a bundle joins there with
  the bundle, field by field: the placement kind, `runs`, which container is
  the bundle, the image, the command and arguments, each env row and each
  port. Each is `evidenced`, `contradicted`, `undeclared` or `unknown`, and a
  finding names the field, never the value. Each bundle's evidenced fields
  print as one line.
- An image is compared by digest where both sides give one, wherever each
  side's registry is, and a digest the lock pins is the bundle's. Without a
  digest on both sides, a different reference is `unknown`, not
  contradicted.
- The command and arguments are compared as the two would start from the same
  image: `evidenced` or `contradicted` only where the image's entrypoint and
  arguments, and what the platform passes a command given no arguments,
  could not change that, and `unknown` otherwise. A command and arguments
  together are one argv.
- An env row is compared by its text, its secret's name and key or version,
  or, for a row bound to a connection, the whole address of the workload the
  connection reaches there, with its path. A secret row that names no key
  reads `latest` (one definition, `secretKeyOf`, for every placement and the
  check); a workload that names none is `unknown`. A variable the bundle sets
  and the workload does not is `contradicted` only where the mapping says the
  env list is the only place one is set (`env.only`, Cloud Run). One the
  platform sets itself (`env.platform`: `PORT`, `K_SERVICE` and the like,
  from Cloud Run's container contract) is `unknown`.
- A port the bundle listens on and the workload does not declare is
  `contradicted` only where the mapping says the platform serves a container
  on the ports it declares and no other (`ports.only`, Cloud Run services),
  and `unknown` elsewhere.
- `[[bundles.placements]] container` names which container is the bundle
  where a workload runs several. The draft writes it from `--container`. A
  placement cloister constructs refuses it, as it does a name holding a
  control character. Where the inputs say which container serves, a row
  naming another is `contradicted`.
- The draft reads env with the check's own reader, so a draft checks clean
  against its plan, except for what its notes name: a value taken from a
  variable, which may differ by environment, is left out, and a secret read
  at no key, or a command of more than one word with no arguments, is written
  with a note that the check reports it `unknown`. A configuration
  whose containers cannot be paired with the plan's (a `dynamic` block) is
  not read for env, and the draft says so.
- `--json` is InspectReport 1.5: a `value` subject (bundle, workload, env,
  field, name, section) and a `matched` basis.
- `task smoke:lowered-drafted` fails on `undeclared` or `contradicted`. The
  server's URL, known only after apply, is `unknown` in its three callers,
  and `cli/test/cluster/lower.test.mjs` pins exactly those in `task lint`.

### 2026-12 — a value a plan knows only after apply is withheld, never read as absent (ADR-0073)

- `inspect` reads each plan resource's `resource_changes` entry beside its
  planned values. `after_unknown` marks what the plan knows only after apply,
  which `planned_values` leave out as if it were not set. Such a value is not
  read, and the report and the draft say why, as they do for a sensitive one:
  `ports: withheld (the plan knows it only after apply, so it was not read)`.
- A plan with no change for a planned resource, two for one object, or an
  `after_unknown` that is not an object is refused. A deposed object's change
  is not read.
- A value the configuration does not write is the provider's, and is read as
  unstated, but only where the configuration shows each block on the way as
  one block. A list of ports known only after apply, on a container that
  configures none, takes the provider's default, and the draft says it was
  assumed and that a `dynamic` block would look the same.
- The draft leaves out what it read only in part: an image, a command or
  arguments, an env value, a port, a container, who a workload runs as. An
  access row whose role or member is not read, or an `invoker_iam_disabled`
  not read, leaves who may call a service unknown.
- "An edge that is only in it is missing below" and the matching clause of an
  `unknown` connection name only the lists an edge is read from. An image or a
  port not read is no longer named there.
- `--json` is InspectReport 1.4: `knownAfterApply` and `identityWithheld` on a
  resource, `bindingsKnownAfterApply` on a Worker, and `unread`,
  `unreadReason` and `setting` on an access row.
- `gen/trim-plan-fixture.mjs` keeps `after_unknown`, and whether the
  configuration writes each attribute read. `--whole` keeps a plan's planned
  values and root module whole. Every committed plan fixture is regenerated
  from a fresh OpenTofu 1.10.7 render, and the JSR fixture's README says how.

### 2026-12 — a name is per environment, and the draft is told it (ADR-0074 §4)

- `inspect --draft --bundle <workload>=<name>` drafts a workload as the
  bundle it names. Everything the draft writes uses the bundle's name, and
  the workload's own name is written as `name` on the bundle's `--env`
  placement row, so the draft checks clean against the plan it came from.
  It is refused, with every other refusal at once, when it names a workload
  the inputs do not draft, a name that is not a DNS label, or a name another
  workload is drafted as. A workload whose name is not a DNS label can now be
  drafted under one the operator gives.
- `inspect --env` no longer matches a resource to a bundle by the bundle's
  own name where the bundle goes by another name in that environment. One
  name meant two things there. The resource is reported with no bundle, and
  the reason says the name the bundle goes by. A connection end that is not
  found is named both ways.
- A `--container` or `--bundle` for a workload not drafted because it runs
  several containers is refused with that reason. It said the inputs have no
  such workload.
- `ContainerChoiceError` is `DraftChoiceError`: it covers both flags.
- In `test/e2e/drafted-kind`, GCP calls server, caller, probe and batch
  `<name>-prod`. `dev/lowered-kind.sh drafted` drafts each as its bundle
  with `--bundle`, checks GCP clean by those names, and lowers manifests
  named after the bundles for kind. `plan.show.json` is rendered again with
  OpenTofu 1.10.7 and differs only in those names.
- ADR-0074 §4 is amended: a join stays a declared name and a value is never a
  key, and what a workload runs is the bundle's in every placement. Holding
  each environment's image, arguments, env and ports to the bundle, and
  saying which container is the bundle per placement, are the next slice.

### 2026-12 — the drafted kind smoke holds GCP to the same declaration (ADR-0074 §5, §6)

- The plan in `test/e2e/drafted-kind` now says how GCP enforces its graph.
  Each workload runs as its own service account, and the server grants
  `roles/run.invoker` to caller, batch and probe, not to stranger.
- `dev/lowered-kind.sh drafted` checks the plan against the `cluster.toml`
  it drafted, with every kind `--fail-on` takes, before lowering it for
  kind. Each declared edge must be evidenced in GCP twice: by the address
  its source is started with, and by a grant to its source's own account.
  One declaration is then held to both places: GCP by the check, the kind
  cluster by observation.
- Left undrafted (no `--container`), batch is still granted in GCP, and the
  check fails with `undeclared batch → server (invoker)`. A test holds the
  draft to a clean check whichever container batch is drafted from, and to
  that refusal without one.
- `plan.show.json` is rendered again with OpenTofu 1.10.7 and
  hashicorp/google 6.50.0. It keeps the key paths this repository's two GCP
  plan fixtures keep, and the workloads differ from before only by
  `service_account`.

### 2026-12 — the drafted kind smoke runs a two-container job, drafted with `--container` (ADR-0074, #390)

- The plan in `test/e2e/drafted-kind` has a Cloud Run job, `batch`, that
  runs a sidecar that never exits and then `main`, which asks the server for
  its name. `dev/lowered-kind.sh drafted` drafts it with
  `--container batch=main`, as an operator would, and observes on the kind
  cluster that its Job completes and that what it printed is the name of a
  server pod. Until now the flag had never been run against a cluster.
- Drafted from the sidecar, `batch` keeps the workload's connection, so the
  server's policy admits it either way. It is not given the server's address
  and its command never exits, so the Job is what tells the two apart. A
  test lowers both drafts and holds each to what the smoke would see.
- `plan.show.json` is rendered again from `plan.tf` with OpenTofu 1.10.7 and
  hashicorp/google 6.50.0, trimmed to the keys it keeps. The resources it
  already held are byte for byte as before.

### 2026-12 — the topology page is rendered from `cluster.toml` (ADR-0087)

- `docs/reference/bundle-topology.md` is generated by
  `gen/topology-docs.mjs` from `cluster.toml`: each bundle's tier, kind, ports
  and description; what each kind is and what a tier means, in the schema's
  words; each hypervisor-tier bundle's rationale; where each bundle runs in
  each environment; and, for each environment a connection targets, what
  `cloister cluster graph` prints. It was written by hand, called itself the
  source of truth, and listed four bundles where `cluster.toml` declares
  five. It also gave `mache` and `notme-identity` a socket transport where
  they have TCP ports.
- `task topology:docs` writes it. `task topology:docs:check`, part of
  `task lint`, fails while the committed page differs, and a test holds the
  page to the render.
- The Durable Object table moved into `docs/ARCHITECTURE.md`, where the
  vault's row now says what the code does: one instance per bundle
  (`idFromName(bundleIdName)`, ADR-0021). The page had keyed it by cluster,
  and so had the header of `src/vault-store.ts`, which is corrected too.
- The gateway's description in `cluster.toml` names no Durable Object class.
  It listed three of the four `config.capnp` declares, without
  CredentialVault, and the page now renders it.
- `docs/deployment/cluster-in-a-pod.md` links to the page for bundle kinds
  and tiers instead of copying them. It also says how the gateway reaches a
  socket since ADR-0075 §14, and its cold-start steps no longer say the
  gateway reaches notme-identity and mache over sockets.
- ADR-0087: a page that shows a fact declared elsewhere renders it from the
  declaration, with a drift gate, or links to it. The hand copies that
  remain are listed there, each as its own slice.

### 2026-12 — the gateway's connections are generated from `cluster.toml`, and the placement gives each address (ADR-0075 §14, ADR-0070 §4)

- `config.capnp` declares no binding to a connection. It marks where they go,
  and `gen/emit-workerd-config.mjs` writes them into `dist/config.capnp`, the
  config the image ships. Each env row of a Worker's bundle bound to a
  connection becomes a service binding of the row's name. It targets the
  target's Worker when that runs in the same workerd, and otherwise an
  external service of the row's name. A gateway built from a cluster binds
  that cluster's connections, so `multi-tenant-smoke`'s `T_ALICE` and `T_BOB`
  are bound in a gateway built from it.
- A row a binding cannot carry is refused by name: one bound to no
  connection, one with a `path` or a `secret`, a connection that speaks
  something other than HTTP/1.1, a name that is not an identifier or is read
  twice on one Worker, and a connection that targets a Worker and another
  bundle.
- The image writes no address of its own. Every external service in its
  config is at `127.0.0.1:0`, where nothing can listen, and the placement
  gives the address on workerd's command line,
  `--external-addr=<name>=<address>`. compose writes one flag per connection
  from the edge: `unix:<path>` for a socket port, `127.0.0.1:<port>` for a
  target in the gateway's network namespace, `<bundle>:<port>` otherwise.
  Before, the image dialed fixed loopback ports wherever it ran, and the
  variables compose set for the gateway's connections were read by nothing.
  A bundle whose connections compose gives this way declares its image's
  command in `args`, since compose's `command:` replaces it.
- `task serve:local` runs `dev/serve-local.mjs`, which gives each external
  service the address its peer listens at on this host.
  `task serve:local -- --external-addr=NAME=ADDR` moves one for a run. A test
  holds its names to the emitted config's, both ways. Two more run the pinned
  workerd on an emitted config: one against peers on a unix socket and on a
  loopback port, and one with a flag naming no service, which stops it.
- Under workerd, `NOTME` is an external service reached over HTTP. It was
  bound to a `network` service, through which an identity route's fetch
  failed with HTTP 500.
- `config.capnp` declares the Cloudflare path's URL vars (`MACHE_MCP_URL`,
  `ROSARY_MCP_URL`, `LLO_MCP_URL`, `COMPANION_URL`) empty. They held host
  URLs, which the image carried. A backend used one only when its binding
  was absent, through `internet`, which refuses a private address.
  `/health` reports rosary as `service-binding` when `ROSARY_BUNDLE` is
  bound.
- Inv 16 reads `config.capnp` with the generated bindings written in. (a)
  refuses a connection's name declared by hand, and (e) holds every external
  service's address to `127.0.0.1:0` and refuses an http(s) URL in a text
  binding. The rails and tests evaluate a workerd
  config through one helper, `lint/lib/workerd-config.mjs`, against the schema
  of the workerd this repository depends on. The rail used to take the first
  `workerd@*` in pnpm's store, which can be an older one.
- `lint:binding-parity` counts the generated bindings on the workerd path.
  The compose reach test is retired: compose gives a loopback address only to
  a target that joins the gateway's network namespace.

### 2026-12 — the gateway reads each connection by one name, and it is bound (ADR-0075 §13)

- Under workerd, rosary's tools were never listed. `cluster.toml` and the
  Worker read the rosary connection as `ROSARY_BUNDLE`, `config.capnp` bound
  it as `ROSARY_MCP`, and the backend's fallback, a `fetch()` of
  `ROSARY_MCP_URL`, is refused by the Worker's `internet` service. The
  binding is now `ROSARY_BUNDLE`.
- The mache env row is `MACHE_MCP`, the name the Worker reads, in
  `cluster.toml`, three recipes and their compose files. The companion's
  binding is `COMPANION`, which `udsForward` and `leylineNet` now dial when
  the Worker has it, before the URL. `ROSARY_MCP` and `COMPANION_MCP` are
  gone, and `KEK_HELPER` is listed in `cloister-router`'s `holdsCredential`.
- Inv 16 (`lint:bundle-isolation`): an env row bound to a connection is a
  service binding of that name on its bundle's Worker; every binding to an
  external or network service is named in `cluster.toml`; an external
  service is bound under one name; an input's `serviceBinding` is bound to
  an external service. It holds the hypervisor tier too, and narrows Inv 4's
  external carve-out.
- The rail's `capnp eval` of `config.capnp` reads up to 64 MiB. With a built
  `dist/index.js` the evaluated config passed the 1 MiB default, and the
  rail failed with an empty message.

### 2026-12 — every `[[wires]]` row is written as a connection (ADR-0075 §12)

- The parser refuses `[[wires]]` and prints what to write in its place: an env
  row `{ name = <binding>, connection = <name> }` on the source, and a
  `[[connections]]` row with one target, in env `"compose"`, at a port the
  target declares. Where the target declares no matching port, it says to
  declare one, because what a listener speaks is the operator's to state.
- Every committed cluster (the root, the four recipes, compose-hold) declares
  its edges as connections. The compose files they emit carry the same
  environment, mounts and ports. A network is now named `edge-<from>-<to>`
  rather than `wire-<from>-<to>`.
- The companion's port is labelled `art.http`, like every HTTP listener:
  it carries capnp in an HTTP body (ADR-0005).
- A connection to a `perTenant` bundle names its tenant through the one env
  row bound to it, which exactly one `tenantDispatch` row binds. Two
  connections that address different tenants are distinct edges. For a socket
  port, a connection that names no single tenant is refused. Before, a wire
  whose binding several tenants shared was handed the bundle's declared
  socket, which no tenant's container serves.
- Two `tenantDispatch` rows that name one tenant of a `perTenant` bundle are
  refused. Compose wrote two containers of one name for them, each with one
  row's `mode` and `matchValue`.
- An env row's name is declared once per bundle.
- `cloister inspect`'s report checks a connection from a Worker in its inputs
  by the Worker's bindings, and one from any other source by what it is
  started with. When neither is there, it names both what it looked for and
  the Worker the bundle declares it runs as.
- `cluster graph` and the rails (Inv 4, 5, 7, 9) read connections. The schema
  keeps `Wire` and `Cluster.wires`, always empty (ADR-0004). The published
  cluster.toml schema drops `wires`, and `cluster-to-toml` and
  `validateCluster` refuse a non-empty one.
- The hand-written root `cluster.capnp` is removed. Nothing had read it since
  `cluster.ts` started being generated from `cluster.toml`, except
  `lint:paths`, which now reads `cluster.toml`.

### 2026-12 — `inspect --draft --container` names the container a bundle is drafted from (ADR-0074, #390)

- A Cloud Run job may run sidecars beside its main container. A job serves
  nothing, so no container has a port to tell the main one from the others,
  and Cloud Run states no rule for it. The draft left every such job out.
- `--container <workload>=<container>` names the container a workload is
  drafted from, once per workload. A container with no name is `#1`, `#2`,
  by its place. The draft's header says the container was named, not read,
  and names the containers beside it.
- It is refused when it names a workload the inputs do not draft, a
  container the workload does not run, or a container other than the one
  that serves. Every refusal is listed at once, nothing is printed, and the
  CLI exits 2.
- A workload left out for running several containers is now noted with the
  `--container` that would draft it, and the note says the inputs do not say
  "which is its main one", not "which one serves": a job serves nothing.

### 2026-12 — a port can be a unix socket, and compose carries it (ADR-0075 §11)

- A `[[bundles.ports]]` row may name the unix socket the bundle listens on,
  `socket = "/run/app/app.sock"`, in place of `port`. A row sets exactly one
  of the two.
- Only compose carries a socket port. It mounts the socket's directory into
  the bundle and into each bundle with a connection to the port, and into
  nothing else. The env row bound to the connection holds the socket's path.
- `toml-to-cluster` refuses, by name:
  - a bundle that exposes a socket port and is placed anything but compose;
  - a connection to a socket port from a bundle not placed compose;
  - `expose = "edge"` on a socket port;
  - a placement `ports` row that names one;
  - a socket path compose cannot mount, or one socket declared twice;
  - a `path` appended to a socket's address.
- The emitter holds a connection to a socket port to its `minStrength`. It is
  `capability` only when no other container mounts the socket's directory,
  and `cluster graph` says the same. A `perTenant` bundle binds one socket,
  since each tenant's container learns its path from one variable.
- compose-hold's cluster gains `sockstore`, which `api` reaches through a
  connection to its socket port. CI checks it against running containers.
- `ipcSocket` and the new field share one path rule. Two unused helpers that
  hand-listed schema fields are removed.

### 2026-12 — `cluster graph` shows each edge's role, from the tiers of its two ends (ADR-0075 §9, §10)

- Every edge `cluster graph` prints now has a role. It is derived from the two
  ends' `tier` fields, and nothing declares it:
  - `wire`: from the hypervisor tier to the cluster tier;
  - `peer`: both ends in one tier;
  - `upward`: from the cluster tier to the hypervisor tier.
- The text output prints the role under each edge. The JSON output carries it
  as `role`, and the Graph format moves to 1.1, since the change only adds.
- This repository's own wires show what §9 found. The gateway's wires to mache
  and rosary, and `notme-proxy`'s to rosary, are wires. The gateway's to
  `notme-identity` and `notme-proxy` are peers, since both ends are hypervisor
  tier. The compose-hold test cluster's seven wires are peers.
- ADR-0075 §10 names the case §9 did not: a cluster-tier bundle reaching a
  hypervisor-tier one, as ADR-0013's tool bundle reaches the vault. No
  committed cluster.toml declares one.
- A tier the graph does not rank is refused, not placed by a guess.

### 2026-12 — the generated schemas are loaded once per process

- Each `cluster.toml` parse loaded the generated cluster schema again through
  tsx's `tsImport`, which returns a new copy of the module on every call and
  keeps each one. A process that parsed many files grew by a few megabytes a
  parse and slowed as it went: 120 parses of one small file took 15 s and
  left about 500 MB of heap. The schema is now loaded once per process, and
  the same 120 parses take under half a second.
- The CLI's output schema (`cli.zod.ts`), loaded the same way for each JSON
  output, is loaded once too.

### 2026-12 — `verify` passes again: pin-project-lite 0.2.19, and the audit tools cached (`cloister-6ecd70`)

- crates.io yanked pin-project-lite 0.2.17, which `rs/Cargo.lock` and
  `tools/harness-sandbox/Cargo.lock` resolved, along with every release from
  0.2.7 to 0.2.18. `task rs:audit` runs `cargo audit --deny warnings`, which
  refuses a yanked crate, so `verify` failed on every branch. Both lockfiles
  now resolve 0.2.19, the only release after 0.2.6 that is not yanked.
  Nothing else in either lockfile changes.
- The `verify` job compiled cargo-audit and cargo-deny from source on every
  run, whichever release was newest. That took 3.7 to 5.3 of its 15 minutes,
  and pull requests were reaching `rs:audit` with seconds to spare or being
  cancelled first. Both are now pinned in the job's env (cargo-audit 0.23.0,
  cargo-deny 0.22.3, the releases it was building) and cached under those
  versions, saved as soon as they are built. `lint/test/ci-gate.test.mjs`
  holds every `cargo install` in a workflow to a pinned release that its
  cache key names.

### 2026-12 — a wire is a connection whose source sits above its target (ADR-0075 §9)

- Design only; no code changes yet. ADR-0075 §9 settles the question §4.2
  left open:
  - one primitive, the connection;
  - whether an edge is a "wire" is derived from its two ends' tiers, never
    declared.
- The amendment maps each wire field to its connection form: `binding`
  becomes an env row bound to the connection, `transport` becomes derived
  from where the two ends run, and a socket target becomes a port served on
  a unix socket.
- An external bundle's `ipcSocket` and `httpPort` are read as port rows, so
  each listener has one source.
- The change that lands it rewrites every `[[wires]]` row: in `cluster.toml`,
  the recipes, and the compose-hold test cluster, whose seven wires join
  cluster-tier bundles and so become peer connections. After it, the parser
  refuses `[[wires]]`, naming the connection to write instead.

### 2026-12 — the nono isolation tests pass with nono 0.82.0 (cloister-2eb5ff)

- With nono 0.82.0 installed, 10 of the 12 nono isolation tests failed, which
  stopped every push that ran them. Two changes in nono's CLI caused it:
  - nono no longer makes a program's own directory readable, and Homebrew's
    and the Node version managers' trees left its default policy. The
    confined node exited 127 before any assertion ran. The tests now grant,
    read-only, the directory of node's executable and of each shared library
    it loads, as the running node reports them (`process.report`). They
    refuse to run if one of those directories holds `$HOME`, since the grant
    would then make the decoy readable.
  - nono now writes its state to `$XDG_STATE_HOME/nono` (default
    `~/.local/state/nono`), not `~/.nono`. The test that seals `$HOME` to
    reproduce an outer sandbox now keeps both writable, so only the decoy
    write is denied.
- The harness itself is unaffected: it confines through the nono library and
  grants its binary's install tree explicitly.

### 2026-12 — a microVM → kubernetes edge lowers to a connections/v1 entry (cloister-55424e; ADR-0084 amendment)

- **`cloister runtime plan`** lowers a microVM bundle's connection to a
  kubernetes bundle to a `cloister/connections/v1` entry:
  - `art.tcp`, from the channel socket the workload dials to
    `127.0.0.1:<nodePort>`;
  - plus the §6 connect grant on the same socket path.

  The node port is read from the operator's Service (`type: NodePort` with a
  `nodePort`), never chosen.
- **`cloister cluster k8s`** writes a NetworkPolicy admitting that port on
  the target, and says the cluster must publish it on host loopback.
- **The host runtime** builds the document with LLO's own type and canonical
  form (`leyline_schema_spec::connections`), and reproduces LLO's vectors
  byte for byte. `validate` prints its `connectionsDigest`. Running the edge
  is refused by name until the host runtime starts a run with LLO's broker
  (`cloister-f40a86`), and `cluster up` refuses it before anything starts.
- **connections/v1's vectors are vendored like every LLO spec fixture**
  (`gen/vendor-llo-spec.mjs`), so CI's `llo-checked` job holds them to the
  pinned release.
- **The two drivers meet at a composition root (ADR-0081).** The microVM
  driver gets the kubernetes Service's node port from a reader that
  `cli/index.mjs` and `cloister cluster up` hand it, so it never imports the
  kubernetes driver.
- **ADR-0084 is amended:** connections run through the host runtime until it
  leaves, as glue over LLO's types, and `rust-budget` goes from 6000 to 6700.
- Ported onto `main` from `feat/connections-document`.

### 2026-12 — a check in which nothing joined is never clean (#389, ADR-0074 amendment)

- Checking one environment's plan against a `cluster.toml` drafted from
  another, which names its workloads differently, joined nothing. Every
  workload was listed as having no bundle, and with no connection declared
  there the report had no findings. Now, with `--env`:
  - a bundle placed there (a forwarded kind) that no resource is named for is
    `unknown`. The finding names the name it was looked for by, and says to
    state another with `name` on the bundle's placement row for that
    environment;
  - an environment `cluster.toml` places nothing in is reported unchecked.
- `inspect --json` is InspectReport 1.3, adding `FindingSubject.placement`.
- `docs/plan-checker.md` shows a bundle named differently in another
  environment.

## 2026-11

### 2026-11 — ley-line-open 0.32.0

- Every LLO channel moves to v0.32.0 (`c5a14f60`) in one step (`task llo:bump`):
  - the Cargo pins and both lockfiles;
  - the input in `cluster.toml` and `cluster.lock.toml`;
  - the generator and wasm digests in `schema-bridge.lock.json`;
  - the vendored spec files.
- Only `execution/v1`'s README changed in LLO's spec tree, where it describes
  a daemon started with a connection broker. The IDL and every vendored file
  are byte-identical to 0.31.0's, apart from their source line. The three
  hand-written notes of the `confinement/v1` version move to 0.32.0.
- The host runtime builds against `leyline-runtime` 0.32.0, whose
  `Backend::start` takes the run's connections. It passes none, because
  connections reach a run through LLO's execution daemon (ADR-0079), not
  through cloister's Rust (ADR-0084). Its two test backends take the new
  argument, and their `RunOutcome`s carry no connections.
- **A lockfile is held to its manifest.** The bump moved
  `tools/harness-sandbox/Cargo.toml` and left its `Cargo.lock` at 0.31.0. It
  still built, because cargo re-resolves a stale lock, so every gate passed
  and only `cargo build --locked` would have refused it. `lint:upstream-pins`
  now checks that each workspace's lock names every crate its manifests pin,
  at the pinned commit, and that the pin is a full commit. `task llo:bump`
  re-resolves each of those locks with `cargo metadata`.
- Not used yet: 0.32.0's connection broker (`leyline-conn-broker-darwin-arm64`,
  served by `leyline execution-daemon --connection-broker`). A run carries
  connections once cloister emits the `connections/v1` document
  (`cloister-55424e`, ADR-0069) and can build a grant without Rust
  (ley-line-open#606).

### 2026-11 — `cloister inspect` reads v1 Cloud Run services, and every URL a v2 one answers on

- `google_cloud_run_service` (the v1 resource, shaped like a Knative Service)
  is read as a Cloud Run workload. Its containers, env, ports and service
  account are read as the v2 service's are, and so is its ingress, from the
  `run.googleapis.com/ingress` annotation (`internal` is cluster, `all` is
  edge, `internal-and-cloud-load-balancing` is unknown and says why). v1
  invoker members and bindings now reach v1 services as well as v2 ones.
- A v2 service's `urls` (every URL it answers on, the deterministic
  `<name>-<project number>.<region>.run.app` among them) are addresses it is
  dialled at, beside `uri`. A report `address` may name several attributes.

### 2026-11 — a grant is read with its condition, and a binding grants each member (ADR-0074 amendment)

- An IAM member row made under a condition was read as an unconditional grant,
  so a caller granted until a deadline was `evidenced`. A conditional grant is
  now `unknown` for its principal, and a conditional public grant still
  contradicts, with its condition named. A condition whose fields are withheld
  still counts.
- `google_cloud_run_service_iam_binding`, `google_cloud_run_v2_service_iam_binding`
  and `google_cloud_run_v2_job_iam_binding` are read: a binding grants its role
  to each member.
- The text report marks a conditional grant. `inspect --json` is InspectReport
  1.2, adding `AccessRow.conditional`.
- A mapping entry may read a list of strings (`strings`) and whether a block
  is there (`present`). An access rule names `principals` (a list) or
  `principal`, and its `condition`.

### 2026-11 — a bundle is one container; Cloud Run's own settings read as they say (ADR-0074, ADR-0073 amendments)

- A draft read a bundle's image from a workload's first container and its
  args and env from all of them, so a service with a sidecar was one bundle
  holding both containers. A bundle is now one container: the only one, or
  the one that serves where Cloud Run and Knative say (the one with a port).
  The draft names the others. A Kubernetes pod of several is not drafted.
- A workload entry must name its container list (`container`), and the
  validator refuses one that does not.
- A Cloud Run service with `invoker_iam_disabled = true` is reported open to
  anyone, as an `allUsers` invoker row is, so a connection to it is
  contradicted rather than unknown.
- `INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER` is unknown, not edge: outside
  traffic reaches it only through a load balancer, which cloister does not
  read. The report and the draft say why (`exposure.unsorted`).

### 2026-11 — a checkout supplies the CRDs and entries for kinds cloister does not ship (ADR-0073 amendment)

- `cluster.toml`'s new `[inspect]` table names the checkout's mapping files and
  CRD files (`[[inspect.crds]]`, each with an optional `env` and `replaces`).
  `cloister inspect --crd <file> --mapping <file>` adds files for one run, and
  `--draft` takes them that way. The plan-check Action reads them from
  `cluster.toml`.
- A CRD is projected when `inspect` runs, by the code that projects Knative's
  (moved to `cli/lib/facts/object-spec.mjs`). Its metadata is ObjectMeta as
  Kubernetes 1.37.0 defines it, now vendored and rebuilt in CI.
- A checkout entry says what a kind means. `podTemplate` reads a pod template
  as cloister's Deployment entry does. A checkout mapping holds entries only,
  and may not replace one cloister ships.
- A declaration wins only where it says it does. A row lists in `replaces`
  each kind it replaces: an environment's row over a row for every
  environment, or a row over cloister's projection. An unlisted overlap, a
  listed kind with nothing to replace, and two rows at one level defining one
  kind are each refused. cloister's entries for a replaced kind are checked
  against the replacement. A file a flag adds may only add kinds.
- The report starts with what the checkout checked. `inspect --json` is
  InspectReport 1.1, with `checkout`.
- Each fact holds the entry that read it, and a run's mappings are its own.

### 2026-11 — `cloister inspect` never reads a withheld value as absent (ADR-0073 amendment)

- A list row keeps the names of the fields the document marks sensitive. A
  withheld port is not replaced by the default port, and a port whose name is
  withheld is not given the default protocol. The draft says each was not read.
- A row, or an object in one, marked sensitive whole is withheld at every level
  of a list's path. Markers that are not an object mark the whole resource.
- A name the mapping says where to find, withheld or absent, is no name, rather
  than the Terraform label.
- What an expression names is sorted totally, so a value taken from something
  unclassified is never read as a constant. Resource names are Unicode
  identifiers. A resource type with a space in it is skipped.
- A mapping refuses a key its format does not define, at every level, and two
  lists kept under one key. Mappings and projections are frozen.
- A fact names the provider of the mapping that read it. An entry no loaded
  mapping holds is refused, where it was labeled Cloudflare.
- The vendored Cloudflare projection is provider 5.29.0's, and now says so (it
  said 5.23.0). CI's `facts-checked` job rebuilds every vendored projection from
  the release it records (`task facts:sources:check`), and the facts tests fail
  there, rather than skip, without a source.

### 2026-11 — `cloister inspect` reads Knative Services (ADR-0073 amendment)

- A Knative Service written as `kubernetes_manifest` (`serving.knative.dev/v1
  Service`) is read as a workload placed `knative`, which answers at its own
  cluster name. It is checked against Knative Serving 1.24.0's published CRD,
  projected by `gen/facts-spec.mjs --api`, which now reads a CRD. A CRD cannot
  describe `metadata`, so that part is Kubernetes 1.37.0's ObjectMeta.
- Its port's name is its protocol (`http1`, `h2c`). With no port it is served on
  8080 over `http1`, and the draft says that was assumed.
- Its `networking.knative.dev/visibility` label sorts its exposure: `cluster-local`
  is cluster. With no label the plan does not say, and the draft says so
  instead of choosing.
- A mapping's exposure may read one key of a map it reads, and one of its two
  sort lists may be empty.

### 2026-11 — ley-line-open 0.31.0

- Every LLO channel moves to v0.31.0 (`eb07092a`) in one step (`task llo:bump`):
  - the Cargo pins and both lockfiles;
  - the input in `cluster.toml` and `cluster.lock.toml`;
  - the generator and wasm digests in `schema-bridge.lock.json`;
  - the vendored spec files.
- LLO's spec tree is byte-identical between the two releases. The vendored
  files change only their source line, and the three hand-written copies of
  `confinement/v1` move to 0.31.0 having been re-read against it.
- **The worker and `leyline-runtime` move together.** The host runtime builds
  against `leyline-runtime` 0.31.0, and `runtime install` fetches the 0.31.0
  `leyline-krun-worker`. The worker now holds a lifeline to its host runtime:
  when the host runtime ends, `SIGKILL` included, the worker exits and takes its
  VM with it (ley-line-open-f963e6).
- **Operators: re-run `cloister runtime install` after upgrading.** A run now
  refuses an installed worker that the checkout's `schema-bridge.lock.json`
  does not pin, and names that step: the worker and the host runtime were
  installed together for another release. A worker set explicitly with
  `CLOISTER_KRUN_WORKER` is the operator's, and is not checked. A VM an older
  worker already started can still be running; `cluster up`'s messages and the
  docs say how to find it.
- The generators' output changes one header line, and every generated file is
  regenerated.
- `task llo:bump` asks GitHub's REST API for the release and its assets,
  instead of `gh release view` and `gh release download`, which go through
  GraphQL. It hashes each download itself, and stops if that disagrees with the
  digest the release lists.
- LLO's daemon wire break (`wire_format_major` 3, positional `query` rows) does
  not reach cloister, which does not read daemon query rows.

### 2026-11 — `cloister inspect` reads `kubernetes_manifest` (ADR-0073 amendment)

- A workload written as `kubernetes_manifest` was not read at all. The report
  counted it under "Not read", a connection declared for it was reported
  `unknown`, and one it made that nobody declared could not be seen. A
  Deployment, StatefulSet, DaemonSet, Job, Service or Namespace written that
  way is now read like the provider's typed resource. A test rewrites the
  whole Kubernetes plan as manifests and gets the same report and findings.
- The kinds are mapping entries, checked against Kubernetes' published OpenAPI
  schema (1.37.0), projected by `gen/facts-spec.mjs --api` and reproducible
  byte for byte. A mapping declares the resource under `objects`.
- A kind no entry reads is named on the "Not read" line
  (`kubernetes_manifest networking.k8s.io/v1 Ingress`).
- Nothing is guessed from a manifest's configuration, which is one expression
  for the whole object. Its references are not read as edges. An env value is
  drafted as a constant only when the expression takes from nothing; otherwise
  it is unknown, named with what the expression takes from.
- A sensitivity marker on a parent block now covers everything under it, for
  every mapping. Before, a value two levels under a marked block read as public.

### 2026-11 — a token is minted only for a lease holder, in that holder's name (ADR-0086)

- `POST /oauth/token` requires a lease, always, dev mode included. Its tenant
  doc said it did. The code checked no client and named the cluster as every
  token's subject.
- The token's subject is now the caller's lease fingerprint. The request names
  exactly one scope, the gate checks the lease covers it, and the token carries
  that scope only.
- Refusals are `401 invalid_client`, `503 temporarily_unavailable` when the CA
  bundle is unavailable, and `400 invalid_scope` without exactly one scope.
- Two comments about which key `/.well-known/jwks.json` publishes predated the
  change that makes it ask notme for the signing key, and are corrected.
- The threat model gains §6.6. The token is still a bearer token, because
  notme's delegated signer refuses to bind a key; that is recorded as residual.
- `url` 2.5.9 in both Rust lockfiles, for RUSTSEC-2026-0592.

### 2026-11 — the lock writer's carry rule keeps the records #366 could drop

- #366 said it moved the rule that carries rootfs records across a lock
  regeneration from the microVM driver into `cli/lib/cluster/lockfile.mjs`.
  It also changed the rule's guard. The driver skipped the carry only when the
  regenerated row held its own rootfs rows. #366 skipped it when that row held
  any rootfs record, so a row holding only a flat (pre-cloister-1c4ef5) record
  lost the recorded rootfs rows. Nothing writes such a row today, and no test
  covered it.
- The guard is the driver's again, with one deliberate difference: a record
  the regenerated row holds is never overwritten. The driver's version
  overwrote the new row's flat record with the old row's.
- The test now checks the rule over every combination of records on either
  side and every digest relation, 288 cases, instead of examples. It fails on
  both earlier versions.

### 2026-11 — every lease refusal is recorded (ADR-0085)

- `gateAndVerify`, the one gate every lease-gated route uses, records each
  refusal once, as a structured `lease_gate` event. It carries the JSON-RPC
  code, the reason, the route, the method and the scope asked for. It never
  carries a certificate, signature, nonce, timestamp header, body or
  credential, and the caller's constant-shape response is unchanged.
  Before, a refusal left no trace, so an operator could not see probing,
  expired certificates, scope misses or a CA outage.
- `tenant-dispatch.ts` said lease verification happens before dispatch. The
  threat model (§13.7.1) and the code agree it happens inside the tenant's
  gateway, after dispatch, and the comment now says so. Which bundles a tenant
  binding may name is recorded as open in ADR-0085.
- The threat model gains §6.5, refusals are recorded, with the log-flood
  residual.

### 2026-11 — `artifacts pull` fills the store `cluster up` starts from, operator pins included

- `artifacts pull` chooses its engine by `cluster up`'s rule:
  `CONTAINER_CMD` if set, otherwise the engine `cluster up`'s compose runtime
  drives. It used to try docker, then nerdctl, then podman, while `cluster up`
  tries nerdctl, then podman, then docker. On a machine with docker and
  podman, as GitHub's runners have, it pulled into docker's store while
  `cluster up` started podman's.
- It also pulls each operator image the lock pins in `[[images]]`
  (ADR-0083 §2), by its digest. It used to read only the inputs' pins, so an
  offline `cluster up`, which pulls nothing itself, lacked an operator's
  pinned image.

### 2026-11 — `--locked` runs only what the lock pins (ADR-0083 §5)

- `cluster up --locked` starts only a digest cluster.toml writes or
  cluster.lock.toml pins. Before anything starts, it refuses by name:
  - an image with no digest, such as a local build, which nothing pins;
  - a committed `cluster.compose.yaml` whose images are not what cluster.toml
    and cluster.lock.toml render, which is the lock out of date with the
    declaration.
- `cluster k8s --locked` refuses, before anything is written, a container
  whose image has no digest, or runs a digest other than the lock's pin for
  its bundle. Lowering never overwrites a manifest, so one lowered before its
  image was pinned is caught here.
- The microVM placement already ran only the lock's rootfs, so `--locked`
  changes nothing there.
- `--locked` asks no registry what a tag names today. ADR-0083 §5 is amended
  to drop that clause: Cargo, npm and Nix refuse only a lock that would have
  to change, and a locked run must not depend on the registry's state.
- CI uses it. The kind jobs now run `cluster resolve`, then lower, then
  `cluster k8s --locked`. The compose e2e checks a locked refusal and a locked
  start.
- The digest probe now re-asks the host that challenged after a token
  exchange. A registry that redirects to another host, as registry.k8s.io
  does, would otherwise get the token back without it, because fetch drops
  Authorization on a cross-origin redirect.

### 2026-11 — cloister keeps no Rust; each tree it still has names its exit (ADR-0084)

- ADR-0084 makes no Rust cloister's target. Cloister keeps its own policy,
  authorization, audit and CLI, and none of that needs Rust. Each of the four
  remaining Rust trees names the work that ends it:
  - `rs/crates/cas`: LLO publishes its wasm32 build (ley-line-open#605),
    pinned by digest;
  - `rs/crates/host-runtime`: runs go through LLO's daemon, and LLO gives a
    caller that is not Rust a way to build a run (ley-line-open#606);
  - `tools/harness-sandbox`: LLO's port of its kernel-level confinement
    assertions;
  - `tools/edge-probe`: becomes a script in a pinned image, once a microVM
    boots in CI.
- `lint:rust-exits` holds it:
  - every tracked Rust or Cargo file lies in a listed tree;
  - a new crate is refused, even inside the listed workspace;
  - each entry names its exit;
  - an entry whose tree is gone is refused;
  - the Rust stays under ADR-0084's `rust-budget` of 6,000 lines, against
    5,943 today.

### 2026-11 — dead code removed, with its functionality accounted for

- `src/wire/run-id.ts` is deleted, with its test and the vendored
  `run-id.json` vector. It derived an execution/v1 run ID that cloister never
  computes. LLO's runtime derives it (`leyline-runtime` `authorization.rs`,
  against the same vector), and cloister's `runtime` commands use the ID LLO
  returns.
- `src/wire/confinement-digest.ts` is deleted. Nothing called it, and its
  header claimed lease-verify compares the digest, which it does not. Its
  check moves to the copy cloister keeps: `test/wire/confinement-digest.test.ts`
  now hashes the CLI's `canonicalJson`, the confinement lattice's canonical
  form, with the substrate BLAKE3, and pins LLO's digest. The digest a run is
  held to is still checked by the harness runner before `Sandbox::apply`.
- `rs/crates/host-runtime/src/mediator/` (428 lines) is deleted, along with
  the `leyline-fs` dependency only it used. Nothing constructed it. It was the
  filesystem half of ADR-0049's runtime, from before that runtime moved to
  LLO. ADR-0050 makes per-operation mediation an escalation, which would live
  with LLO's runtime.

### 2026-11 — `cluster up` resolves each compose image when it starts it (ADR-0083 §4)

- `cloister cluster up` (without `--env`) now resolves every image before it
  starts compose, through the engine compose drives:
  - an image written by digest, whether cluster.toml's own or the lock's
    pin, runs as written, and is pulled by that digest when the engine does
    not hold it;
  - any other image the engine holds, a local build or a pulled one, runs by
    its image ID, under a tag made from it (`cloister:sha256-<hex>`), so a
    rebuild while compose starts cannot change what runs. One rule serves
    docker's classic and containerd image stores;
  - an image that names a registry and is missing is pulled with the
    engine's own credentials, then runs by its ID;
  - a bare name the engine does not hold is refused by name, and never
    pulled. Nothing starts.
- The committed compose file runs as it is, plus one override in the run's
  directory that names each image by its content address. The cluster root
  stays the project directory, so relative paths and `.env` are unchanged.
- Each container records what it runs in labels: `cloister.image`,
  `cloister.image.digest` and `cloister.image.by`. There is no state file.
  The next `up` prints each digest that moved, and removes the tag the
  previous local build ran under.
- `CONTAINER_CMD`, which `artifacts pull` reads, names the engine for `up`
  too.
- `task smoke:compose-up-images` runs `cluster up` against docker in CI's
  compose-hold job. It checks:
  - what each container actually runs;
  - that a rebuild is picked up, and its move printed;
  - that an `up` with nothing rebuilt changes nothing;
  - that a bare name is refused and nothing is pulled for it.

### 2026-11 — every placement runs images by digest, resolved for you (ADR-0083 §1–§3)

- A manifest `cluster lower` writes now runs the lock's pins. Before, a
  lowered workload ran the `image` string from `cluster.toml` verbatim, and
  never read the lock. A manifest lowered earlier is left alone, as lowering
  always does. Compose pinned only an image derived from an input, so an
  operator's own `image` ran by its tag.
- One image resolution serves compose and Kubernetes
  (`cli/lib/oci-artifact.mjs`): a digest the declaration writes, then the
  lock's pin, then unpinned. A pinned image is written `name:tag@sha256:…`, so
  the digest runs and the tag stays readable.
- `cluster resolve` pins an operator image that names a registry, through the
  probe inputs already use, into `[[images]]` rows of `cluster.lock.toml`.
  Docker's rules decide what a reference means:
  - an untagged image is `latest`;
  - `docker.io` is asked at `registry-1.docker.io`, a fix inputs share;
  - a bare name such as `cloister:0.1.0` is a local build, and is never
    looked up, since Docker would read it as Docker Hub's `library/cloister`.

  An image the registry does not resolve is refused by name, as an input's is.
- `cluster generate` carries those pins too. It writes the committed compose
  file and runs the drift check, but it read only the input pins, so an
  operator's pinned image was written by its tag. Both render paths now take
  every pin the lock holds as one object, so no list of pin kinds can drop
  one. A test runs `cluster resolve` and then `cluster generate`, as a user
  does.
- A committed compose file or Kubernetes manifest names, in its header, each
  image it does not pin, with the fix. Renders stay deterministic, so
  `cluster:emit:check-drift` holds. Every shipped configuration's images are
  local builds, so their compose files now say so.
- Next (ADR-0083 §4 and §5): a run resolves a local build's digest when it
  starts it, and `--locked` refuses anything the lock does not pin.

### 2026-11 — one credential injection, applied by the vault as declared (ADR-0082)

- Production now does what a service declares. Before, the vault's Durable
  Object:
  - injected whatever headers were stored with the credential, and never read
    the service's declared `injection`;
  - sent every call to the stored upstream URL, dropping the path the caller
    asked for.

  The five credential-isolation/v1 strategies lived only on a path tests used.
- `vault/src/inject.ts` is the only injection. It computes the upstream
  request from the declared strategy and base, the stored secret, and the
  caller's method, parsed path, query and headers. It uses no platform types,
  so the egress boundary ADR-0082 names as its north star can later share it.
  The vault, the in-memory path and nothing else call it. The vault library's
  request builder, its unused handler and the harness's `credentialHeaders`
  are deleted.
- A credential is stored as the secret and the upstream it is for, not as
  ready-made headers. The vault refuses, with the usual constant-shape 404,
  a call whose declared base is not the one the credential was stored for.
  The credentials table is recreated on first use, since nothing in
  production writes credentials yet. The dev seed carries the API key.
- The caller's lease headers no longer reach the upstream. Production
  forwarded `X-Signet-Sig`, `X-Signet-Ts` and `X-Signet-Nonce`. A secret
  holding a CR, LF or NUL is refused when stored and when injected.
- LLO's eight injection vectors run through the Durable Object
  (`test/routes/credential-isolation-conformance.test.ts`, cloister-7c9312).
  The test worker's outbound network echoes requests to the vectors' hosts,
  so each test compares the request that actually reached the upstream.
  Where LLO's vectors and spec text disagree, cloister follows the vectors:
  a `queryParam` collision appends, and a `bodyField` body has sorted keys.
- No test reaches the real network: the test worker answers any other host
  502.

### 2026-11 — core no longer reads the gateway's manifest types or the microVM driver's lock rows (ADR-0081)

- The actor-fingerprint resolver takes the declared fingerprint, which the
  gateway's routes pass it, instead of the whole gateway manifest.
- `src/manifest/vault-proxy-services.ts` is classified as the MCP gateway
  feature. It turns the gateway manifest's `vaultProxyServices` rows into the
  vault proxy's registry, so it is the gateway reading its own declaration.
  The proxy it feeds stays core.
- The lock writer no longer imports the microVM driver. The rule that carries
  a record derived from a pinned image (a rootfs) across a lock regeneration
  is core's: the record follows the image's digest. It moved from the driver
  into `cli/lib/cluster/lockfile.mjs`, rather than behind a hook the driver
  registers, because a writer that never loads the driver would skip a hook
  and silently drop the rows.
- Outward imports went from 10 to 7.
- Core's budget is now a coarse ceiling of 22,000 lines, above core's 21,198,
  instead of core's exact size. Lines are a proxy: the ceiling catches
  something large landing in core and is not managed line by line. What core
  must do is checked by tests of its guarantees and by the import rule
  (ADR-0081 §4, amended).

### 2026-11 — core declares the environment it reads (ADR-0081)

- `src/core-env.ts` declares `CoreEnv`: the configuration core reads, and the
  endpoints it calls, typed by those calls rather than by workerd's binding
  types. The workerd driver's `Env` extends it, and each field's documentation
  moved with it.
- Five core files that only read configuration now take `CoreEnv`: the
  actor fingerprint, the lease gate, the CA bundle source and its notme
  fetcher, and the receipt emitter. The vault's key source reads its two HTTP
  endpoints by that shape too, not as workerd `Fetcher`s. The vault no longer
  casts to reach `VAULT_KEK_TENANT_SCOPED`, which is now declared.
- `src/routes/vault-do-credential-store.ts` is classified as the workerd
  driver. It is how that driver provides core's `CredentialStore` port over
  the vault's Durable Object.
- The layer rail now counts an import of `cloudflare:*` as an import of the
  workerd driver. That makes two imports visible that it had missed: the trust
  store and the vault are Durable Object classes.
- Outward imports went from 14 to 10. The ones left are core hosted as
  Durable Objects, the registry tables, the gateway's manifest types, and the
  lock writer. Core shrank to 21,351 lines, and its budget was lowered to
  match.

### 2026-11 — imports point inward, and core has a budget (ADR-0081 §3, §4)

- `task lint` now refuses an import that points outward:
  - core importing anything but core;
  - a driver importing another driver, or a feature;
  - a feature importing a composition root;
  - runtime code importing tooling, configuration or examples.

  It reads imports with
  TypeScript's own pre-processor for scripts. For Rust it reads `mod`
  declarations and crate paths, and for Cap'n Proto its `import` statements,
  in both cases after comments are removed.
- The 14 outward imports in the tree today are listed by name, and an entry
  that no longer exists is refused, so the list only shrinks. All 14 start in
  core:
  - nine core files are typed against the workerd driver's `Env`;
  - the trust store keeps the OCI registry's tables;
  - two core files read the MCP gateway's manifest types;
  - core's lock writer carries the microVM driver's rootfs rows.
- Core's size is `core-budget` in ADR-0081's frontmatter, and `task lint`
  refuses core larger than that. Core may shrink freely. Growing it raises the
  budget in the same change, with a reason.
- The rail found mistakes in the first map, which ADR-0081's amendment
  corrects:
  - the MCP gateway's backend kinds, manifest and wires had been counted as
    the workerd driver;
  - the module that instantiates the gateway had been counted as a driver;
  - shared logging and script-entry helpers had been counted as features.

  Core is 21,363 lines (40%), not 21,972, and core gains a seventh area,
  support. Drivers are 8,220 lines and features 22,392. No code moved.

### 2026-11 — cloister is a core, drivers and features (ADR-0081)

- ADR-0081 separates cloister into three layers, joined only at composition
  roots:
  - **core**: what every deployment guarantees, in five sentences;
  - **drivers**: one per placement (workerd, compose, microVM, kubernetes);
  - **features**: built on both.

  The gateway is not core. Its isolate hosting is the workerd driver and its
  routes are features. Core is not a place either: on Cloudflare Workers
  there is no host underneath the worker.
- A measured snapshot of cloister's 52,788 lines of runtime code:
  - core is 21,972 lines (42%), and 12,349 of them are written as gateway
    code in `src/`;
  - drivers are 12,577 lines;
  - features are 17,723 lines.
- `lint/layers.mjs` maps every tracked source file to its layer, and
  `task lint:layers` prints the inventory. `task lint` refuses a source file
  with no layer, and a map entry that names no file.
- Still to come:
  - a rail that keeps imports pointing inward;
  - a size budget on core, which can grow only with an amendment;
  - no files moving until each is next changed.

### 2026-11 — every `cluster` subcommand is parsed from its declaration

- One hand parser served every `cluster` subcommand. It accepted each
  subcommand's flags for all of them, and ignored the ones that did not
  apply: `cluster generate --destroy` ran a generate. Each subcommand now
  accepts only its declared flags (ADR-0077 Part 3).
- Defaults are stated once, in the declaration, and help shows them:
  - `--dir` defaults to `.`;
  - `--env` defaults to `local` for `k8s` and `lower`.
- `up -d` is declared as `--detach`'s alias. `up` without `--env` is still
  the compose path.
- `cloister cluster` with no subcommand lists the subcommands. It printed
  `cluster generate`'s help instead.
- The test that the committed CLI reference matches the declaration now
  compares the whole page. It checked only that each command had a section,
  so a stale flag or default passed it and failed only in the gate.

### 2026-11 — `add` and `artifacts pull` are parsed from their declaration

- `cloister artifacts pull --help` listed no option but `--help`. Its
  declaration named none, while the command accepted `--print`, `--yes`
  (`-y`), `--allow-unpinned` and input names. `cloister add` accepted
  `--provides` and `--requires`, which its help did not list.
- Both are now declared in full and parsed from the declaration (ADR-0077
  Part 3), so what help lists is what they accept. `add`'s hand-kept help,
  with its ref forms and examples, moved into the declaration.
- A declaration can now state a command's positional arguments, a flag's short
  alias, and examples. Help and `docs/reference/cli.md` render them.
- Every declared command is held to its declaration through the real entry
  point, except an explicit list of commands that still parse by hand. The
  list can only shrink.
- `lint:doc-invocations` checks short aliases. It parses a documented
  invocation of a command that declares its arguments with that command's own
  parser. A `<placeholder>` in a shell fence is read as a word, not as two
  redirections.
- The CLI reference escapes `|` in its tables. Rows such as
  `--color <auto|always|never>` were split into extra cells.

### 2026-11 — ADR-0079 accepted: microVM runs on signed grants

- ADR-0079 is accepted, with its open questions decided:
  - the sign-only helper holds the issuing key, under a key URL used only for
    execution grants (Q1);
  - every grant is signed, in development too, by a development key the helper
    holds, and cloister never passes `--allow-unverified-evidence` (Q2);
  - one execution daemon serves each distinct workspace, plus one for the runs
    that declare none (Q3).
- Two facts from ley-line-open v0.30.0 correct it:
  - a run's executable is named by the `blake3-256` of its bytes, which the
    host runtime reads from the manifest of the rootfs the lock pins;
  - a workspace is named by its tree root, which moves with every accepted
    proposal. So a daemon's catalog is generated at each start, not from the
    lock alone.
- A daemon serving a workspace needs the tree's root in its catalog before it
  starts, and ley-line-open reports the root only from a running daemon.
  cloister will not start a daemon twice to learn it; ley-line-open#602 asks
  for the root to be reported at start. Until then, a microVM bundle that
  declares a workspace stays refused by name. Signed runs without a workspace
  are built first.
- The helper can sign a grant, but not the DSSE evidence it references:
  ley-line-open's envelope is signed only by an in-process key.
  ley-line-open#603 asks for a way to build it from a signature made outside
  the process. Until then the daemon path is built and tested with a key held
  by the test, and no run takes it.
- **The host runtime builds what a signed run needs** (`issue`, behind
  `llo-execution`), with ley-line-open's own types:
  - the RunSpec;
  - the unsigned RunGrant, and the bytes the helper signs for it;
  - the evidence statement, which binds each evidence role to the run;
  - the catalog entry for the run's executable, read from the rootfs
    manifest.
- Its tests run ley-line-open's own authorization, with the DSSE evidence
  verifier, and its catalog on what the host runtime issues for the emitted
  dolt and orders plans. The request they resolve must equal the one the
  direct path builds, so moving a run to the daemon loses nothing. A key the
  daemon does not trust, evidence bound to another run, and a manifest that
  is not the pinned one are each refused.
- The threat model gains §22, execution grant issuance, before the seam is
  live: what a grant is worth, seven attacks with their defenses and tests,
  and what stays open (ley-line-open#602 and #603, and the daemon's state
  directory).

### 2026-11 — a bundle pinned through a multi-image producer runs like any other

- `runtime import --bundle`, `runtime plan` and `cluster up` accept a bundle
  pinned through a multi-image producer, as both notme bundles are. They read
  its pin from the `[[inputs.<input>.ociBundles]]` row that names it, as
  compose already did, and refused such a bundle before.
  - Its imported rootfs rows are recorded on that row.
  - A lock regeneration carries them while the pin holds. Rows are matched by
    bundle, not by position.
  - Refusals name that row, not `[inputs.<bundle>.oci]`.
- One reading of the lock's image pins (`ociBundleClaims` and `ociPins` in
  `cli/lib/oci-artifact.mjs`) now serves compose, the isolation lint, the
  runtime and `artifacts pull`. Each refuses, by name, two producers naming
  one bundle.
- `artifacts pull` pulls a multi-image producer's other images. It read only
  each input's own `oci`, so notme-proxy's image was never pulled, though
  compose runs it with `pull_policy: never`. Naming an input pulls every
  image it pins.
- The isolation lint says why it could not read a lockfile. It used to report
  every image as underivable without saying why.
- notme-identity's rationale no longer lists this as a need.

### 2026-11 — no exemption is described as an impossibility

- The schema's own description of `executionModeRationale` read "Why this
  bundle cannot be isolated", which every editor shows on hover and every
  generated file repeats. It now reads "What this bundle needs that no guest
  placement gives it yet, and the work that ends that: a bead, an issue or an
  ADR". `executionMode` reads "'process' for a bundle that is not yet a
  guest". The zod, JSON Schema, cluster.toml schema and Go projections are
  regenerated, and the hand-mirrored type matches.
- ADR-0062's remaining lines of the old framing carry inline withdrawal
  notes, and CLAUDE.md records the principle: a placement a bundle cannot use
  yet is an engineering effort, not an impossibility.

### 2026-11 — the host runs the platform; every bundle is a guest

- ADR-0080, with Proxmox VE as prior art. The host runs only the platform: the
  host runtime and ley-line-open's execution daemon, the broker and the signing
  helpers. Every bundle is a guest, the gateway included, as a router VM
  fronts a Proxmox cluster. What Proxmox gives every guest is listed as a
  need cloister owes: volumes that outlive a run, services with no wall-clock
  ceiling, channels between guests, and a socket handed into the guest.
- It amends ADR-0062, withdrawing its one "structural and permanent"
  exemption and the two rejections that rested on it. The gateway is workerd,
  which starts no microVMs, so it can be a guest of one.
- `process` now means a bundle that is not yet a guest. Inv 13 refuses a
  `process` rationale that names no exit (a bead, an issue in a named
  repository, or an ADR), or that opens with a retired label: STRUCTURAL,
  PERMANENT, CONTINGENT or UNDECIDED. The four rationales now say what each
  bundle needs to run as a guest.

### 2026-11 — every isolation exemption says what blocks it now

- Two exemptions cited `krunvm.rs:769` as their structural blocker long after
  #262 deleted it and replaced it with ley-line-open's execution API, which
  carries socket channels. Inv 15 (`lint/bundle-isolation.mjs`) now refuses
  a bundle description or rationale that cites a file this repository does
  not have, or a line past its end; another repository's file is cited
  `<repo>:<path>`.
- The four `process` exemptions are rewritten as CONTINGENT, each naming the
  engineering that retires it:
  - the gateway: its record said permanent, on the grounds that a hypervisor
    cannot run inside its own guest. Those are two hypervisors. The gateway
    is the V8-isolate one, a microVM's is libkrun, and workerd in a microVM
    keeps its isolates;
  - notme-identity: more than the missing entryPoint it named, which is now
    known;
  - notme-proxy: it already listens on TCP, which is how the microVM tier
    presents a channel;
  - rosary: it spawns agents, which becomes a request to cloister, and its
    transport listens only on a Unix socket (ley-line-open#601).
- `lint/lib/tracked-files.mjs` is the one `git ls-files` helper the
  conflict-marker rail and Inv 15 share.

### 2026-11 — a bundle declares its needs once, and every placement provides them

- mache was counted as cloister's one isolated bundle, and it could not run as
  one. It said `executionMode = "microvm"` with its listener and its
  `/workspace` path declared as `confinement` grants. The microVM tier applies
  neither, so the host runtime refused its plan at launch, and no gate said so
  earlier: no CI job launches a microVM.
- `cluster.toml` now refuses a bundle placed `microvm` that declares a
  confinement grant (`fs.allow`, `network.allowHosts`, `port`,
  `credentialSource`), naming each and what to declare instead. Which grants a
  facet declares is defined once (`cli/lib/cluster/confinement.mjs`), read by
  the round trip too, and held by a test to the generated schema.
- `cloister-host-runtime validate` now refuses the plans `run` refuses. It
  used to answer "valid" for a microvm plan with a raw listener. One check
  (`Confinement::check_microvm_grants`) serves both, and the launch path.
- ADR-0078: a bundle declares what it needs once, not one tier's grants, and
  every placement gives it each need or refuses by name. Nothing starts a
  bundle without a need it declared, and no need is deleted to fit a tier.
- The workspace is the first such need: `workspace = "read" | "write"` under
  `[bundles.external]`, given at `/work`. Compose bind-mounts
  `${CLOISTER_WORKSPACE:-.}` there; the dev launcher maps `/work` to the
  workspace on the host. A microvm plan carries it as `workspaceAccess`, and
  the host runtime refuses that plan by name until it can give a guest a
  workspace (`cloister-dc4a53`), rather than dropping it as it did.
- mache stays a `microvm` bundle. Its listener is a `[[bundles.ports]]` entry,
  lowered to a `bind` grant on guest port 7532, and it declares its workspace.
  Its compose service now mounts the workspace, which it never had: its
  `--path /workspace` pointed at an empty path in the container.
- The external facet is no longer rebuilt from a hand list of fields
  (`cloister-8ae1f2`): the fields the operator wrote pass through, the schema
  gives the rest their defaults, and a wrong type is refused instead of
  becoming a default. The round trip drops any field left at its default by
  one rule, not a list.
- Filed ley-line-open#600: a service run in a microVM has nowhere to keep state
  across runs, which the identity authority and the gateway both need.

### 2026-11 — the docs are held to the CLI

- `lint:doc-invocations` (in `task lint`) reads every shell fence in the
  docs, ADRs, the CHANGELOG and dated plans excepted, and holds each
  `cloister …` and `task …` line to `cli/surface.mjs` and to Task's own task
  list. It is mache's doc-vs-CLI gate. 128 documented invocations hold.
- It found `cloister runtime import`'s flags declared as `"--layout <dir>"`
  rather than `--layout` with a `value`, which no parser could match; fixed,
  with a test that every declared flag is a bare `--name`.
- `cli/lib/flags.mjs` reads a declared `--` as the end of options and returns
  what follows as `passthrough`.

### 2026-11 — every vendored LLO file is the pinned release's, and CI checks it

- Two vendored copies of ley-line-open spec files were behind the v0.30.0
  cloister pins: the confinement/v1 schema (v0.21.1's, without `guestPort`,
  which cloister's own `runtime plan` emits) and the execution/v1 vectors
  (v0.29.0's, rootfs manifest v1 only). Nothing re-vendored them on a bump,
  and the check that compared them by tag ran only beside an LLO checkout,
  which CI never has. Both are now v0.30.0's; cloister's tests pass against
  them unchanged.
- `gen/vendor-llo-spec.mjs` is the one way to vendor an LLO spec file: from
  git at the pinned commit, checked against LLO's own `VECTORS.sha256`, into
  a directory whose generated `VECTORS.sha256` is headed by the release.
  `task llo:bump` runs it; `task llo:vendor:check` compares; each fixture
  directory is a `lint:upstream-pins` channel.
- The new CI job `llo-checked` clones LLO at the pinned tag and runs the
  vendor check, `lint:spec-citation` and `lint:sibling-bead-refs` with
  `CLOISTER_LLO_REQUIRED=1`, under which a missing checkout fails instead of
  skipping. The harness confinement test reads the vendored schema and no
  longer skips.

### 2026-11 — the CLI's outputs are declared (ADR-0077)

- `manifest/cli.capnp` declares the CLI's JSON outputs; schema-bridge
  generates `src/generated/cli.zod.ts` and the published
  `schema/cli.schema.json` (`task cli:schema`, gated by `cli:schema:check`).
- Every output carries `formatVersion` ("MAJOR.MINOR", after Terraform's
  `format_version`). `schema/cli-formats.lock.json` records each version with
  its shape; `node gen/cli-schema.mjs --bump <Output>` decides the bump from
  the change (minor for an addition, major otherwise), and the gate fails a
  shape that changed without one.
- The CLI parses each output with its generated schema before printing it,
  and refuses one that differs. First: `cluster graph --json`, at 1.0. A
  `minStrength` of no minimum now reads `none` rather than an empty string.
- `--help` always answers, from the declaration, before any command code
  (`cli/help.mjs`).
- `cluster graph` is the first command whose flags are parsed from its
  declaration in `cli/surface.mjs` (`cli/lib/flags.mjs`). It now refuses a
  flag it does not declare (`cluster graph --destroy` used to be accepted and
  ignored), a flag given twice, and a switch given a value. A declared
  default is shown in help from the same entry.
- `inspect --json` is declared too (`InspectReport`, 1.0), as a projection
  chosen field by field (`cli/lib/facts/report-json.mjs`) rather than the
  internal report: nothing from a provider's document passes through
  unchosen. Each finding is `{kind, subject, basis}`, with one variant in each
  union, so its shape no longer depends on which keys happen to be present.
  With no Terraform document, `document.kind` is `""`.

### 2026-11 — cloister is one file

- `task bundle` builds the cloister CLI as `dist/cloister.mjs`, one file that
  needs only Node 22. It replaces the plan-only `dist/cloister-plan.mjs`
  before either was released, so there is one thing to download, not a
  checker beside a CLI.
- It runs the commands `cli/surface.mjs` marks `standalone` (`inspect`,
  `cluster graph`, `cluster lower`, `cluster k8s`): each is run from an empty
  directory by `gen/test/bundle.test.mjs` and must match the CLI's output and
  files exactly. Every other command refuses by name, and answers `--help`
  from its declaration rather than its own code.
- Releases are `cli/v*` tags (`release-cli.yml`); `actions/plan-check` is
  pinned to one and runs `cloister.mjs inspect`.

### 2026-11 — the plan checker in CI

- `cloister inspect --fail-on undeclared,contradicted,unknown` exits 3 when a
  finding of a named kind is reported. A finding never changed the exit code
  before, so a CI check could only grep the text. It refuses to run without a
  cluster.toml, where it would pass having checked nothing.
- `actions/plan-check` runs the check in a GitHub workflow. The result is the
  job's status and summary; it comments on nothing. CI runs it on a plan that
  matches its file and one that does not.
- A `plan-checker/v*` tag publishes `cloister-plan.mjs` and its sha256 as a
  release (`release-plan-checker.yml`), after testing the bundle. Nothing is
  published until a tag is pushed.
- The bundle test runs every sample plan through the bundle and through
  `cloister inspect`, report and draft, and requires identical output.

### 2026-11 — cloister's wire codecs run LLO's own test vectors

- ley-line-open owns the ToolCall / ToolResult / Manifest wire
  (`leyline-net/v1`) and pins twelve vectors in two byte forms, saying
  decoders must accept both. cloister's cross-check loaded only one form.
  Run against both, its decoders refused a Manifest with sequence 0 and a
  ToolCall with no arguments in canonical form (the form rosary writes).
  Both now read an absent field as its default, and the encoder writes an
  empty `argumentsJson` as LLO does.
- The vectors are vendored, digest-checked, into
  `test/wire/fixtures/llo-net-vectors.json` and run by
  `test/wire/llo-net-vectors.test.ts`. `task llo:bump` re-vendors them, and
  `lint:upstream-pins` counts their version as a channel, so a bump cannot
  leave them behind.

### 2026-11 — the plan checker is one file

- `task plan:bundle` builds `cloister inspect` as `dist/cloister-plan.mjs`:
  one file that needs only Node 22. No checkout, no Rust, no Cap'n Proto, no
  Task. [docs/plan-checker.md](docs/plan-checker.md) is a guide to that one
  job, with a sample plan to try.
- What made one file possible, each kept by a test:
  - every "was I started as a script" check goes through
    `cli/lib/started-as-script.mjs`. Thirteen modules compared
    `process.argv[1]` with their own path, which is true for all of them once
    bundled, so a bundle ran every module's `main`;
  - mappings, specs and the published `cluster.toml` schema are JSON imports,
    not files read from beside the module;
  - the generated cluster schema loads through
    `cli/lib/cluster/cluster-schema.mjs`, which a bundle imports directly
    instead of through tsx.
- `gen/test/bundle-plan.test.mjs` builds the file, runs it from an empty
  directory, drafts a `cluster.toml` from the sample, checks the plan against
  it, and flags a call the file does not declare.
- esbuild is now a dev dependency, pinned to 0.28.1, the version tsx and
  wrangler already use. The lockfile had two versions resolved; vite moves
  from 0.28.2 to 0.28.1 with it.
- Not published anywhere yet.

### 2026-11 — cloister can read what rosary sends

- **Fixed:** `decodeToolResult` refused every result rosary returns. rosary
  writes canonical capnp, which drops an all-zero data section
  (`isError = false`, and the tag of a `text` content item). The decoder now
  reads a missing section, or a null pointer, as its default, as the capnp
  spec requires. Found by sending a cloister-encoded tool call through
  notme-proxy into rosary, both built from source; their real reply bytes are
  now a test fixture.
- ADR-0076 (Proposed) records why the companion does not start under compose,
  and what it would take: the socket bridge should start without a bridge
  credential, and the credential itself is notme's to settle.

### 2026-11 — joining a network namespace is declared

- `[[bundles.placements]]` gains `sharesNetworkOf`: the bundle whose network
  namespace this one's container joins under compose, so the two share
  `127.0.0.1`. It replaces a test in the emitter for a bundle named `mache`.
- This repository's mache declares `sharesNetworkOf = "cloister-router"`. The
  compose file it yields is unchanged.
- A cluster with no placement row anywhere is emitted as before, mache
  included. Once a cluster declares placements, a bundle named mache has a
  network of its own unless it says otherwise.
- A new rail holds the declaration to the gateway's image: a compose bundle
  whose `httpPort` is one `config.capnp` dials at loopback must join the
  gateway's namespace.
- Not settled, and written down in ADR-0075 §8: how the gateway reaches
  rosary, the companion and the identity service under compose.

### 2026-11 — a connection between two compose bundles is lowered

- A `[[connections]]` row with a target for env `compose` between two
  compose bundles gets a network of its two ends, and an env row bound to it
  is set to its address. It can ask for a `minStrength`, held to what that
  edge delivers. `cluster graph` reports it like a wire over HTTP.
- Refused by name: such a connection for any other env, one with an end
  compose does not run, and one to a bundle with no name of its own on a
  network.
- **Fixed:** an env row that takes its value from a secret, or from a
  connection, was written into the compose file as an empty value. A
  connection row is now the address. A secret row is refused, because compose
  has no secret store cloister writes to.
- The gateway's own edges are still `[[wires]]`.

### 2026-11 — `compose` is a placement kind

- A bundle is placed `compose` in an env like any other placement:
  `[[bundles.placements]] env = "compose", kind = "compose"`. The compose
  file runs the external bundles placed `compose` for env `compose` and no
  others, and its header names each one it does not run and why.
- An external bundle with no placement rows that is not a microvm is placed
  `compose` implicitly, as a microvm bundle with no rows is placed `microvm`.
- **Compatibility:** a cluster in which no bundle declares any placement row
  is emitted as before, with every external bundle run. The first placement
  row anywhere ends that. From then on a microvm bundle is a compose service
  only if it has a `compose` row, and a wire to one that does not is refused,
  naming the row to add.
- In this repository mache now says both: `microvm` for `local`, `compose`
  for `compose`.
- Several refusal messages changed wording.
- `cluster up` and `runtime plan` name a compose bundle as one when they skip
  or refuse it.

### 2026-11 — compose publishes a port only when it is declared `edge`

- **Changed:** `emit-compose` no longer publishes a bundle's `httpPort` on
  its own. A port reaches the host only if a `[[bundles.ports]]` row declares
  it `expose = "edge"`, the rule every other placement already follows
  (ADR-0069 §2). The compose file carries a comment on each service whose
  `httpPort` is not published, naming the row that would publish it.
- To keep a port on the host, declare it:

  ```toml
  [[bundles.ports]]
  name = "mcp"
  port = 8787
  appProtocol = "art.http"
  expose = "edge"
  ```

  The gateway's 8787 is declared this way in this repository's `cluster.toml`
  and in every recipe. The identity service's 8788 is not, and is no longer
  published.
- A port may now be declared on any external bundle. It was refused on a
  `process` bundle with no placement. A connection to or from such a bundle
  is still refused.
- `task smoke:compose-hold` adds a target with no `edge` port: its caller gets
  a page, and the host cannot reach it.

### 2026-11 — a wire over HTTP is held under compose, and ports publish on loopback

- **Changed:** every published port is now on `127.0.0.1`. It was on every
  interface. A cluster that should be reachable from other machines needs a
  compose overlay that says so.
- **Changed:** no container is on compose's shared `default` network. Each
  wire carried over HTTP is a network of its two ends, and a service on no
  such wire has a network to itself. A bundle that reached another over HTTP
  with no wire between them no longer can.
- `cloister cluster graph` reports such a wire as `capability`, and as `none`
  when a container shares the network namespace of one of its ends. Both HTTP
  wires in this repository's own cluster are `none` for that reason: mache
  runs in the gateway's namespace (ADR-0075 §6).
- `cloister init --port` now fails if the compose file publishes nothing it
  can move. After the port format changed it would have replaced nothing and
  reported success.
- `task smoke:compose-hold` adds an HTTP target and tries it from every
  container by name, by address, and through the host.

### 2026-11 — one tenant's instance cannot open another's socket

- A `perTenant` bundle's instances each bind in a directory of the tenant's
  own, mounted into that instance and the bundles whose wire reaches that
  tenant. `cluster graph` reports such a wire as `capability`.
- **Moved:** `TENANT_SOCKET`, and the address a wire to one tenant hands its
  source, are now `<dir>/<tenant>/<file>`. They were `<dir>/<stem>.<tenant><ext>`
  in a directory every instance shared. An instance that binds
  `TENANT_SOCKET` needs no change.
- A tenant name that cannot be a directory name is refused.
- `task smoke:compose-hold` now starts two tenants and has each try the
  other's socket.

### 2026-11 — a wire to a socket is held under compose

- `emit-compose` gives each socket directory its own volume and mounts it
  only into the bundles that bind there or have a wire to one that does. A
  bundle with no socket and no such wire mounts none. The one `cloister-uds`
  volume in every container is gone; volumes are named for their directory.
- `cloister cluster graph` reports a wire as `capability` when only the
  target and its declared callers hold the directory, and otherwise `none`
  with the bundle that can also open the socket named.
- **Moved:** rosary binds `/run/cloister-uds/rosary/rosary.sock`, and the
  companion's dial of it is declared as a wire (`notme-proxy → rosary`). In
  `recipes/multi-tenant-smoke` each tenant has a directory of its own, so one
  tenant can no longer open the other's socket.
- A cluster that keeps every socket in one directory still works, and is told
  per wire who else can open it. A socket path that is relative, directly
  under `/`, or in a directory compose's mount syntax would misread is now
  refused.
- `task smoke:compose-hold`, a new CI job, starts an emitted cluster and has
  every bundle try every wired socket (ADR-0075 §5).

### 2026-11 — the architecture document says one thing

- `docs/ARCHITECTURE.md` opens with the one idea (declare which part may
  reach which; the place each part runs enforces it, at a stated strength),
  a table of what holds an edge in each placement, and a list of where the
  code is not yet one thing.

### 2026-11 — an address kept in a secret can be declared

- An env row may set `secret` and `connection` together: the value comes
  from the secret, and the secret holds that connection's address. This is
  how a database URL, which carries a password, becomes an edge of the graph.
- Nothing is written as the address and no secret is ever read. `cluster k8s`
  and `inspect` report the edge as declared, not observed; the finding stays
  `unknown`.
- The edge is enforced the same as any other: the policy comes from the
  connection.

### 2026-11 — who may call a service is compared with the declared connections

- `inspect --env` holds each declared connection beside the plan's access
  rows. A row that grants the caller's own service account is `evidenced`; a
  public row is `contradicted`; a row for a workload that declares no
  connection is `undeclared`; no row is `unknown`.
- A caller is matched by the service account the plan says it runs as, never
  by a similar name.
- An evidenced grant does not raise an edge's strength. A plan shows who is
  granted, not that nobody else is.

### 2026-11 — an https address to a Knative bundle is no longer "the wrong port"

- `cluster k8s` accepts a manifest that dials a knative-placed bundle as
  `https://<name>.<namespace>.svc` (or `wss://`). A Knative Service answers
  on 443 where the cluster's Knative has internal encryption turned on, so
  the address names the same connection. The command says that it depends on
  that setting, which no manifest shows.
- Port 443 with no scheme, https on another port, and https to a plain
  Kubernetes bundle are still held to the declared port.

### 2026-11 — a bundle may be called something else where it is deployed

- `[[bundles.placements]]` rows take a `name`: what the bundle is called in
  that environment's plan or manifest. `inspect --env <name>` matches a
  rendered resource to the bundle by it, so a service that is `orders`
  locally and `orders-api-prod` in the cloud is compared as one thing.
- Nothing is matched by likeness. Two bundles that would share a name in one
  environment are refused, and without `--env` the report says the names
  were not applied.
- The schema's description of a placement's `manifest` no longer says it is
  required.

### 2026-11 — a connection's address reaches a microVM

- An env row bound to a connection is lowered for a microVM placement: the
  launch plan sets it to `<scheme>://127.0.0.1:<guestPort>` plus the row's
  path. That is the address a dial grant presents in the guest
  (confinement/v1 §6). The port comes from the same pass that builds the
  grant, so the two cannot disagree.
- A protocol with no URL form is refused, and the refusal says where the
  channel is presented. A row bound to a secret is still refused for a
  microVM: a launch plan carries no secret.

### 2026-11 — Kubernetes resources declared in Terraform are read

- `cloister inspect --terraform` reads Deployments, StatefulSets, DaemonSets,
  Jobs, Services and Namespaces declared with the Kubernetes provider. It is
  a mapping file (`cli/lib/facts/mappings/kubernetes.json`): no code names
  the provider.
- The reader gained three things any mapping can use: a scalar inside a
  single nested block (`metadata.name`), an address built from what a
  resource reads (a cluster DNS name), and a resource that stands for
  another (a Service, for the workload its selector matches). A Service that
  matches no workload, or two, stands for neither.
- A mapping entry may be `like` another, with its differences laid over.
  The Kubernetes mapping writes the pod template once; the other workload
  types refer to it, and a test runs every one of them.
- A literal env value that is the address of a workload is drafted as a
  binding to its connection, with the path after it.
- A `kubernetes` or `knative` placement row may omit `manifest`: the
  placement is then described by a plan. `cluster lower` and `cluster k8s`
  refuse such a row by name, and `cluster graph` shows its edges as `none`.

### 2026-11 — an upstream's own error text reaches the caller

- When a proxied tool fails with a plain-text message, the caller now gets
  that message (up to 2000 characters). It used to get `tool <name> failed`,
  which hid remedies the upstream had written out. The `leylineNet` backend
  already passed the text through.

### 2026-11 — one graph: wires and connections together, each with what holds it

- `cloister cluster graph --env <name>` prints every declared edge: each
  `[[connections]]` row with a target in the environment, and each `[[wires]]`
  row. For each it says what carries it, its strength, and the mechanism in a
  sentence. An edge nothing enforces is shown as `none`, with the reason
  (ADR-0075).
- A wire under `cluster up` is `none`: compose gives every container the one
  socket volume. That was true before and is now stated. A test ties the
  statement to the compose emitter.

### 2026-11 — every diagram is parsed, and the gate covers every job

- `mermaid:lint` runs mermaid's own parser over every diagram in every
  tracked markdown file (34 in 17 files). It was a hand check of two named
  files. `mermaid` and `jsdom` are pinned dev dependencies.
- `ci-ok` needs every CI job and is the one check to require. A push to
  `main` no longer cancels the run before it.
- The full-stack smoke's binaries are checked against pinned digests: the
  engine through `schema-bridge.lock.json`, mache (v0.22.0) in the workflow.
  The smoke starts mache with `--path`. A mache newer than v0.19.0 needs a
  project pinned when the client declares no roots: cloister passes on only
  the roots a client declared on `initialize`, and mache now treats an empty
  answer as an error.
- `task test:lint-scripts` is now `task test:node`.
- `dev/lowered-kind.sh drafted` runs the whole path on a real cluster: a
  rendered Terraform plan is drafted into `cluster.toml`, lowered unedited,
  applied to kind, and the graph is observed. It runs in the `lowered-kind`
  CI job.
- `docs/ARCHITECTURE.md` covers describing and checking a system, and was
  corrected where it had drifted.

### 2026-11 — the Knative lowering is applied to a real cluster in CI

- **`task smoke:lowered-knative`**, and a CI job of the same name, installs
  Knative Serving and Kourier on a kind cluster (pinned by release and by
  digest), lowers `test/e2e/lowered-knative/cluster.toml`, applies it, and
  observes: the Knative Service has no route from outside; a kubernetes pod
  gets an HTTP answer from it through Knative's ingress; its own pod reaches a
  kubernetes Service; and an undeclared pod is refused there.
- `dev/lowered-kind.sh` takes the scenario as its argument (`kubernetes` or
  `knative`).
- **`cluster k8s` writes a directory for a knative bundle too**: its manifest,
  copied unchanged, and the Namespace its Service names when the manifest does
  not declare it. Before, every bundle had a directory to `kubectl apply`
  except the knative ones, and nothing created their namespace. No
  NetworkPolicy is written for one. The printed apply lines now name each
  directory's namespace.

### 2026-11 — `expose` per placement

- **A placement row may set a port's `expose` for that placement only**
  (`[[bundles.placements.ports]]` gains `expose`; `port` is now optional).
  A service that is public in production can be declared internal on a local
  cluster. A row may not open a port the bundle keeps to itself.
- **`inspect --draft --local <env>` writes that row** when the plan says a
  service can be reached from outside. Without it, such a draft could not be
  lowered: Cloud Run's default `ingress` admits outside traffic, the draft
  says `edge`, and `cluster k8s` does not publish an edge port on Kubernetes.
- `inspect --env <name>` compares the plan with the port as that
  environment's placement declares it.

### 2026-11 — `inspect` compares a port's `expose` with the plan

- **`expose` is checked against what the plan says about reaching a workload
  from outside.** For Cloud Run that is `ingress`. Each exposed port of a
  bundle is `evidenced`, `unknown` (the plan does not state the setting, or
  states a value the mapping does not sort), or **`contradicted`**: the two
  disagree. A port declared `expose = "cluster"` on a service whose `ingress`
  admits outside traffic is the case this exists for.
- **A draft takes `expose` from the plan.** A service that can be reached from
  outside is drafted `expose = "edge"`, and the draft says so. When the plan
  does not say, it is drafted `cluster` and flagged to check.
- A provider mapping names the setting and sorts its values
  (`report.bundle.exposure`). The comparison names no provider.

### 2026-11 — lowered manifests are applied to a real cluster in CI

- **`task smoke:lowered-kind`**, and a CI job of the same name, lowers
  `test/e2e/lowered-kind/cluster.toml`, applies the result to a kind cluster,
  and observes three things: a declared caller reaches the server at the
  address lowering wrote, a declared Job runs to completion, and an undeclared
  pod is refused. The refusal is the point: it is the first time strength
  `policy` is seen and not asserted. The job fails if the cluster does not
  enforce NetworkPolicy.

### 2026-11 — a port is listened on and dialled; Knative lowering

- **`[[bundles.placements.ports]]`** sets the number a port is DIALLED on in
  one placement, when it is not the number the workload listens on. A Knative
  Service is dialled on 80 whatever its container binds. A port with no row is
  dialled on its own number, so existing files are unchanged. Forwarded
  placements only.
- **`cluster lower` writes a Knative Service** for a bundle placed `knative`,
  from the same bundle a Kubernetes manifest is written from. On Kubernetes a
  dialled port becomes the Service `port` and the bundle's port the
  `targetPort`.
- **`inspect --draft --local <env> --local-kind knative`** places services on
  Knative with the dialled port set. A job stays a Kubernetes Job.
- **`expose` is held to Knative's route visibility.** A knative bundle whose
  port is `expose = "cluster"` must carry
  `networking.knative.dev/visibility: cluster-local`; one that is
  `expose = "edge"` must not. `cluster lower` writes the label. **This is a
  new failure for an existing Knative manifest that lacks the label**: without
  it the Service has a route from outside the cluster. `expose = "edge"` on a
  knative bundle was refused and is now checked.
- **Edges between `kubernetes` and `knative` are lowered.** They were refused.
  A Knative caller is admitted by the Kubernetes target's NetworkPolicy
  (strength `policy`); a Kubernetes caller reaches a Knative target that has
  none (strength `none`). So a plan with services and a job lowers whole to
  Knative.
- **`cluster lower` is all-or-nothing.** If one bundle cannot be lowered, no
  manifest is written.
- `cluster k8s` on a Knative bundle whose port is not dialled on 80 now says
  which row to add.

### 2026-11 — one description, lowered to each placement

- **`cluster.toml` carries what a workload is started with.** An env row takes
  its value from exactly one of `value` (a literal), `connection` (the address
  of one of the bundle's connections, with an optional `path`) or `secret` (a
  reference, with an optional `secretKey`). `[bundles.external] runs` is
  `service` or `job`. All appended fields; existing files are unchanged.
- **`cloister cluster lower --env <name>`** writes each kubernetes-placed
  bundle's manifest from `cluster.toml`: a Deployment and a Service, or a Job.
  A `connection` row is set to that connection's address in this placement. A
  `secret` row becomes a `secretKeyRef`. It reads nothing but `cluster.toml`,
  never overwrites a manifest, and applies nothing.
- **`inspect --draft` fills the bundle from a plan**, and `--local <env>` adds
  a kubernetes placement for a second environment. A value taken from a
  variable is not drafted and is named at the top.
- **Env is read from the plan's configuration.** A provider may mark a whole
  env block sensitive because one variable is, which withheld every row. The
  configuration still tells a constant from an address from a variable.
- **`cluster k8s` accepts a bundle with no exposed port and no Service.**
- **`runtime plan` refuses a `connection` or `secret` env row by name.** The
  microVM lowering of a binding is not built.

### 2026-11 — `inspect --draft` writes a first cluster.toml from a plan

- **`cloister inspect --terraform <file> --draft --env <name>`** prints a
  `cluster.toml`: one bundle per workload (name, image, ports, placement) and
  one connection per edge the plan implies. It is printed, never written, and
  an existing `cluster.toml` is not read.
- **The draft says what it could not see**, at the top: an env block marked
  sensitive, a port that was assumed from the provider's default, an edge
  whose target is not a workload, a resource type no mapping reads.
- **Any forwarded placement may be a connection end** (ADR-0074 §6), with
  strength `none` unless an emitter enforces it. Before, a bundle placed
  `cloudRun` could not be one, so a Cloud Run deployment could not be
  declared. A `minStrength` above what the two ends provide still fails the
  build.
- **A provider mapping declares how its workloads become bundles**
  (`report.bundle`: placement kind, image, ports, and which `appProtocol` each
  wire maps to). The draft names no provider.

### 2026-11 — `inspect` compares a hand-written cluster.toml with the graph a plan implies

- **Declared connections are checked.** With a `cluster.toml`, each declared
  connection is `evidenced` (its source is started with something that names
  its target) or `unknown`. An edge the plan implies from a declared bundle,
  with no connection for it, is `undeclared`.
- **Services nobody added are listed.** Workloads in the inputs that
  `cluster.toml` has no bundle for.
- **A bundle and a resource are the same thing when they have the same name**,
  exactly. Nothing else joins them.
- **`--env <name>`** narrows the comparison to one environment's targets.
- ADR-0074 (Proposed) says where this is going: the graph is derived from
  rendered output, and `cluster.toml` holds intent.

### 2026-11 — `inspect --terraform` reads what a Cloud Run container is started with, and what it dials

- **Nested blocks are read.** A Cloud Run service's or job's containers, env,
  args, command and ports sit in nested blocks. A mapping's `lists` path may
  now walk through blocks and through lists of lists. The spec projection
  includes a block only where a mapped path goes through it.
- **The report shows what each service or job dials.** In a state document, a
  string that holds another service's address. In a plan, where the address is
  unknown until apply, what the configuration says the value is taken from,
  named by env var: `dials: reconciler (Cloud Run services; referenced by
  configuration in env RECONCILER_URL)`.
- **Sensitive values are not read, and the report says when a list was
  withheld.** Terraform marks a whole env set sensitive when one value is.
  The edge is still found from the configuration.
- **Tested on a document the real tool wrote.**
  `test/fixtures/terraform/google-plan.show.json` is `tofu plan` and `tofu
  show -json` output for `google-plan.tf`, produced offline and trimmed.
- ADR-0073 §3 describes it.

### 2026-11 — cluster.toml has a published JSON Schema

- **The schema.** `schema/cluster.toml.schema.json`, generated from
  `manifest/cluster.capnp` by LLO's schema-bridge (its JSON Schema output, now
  pinned beside the zod and Go ones) and then reshaped for TOML. An editor can complete and check a `cluster.toml` with it, and
  another tool can read one without copying the parser. See
  `docs/reference/cluster-toml-schema.md`.
- **Fields have descriptions.** `cluster.capnp` now carries a one-line
  `$Traits.doc("...")` on the structs and fields an operator writes most (88
  of them). LLO's generator turns each into a `description` in the schema,
  which an editor shows on hover, and into a doc comment in `cluster.zod.ts`
  and `pkg/cluster/cluster.go`. LLO's annotation file is vendored unchanged at
  `manifest/_traits.capnp`.
- **It is written the way an operator writes TOML.** A union is `kind =
  "external"` beside a `[bundles.external]` table, and inputs are keyed by
  name.
- **The parser now refuses any key the schema does not define.** Several
  tables were rebuilt field by field, so a typo'd key in `[gateway.policy]`, a
  vault proxy service, a skill, an edge, or under `[bundles.confinement.*]`
  parsed clean and was dropped. Each is now an error that names the key. This
  can refuse a file that was accepted before.
- **Kept in step.** `task cluster:jsonschema` and `task cluster:toml:schema`
  regenerate it, and each has a drift check in `task lint`. A test holds every
  `cluster.toml` in the tree, and everything the writer emits, to it.
- The repo's JSON Schema validator read a schema-valued
  `additionalProperties` as "anything goes". It now applies it, and it reads a
  boolean as a schema.
- **Checked against Ajv and taplo.** Both accept every `cluster.toml` in the
  tree. A typo'd key is named by taplo, which is why a union's tables sit on
  the struct and not inside `oneOf` branches.
- **`cluster k8s` reads manifests as they are exported.** A `kubectl get -o
  yaml` List is unwrapped, and one file holding several Knative Services can be
  shared by the bundles in it: each takes the Service with its name. Found by
  running the upstream Knative samples through it.

### 2026-11 — Platform admission is answered by LLO, not mirrored (`cloister-b94b14`)

- **New host-runtime verb.** `cloister-host-runtime platform-admits --platform <p> <candidate>...`
  prints which candidates LLO's `Platform::admits` admits, and which overlap
  (either admits the other).
- **The JS mirror is gone.** `platformAdmits` and `platformsOverlap` are deleted
  from `cli/lib/runtime/platform.mjs`; `selectRootfs` and `recordRootfs` take an
  `admits` function, which the commands wire to the verb.
- **Needs a current runtime.** An installed runtime that predates the verb is
  refused with `Run: cloister runtime install`.
- **A rail keeps it out.** A test fails if any file under `cli/` defines or calls
  a platform-admission function.

### 2026-11 — quinn-udp 0.5.16 (`cloister-a0a6c0`)

- RUSTSEC-2026-0538 (a receive loop can spin after a truncated datagram) is
  fixed in quinn-udp 0.5.16. It reaches the host runtime through LLO's
  runtime and its sigstore dependencies. Both lockfiles move to 0.5.16;
  nothing else changes, and `ureq` stays at 3.3.0.

### 2026-11 — `cluster k8s` holds a manifest's addresses to the declared connections (#311)

- **What is read.** The strings a container actually starts with: its
  environment, `args` and `command`, for `kubernetes` and `knative` placements.
- **The environment is resolved, not just scanned.** `envFrom`, then `env`
  with later entries overriding earlier ones, `valueFrom` keys of ConfigMaps
  and Secrets in the manifest, and variable references expanded. Only the
  value that wins counts. A reference to a ConfigMap or Secret outside the
  manifest is reported as unread.
- **Addresses, not URLs.** A URL, a bare `host:port` and a DSN all name a
  host. The cluster DNS name of a placed bundle's Service is recognised
  anywhere; a short name only in host position.
- **Refused by name.** An address naming another bundle that `cluster.toml`
  declares no connection to, and an address on a port no declared connection
  reaches. This can refuse a manifest that was accepted before.
- **Reported, not refused.** A cluster DNS name that is no placed bundle, and
  a declared connection that no value names.
- A value is never printed, only the host and port recognised in it.
- ADR-0070 §2 carries the amendment.

### 2026-11 — `knative` placement: connections checked, nothing lowered (#311)

- **A new placement kind, `knative`.** Its strength is `none`. A connection
  that sets `minStrength` above `none` on a knative end fails the build by
  name; one that does not is checked.
- **Why a kind and not a mode of `kubernetes`.** An edge's strength is computed
  from the placement kind before any manifest is read. A Knative Service under
  a `kubernetes` placement would be reported as `policy` with nothing
  enforcing it.
- **What `cluster k8s` checks for it.** Exactly one Knative Service in the
  manifest; the declared port is 80, the port a peer dials; the declared
  `appProtocol` fits the wire the Service serves (`http1` or `h2c`).
- **What it writes for it: nothing.** No copy, no namespace, no policy. A
  cluster of only knative bundles leaves `--out` untouched and prints what was
  checked and the address each bundle is reached at.
- Several knative bundles may share a namespace. An edge between a
  `kubernetes` and a `knative` bundle is refused.
- ADR-0070 §2 carries the amendment.

### 2026-11 — `cluster k8s` identifies objects by API group and kind (`cloister-991e65`)

- **The bug.** The manifest reader matched `kind: Service` without looking at
  `apiVersion`. A Knative Service has the same kind, so it was read as a core
  Service and refused for having no `spec.selector`, which a Knative Service
  never has. Beside a core Service it was counted as a second one.
- **The fix.** An object is identified by API group and kind; the version is
  not part of identity. Only a core `v1` Service and Namespace are read.
- **Knative is refused by name.** A `serving.knative.dev` Service is not
  lowered yet, and the refusal says why: its requests go through Knative's own
  ingress and activator, which the NetworkPolicies this command writes do not
  describe. ADR-0070 §2 said Knative was supported; it now records that it is
  not built.
- A document with no `apiVersion` is refused.

### 2026-11 — `inspect --terraform`: Cloud Run invoker rows join from state (#308)

- **The bug.** In a state document a Cloud Run IAM binding names its service
  by full path (`projects/P/locations/L/services/S`; the v1 binding type adds a
  `v1/` prefix) and the service keeps its short name. The two were compared as
  strings, so a state document reported no invokers at all.
- **The fix, with no identifier parsing.** A relation may now list several
  target attributes to try, scope attributes that must agree, and a prefix to
  strip. The Cloud Run bindings join on the service's full `id` first, then on
  its `name` within the same project and location. All three options are
  mapping data and work for any provider (ADR-0073 §3).
- **Same-named services are not confused.** Two services called `api` in
  different regions each get only their own bindings. When a short name fits
  several services and nothing says which, the relation stays unresolved.
- **Cloud Run jobs are read.** `google_cloud_run_v2_job` and its IAM member
  rows are mapped, so jobs appear with their invokers instead of being counted
  as skipped.
- **Report sections are declared in the mapping.** A type's `report` block
  names its section and the attributes to show; an `access` block says which
  roles to show, under what label, and which principals mean "anyone". The
  report names no Google type or role in code. The JSON report's `cloudRun`,
  `databases` and `queues` keys are replaced by one `sections` list, and the
  text says `(public)` where it said `(publicly invocable)`.
- A synthetic state fixture covers it: `test/fixtures/terraform/google-state.show.json`.

### 2026-11 — Confinement digest no longer depends on a serde_json feature (`cloister-d95ff5`)

- The §7 canonicalizer now sorts object keys explicitly instead of relying on serde_json's `Map` being a sorted `BTreeMap`, which only holds while `preserve_order` is off.
- A workspace-wide build turned `preserve_order` on and broke two `confinement_digest` tests; the published digest is unchanged.
- One shared `cloister_cas::canonical_confinement_json` replaces three copies (test, example, dev-cert minter); it is native-only, so the wasm artifact is unchanged.
- `task rs:verify` now also runs the whole workspace with `llo-execution`, so feature unification is covered by the gate.
- `cargo test -p cloister-cas` (in `task lint`) now builds serde_json with `preserve_order` on for tests, so the explicit sort is exercised in the fast gate too. Before, deleting the sort left that run green.

### 2026-11 — Declared environment reaches the microVM (`cloister-2af426`)

- **Env is lowered into the plan.** A bundle's `[bundles.external]` `env`
  entries (`name`, `value`) now appear in `cloister runtime plan` output as a
  top-level `environment` array, in declaration order.
- **No env, no key.** A bundle that declares none produces a plan
  byte-identical to before.
- **The host runtime sends it.** `LaunchPlan` carries `environment`, and the
  execution request fills LLO's `public_environment` from it instead of
  sending an empty map.
- **Refusals before start.** The plan emitter and `LaunchPlan::validate` refuse
  an empty name, `=` or NUL in a name, NUL in a value, a non-string value and a
  duplicate name. The error names the bundle and the variable, never the value.
  `KRUN_`-prefixed names are left to LLO's worker to refuse.
- **Values are not secrets.** They are stored in the plan in clear. Credentials
  go through vault slices.
- **A mis-shaped `env` is refused, not dropped.** `cluster.toml` parsing used
  to turn anything but a list into an empty list, so `[bundles.external.env]`
  with `KEY = "value"` pairs parsed clean and the workload started without the
  variables. That shape, a list of strings, and a non-string name or value are
  now refused by bundle and variable name.

### 2026-11 — `cloister inspect` ignores an inherited git environment (`cloister-10804d`)

- `cloister inspect` refuses a rendered Terraform document that git tracks.
  The check ran git with the caller's environment. Inside a git hook that
  environment names the hook's repository, so the check answered for the
  wrong repository and could report a tracked document as untracked. Git's
  own variables are now removed before git is run.
- The check's tests had the same fault. Run from the pre-push hook, their
  `git add state.json` staged that file into the index of the repository
  being pushed, and every second push failed the gate. They now run git
  with a clean environment, and a new test proves another repository's
  index is left alone.

### 2026-11 — Generator fetch replaces its cache file atomically (`cloister-fb0616`)

- `scripts/fetch-schema-bridge.mjs` wrote a downloaded generator straight to
  its cache path. `task lint` resolves the same generator from several
  parallel tasks, so on a cold cache one task could run the file while
  another was still writing it: `exec(): Text file busy`, and
  `cloister:zod:check-drift` failed. It happened in CI on the first runs
  after the LLO v0.30.0 bump made the cache path new.
- The asset is now written to a private file and renamed onto the cache
  path, so the path only ever names complete, verified bytes.

### 2026-11 — LLO v0.30.0: rootfs manifest v2, exact argv (`cloister-2fcb8f`, `cloister-b74da4`)

- **Pins.** Every ley-line-open channel moves to v0.30.0 (`de638aea`):
  Cargo deps, the `llo` input, the generator lock and the vendored
  execution/v1 contract. The contract gains `writeScope`, the
  `connectionsDigest` / `connectionsDocument` grant fields and
  `ConnectionOutcome`; cloister sends none of them yet.
- **BREAKING: every imported rootfs has a new digest.** The importer writes
  rootfs manifest v2. A lock row recorded before this release names a v1
  rootfs: re-run `cloister runtime import --bundle <name>` for each microvm
  bundle. Both demo locks are re-pinned.
- **`--symlinks` defaults to `preserve`.** Links are kept as links, so
  merged-usr and busybox images (Wolfi, Debian) import as they are. `refuse`
  and `resolve` remain. The demos no longer pass `--symlinks resolve`, and a
  lock row records the mode only when it is not `preserve`.
- **Empty directories are imported.** The demo dolt image drops its
  `/data/.keep` placeholder.
- **Arguments reach the guest byte for byte.** The published-image demo runs
  the image's own `tini -- docker-entrypoint.sh` instead of calling the
  script directly.
- **`Backend::start` takes the run's workspace shares.** The host runtime
  passes `ServedWorkspaces::none()`: a launch plan still maps no workspace.
- **`ureq` is held at 3.3.0 in `rs/Cargo.lock`.** LLO v0.30.0 does not
  compile against ureq 3.5 (`ley-line-open-d4ba4b`). Do not `cargo update`
  it until an LLO release fixes that.
- Checked live on darwin-arm64 with both demos: `mysql -h 127.0.0.1 -P 3306`
  returned the seeded row, grpcurl on `127.0.0.1:50051` returned it over the
  declared connection, and SIGINT left nothing running.
- Not in this release, still as before: the edge relay, a numeric wall-clock
  ceiling, and exit status 125 meaning either a pre-workload refusal or a
  workload that itself exited 125 (LLO v0.31.0).

### 2026-11 — Drop the SQLite advisory residual (`cloister-6ecd70`)

- The audit ignore for RUSTSEC-2026-0459 (bundled SQLite, through LLO's
  rusqlite) is removed from `rs/.cargo/audit.toml` and `rs/deny.toml`. The
  pinned LLO release already resolves rusqlite 0.41 / libsqlite3-sys 0.39, and
  `task rs:audit` passes without the ignore.

### 2026-11 — `expose = "edge"`: host TCP for microvm ports in `cluster up` (`cloister-991e65`)

- **What `edge` means now.** ADR-0069 §2 defines the three values: `none` (no
  channel), `cluster` (reachable only through declared connections), `edge`
  (that, plus from outside). For a `microvm` placement, `cluster up`
  publishes each `edge` port on the host as TCP at `127.0.0.1:<port>`
  (loopback only, never `0.0.0.0`) and relays each connection to the
  bundle's bind socket (`cli/lib/cluster/edge-relay.mjs`). It prints
  `edge: 127.0.0.1:3306 → dolt.mysql (art.mysql)`.
- **Lifecycle (ADR-0071 §1).** Every edge port is bound before any bundle
  starts. A busy one is refused by name (which bundle and port wanted it),
  with nothing started; binding is the check, so nothing else can take the
  port in between. A connection that arrives before its bundle is bound is
  closed. The listeners close before the runs are stopped; if `up` is
  killed, the OS closes them. Real-process tests cover SIGINT and `kill -9`.
- **Not reused:** the harness's `assertPortsFree`. It asks `lsof` (and
  passes when `lsof` is missing), checks then binds separately, and its
  message is about wrangler.
- **`cluster k8s`** refuses `edge` by name: a NodePort plus kind
  `extraPortMappings` is tracked with the broker work (`cloister-55424e`).
- **Demos.** `dolt.mysql` and `orders.grpc` are `expose = "edge"` in both
  microvm demos. Live on darwin-arm64:
  - `mysql -h 127.0.0.1 -P 3306 -uroot -e "select * from orders.orders"` and
    `grpcurl -plaintext 127.0.0.1:50051` return the row, on both demos;
  - the host's LAN address does not answer on 3306;
  - with `expose = "cluster"`, nothing listens on host 3306;
  - an edge port gives no VM a channel: with the connection removed, orders'
    guest dial to 127.0.0.1:3306 was refused while dolt was published on the
    host's;
  - SIGINT leaves no listener and no host runtime.
- **Boundary (ADR-0035).** The relay is a small data-plane piece in the Node
  CLI, carrying bytes and deciding nothing. LLO may absorb host publishing
  later; `up` would then pass the declaration through.

### 2026-11 — `cloister inspect`: plan references, Google Cloud Run / Cloud SQL, invoker evidence (`cloister-ca2582`)

- **Plan references.** A plan document says, in `configuration`, which
  resources an attribute references. For the attributes a mapping names
  (`referenceAttrs`), a fact keeps those resource addresses. A relation whose
  value is unknown until apply resolves through them, but only when exactly one
  referenced address has the target type; zero or several stay unresolved. A
  state document never uses references. A Worker's bindings list also gains a
  "Referenced by configuration" observation, which adds no wire and no finding.
- **More types.** `cloudflare_worker` plus its `cloudflare_worker_version`
  (one workload), R2 buckets (and their bindings), and a Google mapping for
  Cloud Run services, Cloud SQL instances and Cloud Tasks queues, each
  validated against its own vendored provider spec
  (`scripts/gen-facts-spec.mjs --provider ... --mapping ... --out ...`).
- **Invoker evidence.** Each Cloud Run service lists the invoker member rows
  the document holds, marks `allUsers` / `allAuthenticatedUsers` as publicly
  invocable, and says so when no row exists. Member rows are non-authoritative.
- **Fixture.** A real public plan (jsr, MIT) trimmed to mapped attributes by
  `scripts/trim-plan-fixture.mjs`, under `test/fixtures/terraform/oss/`.

### 2026-11 — `cloister inspect --terraform` / `--wrangler`: resource facts, imported and never granted (`cloister-85999c`)

- **What it does.** `cloister inspect --terraform <file>` reads the output of
  `terraform show -json` or `tofu show -json` (state or plan) and lists what
  it describes: Workers and their bindings, routes, KV and D1, tunnels and
  their ingress, Access applications, DNS names, private services.
  Cloudflare resource types are read today. `--wrangler <file>` (repeatable)
  reads a `wrangler.toml` or `wrangler.json`, where a Worker's bindings
  actually live; at least one of `--terraform` / `--wrangler` is required.
- **Compared with cluster.toml.** Each declared wire is reported as
  `evidenced` (a matching binding exists) or `unknown` (none in this
  document). A binding between workloads that no wire declares is reported as
  `undeclared`.
- **Read-only.** It runs no tool, reads no backend and writes nothing. A
  finding changes nothing: a fact has no field that could hold a grant, and
  the constructor refuses one by name (ADR-0073).
- **Secrets.**
  - Only the attributes in a data mapping are read, and anything the document
    marks sensitive is dropped. At load the mapping is validated against the
    provider's published schema (and wrangler's config schema), so an unknown
    or sensitive attribute cannot be mapped.
  - Relations are exact joins on mapped attributes. A value that matches
    nothing is reported as "not in this document"; nothing is guessed by name.
  - Ids are join keys and are not printed.
  - A Terraform document tracked by git is refused, because a rendered
    document prints secrets in plain text. A wrangler config is not.
  - The committed fixture is synthetic, and a test holds it to that.

### 2026-11 — Reproducible demo images (melange + apko); the demo locks are committed (`cloister-2af014`)

- **Build.** The microVM demo's images are built the way cloister builds its
  own: melange makes an APK, apko makes an OCI layout
  (`tools/dolt-grpc-demo/microvm/build-images.sh`). The two Dockerfiles are
  gone.
  - Wolfi ships no dolt package, so `melange-dolt.yaml` repackages the
    official v1.86.1 release binary, pinned by sha256.
  - `melange-orders.yaml` is the same static Go build, with Go pinned to one
    Wolfi build.
- **Reproducible.** These are pinned so no build-specific value reaches an
  image:
  - every timestamp is a constant `SOURCE_DATE_EPOCH`, not taken from git
    (committing the lock would move it);
  - melange records `--git-commit unknown` and a stated repository URL, and
    runs from the repository root with repo-relative paths;
  - apko runs from the output dir with the relative repository `./packages`;
  - the APKs are unsigned and apko ignores signatures: the images install only
    these local packages, and a per-machine key would be copied into
    `/etc/apk/keys`.
  - Two clean builds from different checkouts gave byte-identical digests.
- **Committed locks.** Both demos' `cluster.lock.toml` are now committed,
  with their linux/arm64 rootfs rows. `scripts/test/demo-locks.test.mjs`
  holds them to `cluster.toml` through the real lock readers. `task
  demo:images:check` rebuilds from a `git archive` of HEAD and requires the
  committed pins. It needs melange and apko, so it is not part of `task lint`.
- **Imports** use `--symlinks resolve`: apko writes `/lib/apk ->
  ../usr/lib/apk`. LLO v0.30.0's rootfs manifest v2 will make the default do.
- **`/data/.keep`.** Rootfs manifest v1 lists files only, so the dolt image
  ships one file in `/data`. Without it, dolt failed with "open /data: no such
  file or directory".
- **Limit.** melange records each packaged file's owner as the building
  user's uid and gid (`a:501:20` in the apk db). The committed digests are
  those of a build run as uid 501, gid 20 (a Mac's first account). Another
  user's build gives other digests (`cloister-426cb8`).
- **Docker.** melange needs a container runtime on macOS (its docker runner;
  bubblewrap on Linux). apko and the rest of the demo do not.

### 2026-11 — One rootfs row per platform in cluster.lock.toml (`cloister-1c4ef5`)

- **Lock shape.** `[inputs.<bundle>.oci]` no longer holds one flat `rootfs` /
  `rootfsImage` / `rootfsSymlinks`. Each imported rootfs is a
  `[[inputs.<bundle>.oci.rootfs]]` row: `platform`, `digest` (blake3-256),
  `image` (the sha256 it came from), and `symlinks` only when it isn't
  `refuse`. A pin is often a multi-platform index and LLO's importer builds
  the host's platform only; with one flat key the lock flipped between
  architectures on every re-import.
- **Platform is reported, never typed.** `runtime import` records the
  platform LLO read from the image's digest-verified config
  (`image.platform`), variant included as reported. No platform: nothing is
  recorded. Importing on one platform replaces only the rows that platform
  overlaps (`linux/arm64` and `linux/arm64/v8`, which one host selects
  alike), so a variant mismatch is repaired by re-importing rather than left
  as an ambiguity plan refuses.
- **One source for the host's platform.** A new host-runtime verb,
  `guest-platform`, prints LLO's `Platform::host()`, the value `import-oci`
  selects with. `runtime plan` and `cluster up` select the row it admits,
  by LLO's matching rule (no host variant admits any; `arm64` is `arm64/v8`).
  The CLI has no `process.arch` check.
- **Writers.** The one lock writer keeps every row while the pin is unchanged
  and drops all of them when it moves.
- **Refusals, by name:** no row for this host's platform (with the import
  command, and the platforms that are recorded); a row whose `image` is not
  the pin; two rows the host's platform both admits; and the old flat shape,
  which is not migrated because it does not say which platform it is for (its
  refusal prints the re-import command, and a re-import replaces it); and rows
  mixed with flat keys, at import and at plan (never collapsed: that would drop
  other platforms' rows). The no-row remedy carries the recorded rows'
  `--symlinks` policy, or lists each row's when they disagree.

### 2026-11 — Case-sensitive CAS volume and registry pulls (`cloister-727354`)

- **CAS volume.** `runtime install` provisions LLO's case-sensitive CAS
  volume through the new host-runtime `provision-cas` verb, which uses LLO's
  in-process `CasVolume`.
  - It is a sparsebundle under `<state>/cas-volume`, made with `hdiutil` as the
    user, with no sudo.
  - The returned `casRoot` is recorded in the provider record, the ONE place
    the CAS root is decided. The host runtime reads it as CLOISTER_CAS_ROOT,
    and so do `runtime plan`'s presence check and `storage status`.
  - The run root moves onto the same volume (`mnt/run`): a Debian rootfs
    failed to materialize on default APFS (`File exists`; LLO
    ley-line-open-741388).
  - A reboot or logout detaches the volume. `cluster up`, `runtime plan` and
    `runtime import` re-attach it through the host runtime's `cas-attach`
    (`attach_existing`, which never creates one) before they look in the
    store, and the host runtime does the same before a run or import. A
    detached volume no longer reads as "rootfs not in the CAS".
  - Install provisions the volume with the freshly built host runtime before
    anything is swapped into place, so a failed provision leaves the previous
    install intact.
  - A `CLOISTER_CAS_ROOT` that differs from the record is refused by the CLI;
    the host runtime refuses one that differs from the attached volume.
  - Removing the volume: `hdiutil detach <state>/cas-volume/mnt`, then delete
    `cas.sparsebundle`. It does not shrink by itself.
- **`runtime storage status`** reads the CAS root from the record and reports
  the volume (attached, case-sensitive) through the read-only `cas-status`.
- **Old store.** `~/.local/state/cloister/cas` is neither migrated nor
  deleted. Install says to re-import, and `runtime plan` names the command.
- **Registry source.** `runtime import --bundle <b>` with no `--layout` pulls
  the lock's pinned `identifier@sha256:…` through LLO's in-process
  `pull_oci_image`, then records the rootfs as before.
  - The pull is anonymous HTTPS, so only public images work.
  - An identifier with its own tag or digest, or an unpinned image, is
    refused.
- **Demo:** `tools/dolt-grpc-demo/microvm-published` runs the published
  `dolthub/dolt-sql-server` 1.86.1, pinned by its index digest and pulled
  from Docker Hub (`--symlinks resolve`).
  - It needed no env: the image's `docker-entrypoint.sh` ran with the guest's
    `HOME=/` and `PATH`.
  - It does not use tini: LLO v0.29.0 drops every guest argument from a
    literal `--` onward (ley-line-open-7410ec), so `tini -- …` cannot run.
  - Live: grpcurl returned the seeded row, `dolt_version()` returned 1.86.1,
    SIGINT stopped both runs, and the negative run showed orders' own error.

### 2026-11 — LLO v0.29.0: guest output reaches the operator (`cloister-164236`, `cloister-edec62`)

- **Pins.** Every ley-line-open channel moves to v0.29.0 (1e811a9a), via
  `scripts/llo-bump.mjs`. The krun worker is pinned at 0ff3aba8…, which
  matches the release. confinement/v1 is unchanged.
  - The execution/v1 vectors are re-synced; `rootfs-manifest.json` is new.
  - The generated `llo-execution-tools.json` gains `ProvisionOutput.casRoot`.
    The generated schema requires it, so a provision reply from an older LLO
    is now refused (tested).
- **Guest output.** The host runtime now waits on LLO's `RunOutcome`. When a
  run FAILS, it prints the guest's stdout and stderr tails in a block labelled
  `guest output (untrusted; shown as printed, not interpreted)`.
  - Nothing is printed on success. Nothing is printed for a stop at the
    wall-clock ceiling either: that isn't the workload failing, and a healthy
    service's stdout doesn't belong in a CI log because a deadline passed.
  - Every guest line is prefixed with `| `, so it can't pass for a host-runtime
    line. LLO already replaces control characters other than newline and tab.
    At most the last 40 lines of each stream are shown, with a count of the
    rest. The block is written under one stderr lock.
  - The reported failure is the supervisor's part of the detail only. That
    part is found by stripping exactly the suffix LLO's own
    `failure_with_output` appends for this output, never by matching headings.
    If the detail doesn't end with that suffix, it is withheld (fail closed).
  - `cluster up` relays only whole stderr lines, so a line written in pieces
    keeps its `| ` prefix.
  - A provision reply without `casRoot` is reported as an LLO daemon older
    than v0.29.0.
  - The output never changes an exit status.
  - `cluster up` shows the block under the bundle's `[name]` prefix. Live:
    with the connection removed, `up` printed orders' own `seed: database did
    not answer within 30s: dial tcp 127.0.0.1:3306: connect: connection
    refused`.
- **`/tmp`.** Every guest now has a tmpfs `/tmp`, so the demo's Dolt image no
  longer ships a `tmp/` placeholder (it keeps `/data`). The docs that said to
  ship one are updated.
- **Early connections.** A serve channel now holds a connection that arrives
  before the workload listens, for up to 10 s. cloister's behaviour is
  unchanged; the docs that described the old EOF are updated.
- Still open in LLO: d4b07f (double quotes in argv), cffbb5, f963e6, e6b1bb.

### 2026-11 — `cluster up`: cluster.toml in, running microVMs out (`cloister-991e65`)

- **Lock records the rootfs.** `cloister runtime import --bundle <b> [--dir]
  --layout <oci-layout>` imports the image the lock pins. `--image` is derived
  from the lock, and must equal it if given. The command writes
  `[inputs.<b>.oci] rootfs = "blake3-256:…"`, plus `rootfsSymlinks` when the
  mode isn't `refuse`. It is idempotent. `cluster resolve` carries the rootfs
  forward while the image digest is unchanged.
- **`runtime plan` emits runnable microvm plans.** The artifact is the
  recorded rootfs, never the `sha256:` image. A missing rootfs, or one absent
  from the CAS, is refused with the exact import command. Process plans are
  unchanged. A new `--dir` flag is added.
- **`cloister cluster up --env <env> [--dir]`** starts every microvm-placed
  bundle.
  - Order: targets before sources; a cycle is refused by name.
  - A bundle is "bound" when its bind sockets exist. Health isn't checked, so
    `up` never calls it ready ([ADR-0071](docs/adr/0071-who-owns-a-running-workload.md) §3; health-gated start is a later slice).
  - Each `up` gets a fresh 0700 channel directory under the real `/tmp`. Each
    exposed port's `unix://` path is printed. The directory is removed on exit.
  - Runs in the foreground. SIGINT/SIGTERM stops runs in reverse order. A run
    that ends on its own tears the rest down and is reported with its status.
  - Without `--env`, `cluster up` is the unchanged compose path.
- **The wall-clock ceiling is reported as the ceiling.** When LLO stops a run
  at its deadline, `cloister-host-runtime run` exits 124 (`timeout(1)`'s
  status) instead of 1. It does this by matching LLO's `ResourceExhausted`
  code, not its text. `cluster up` reports the stop as the ceiling being
  reached rather than as a workload failure, and exits 124. Each run's
  ceiling is printed when it starts. Services are stopped after 15 minutes
  until ley-line-open-e6b1bb.
- **Host runtime stops its guest on a stop request.** The krun worker runs in
  its own process group, so a killed host runtime used to orphan the VM.
  - SIGINT, SIGTERM, SIGHUP and SIGQUIT now cancel the run through LLO.
  - So does EOF on stdin, when run with `--stop-on-stdin-eof` (which `cluster
    up` passes, so `up` dying stops its runs).
  - A stop that arrives while LLO is still starting the run waits for start
    to settle, then cancels.
  - Only a real cancel is reported as "stopped".
  - Messages on the stop path never panic on a closed stderr. `eprintln!` did,
    which meant that after `kill -9` of `up` the host runtimes kept running.
    Seen live, then fixed.
  - The run exits 128+signal.
  - Not covered until ley-line-open-f963e6: a host runtime that is itself
    SIGKILLed can still leave its worker running.
- **`cluster up` teardown is robust** (#287 review).
  - Stop handlers stay installed until teardown ends.
  - A second signal reports progress; a third SIGKILLs the host runtimes and
    names the f963e6 risk.
  - SIGHUP, SIGQUIT, an uncaught error and EPIPE on stdout all tear down.
  - Any run ending on its own, including during a later bundle's start, stops
    everything and makes the exit non-zero.
- **The rootfs is bound to its image by value.** The lock records
  `rootfsImage`. Plan and up refuse a rootfs imported from a different image
  than the current pin.
  - Every lock regeneration (`cluster resolve`, `cloister add`, the demo pin)
    goes through one writer that carries the rootfs and writes atomically.
    `add` used to erase it.
  - `runtime import` re-reads the lock after importing and refuses if the pin
    moved.
  - A bundle pinned only through `[[inputs.*.ociBundles]]` is refused by name.
- **Demo:** `tools/dolt-grpc-demo/microvm/`. `build.sh` builds both images as
  OCI layouts (scratch images, no symlinks; dolt 1.86.1 fetched with a pinned
  sha256), pins their digests into a generated, gitignored lock, and imports
  them. `cluster up` then serves the gRPC row from Dolt over the declared
  connection.

### 2026-11 — Restore the wall-time ceiling; test against LLO's own validation (`cloister-991e65`)

- #285 removed cloister's 15-minute wall-time default by sending zero. LLO
  refuses a zero wall time ("wall_time_ms must be non-zero"), so every microVM
  launch on main failed. This restores the default.
- The gap that let it through: the tests used a recording stub, which never
  ran LLO's request validation. A new test drives the real libkrun backend
  with a missing worker, so a request LLO would call invalid fails the test.
- A service still stops after 15 minutes. Running one with no ceiling needs LLO
  to accept that (`ley-line-open-e6b1bb`).

### 2026-11 — Placements, the strength rail, and `cloister cluster k8s` (`cloister-991e65`)

- **Schema.**
  - `Bundle.placements @11 :List(PlacementSpec)` holds `{env, kind, manifest}`
    rows (TOML: `[[bundles.placements]]`). Kinds are microvm, workerd,
    kubernetes and cloudRun.
  - `ConnectionSpec.minStrength @4` is one of "", none, policy, capability.
  - Both are append-only. ADR-0070 §2 is amended to the list form.
  - A bundle with no rows and `executionMode = "microvm"` is placed `microvm`
    everywhere, so existing clusters lower unchanged.
- **Build-time checks**, refused by name:
  - a duplicate env;
  - an unknown kind;
  - `microvm` without `executionMode = "microvm"`;
  - `kubernetes` without a manifest, or a manifest on a constructed kind;
  - a non-relative manifest path;
  - a connection end unplaced in the env, or placed a kind no emitter lowers.
    #283's "channel ends are external microvm bundles" rule generalises to
    "placed `microvm` or `kubernetes`". An exposed port needs at least one
    such placement.
- **Strength rail (ADR-0070 §3).** microvm = capability, kubernetes = policy,
  everything else = none. An edge is as strong as its weaker end, and below
  its `minStrength` the build fails, naming the connection, the env, both
  placements and the computed strength.
- **`cloister cluster k8s --env <name> --out <dir> [--dir <cluster>]`.** For
  each bundle placed `kubernetes`, it checks the rendered manifest's one
  Service against the declared ports (name, number, `appProtocol`) and copies
  the manifest unchanged. It adds a per-bundle Namespace, a
  default-deny-ingress NetworkPolicy, and an allow policy per declared
  connection.
  - Refused: namespace conflicts, a missing or mismatched Service port, edges
    across placements (they need LLO's broker, `ley-line-open-e2c5ce`), and
    unlowered kinds.
  - A stale file already in `--out` is refused, not deleted.
- **Demo.** `tools/dolt-grpc-demo/` gains a distroless Dockerfile and a
  `k8s/` fixture: Dolt 1.86.1 pinned by index digest, plus orders and a
  `cluster.toml` with `minStrength = "policy"`. The README lists the kind
  commands for a positive check (grpcurl) and a negative one (an intruder
  namespace's `nc` must fail).
- Adds the `yaml` dependency (2.9.1), required because `lint:structured-parse`
  forbids hand-matching YAML.
- No env lowering yet: the operator's manifest carries the address.

### 2026-11 — Declared ports and connections lower to §6 grants (`cloister-991e65`)

- **Schema.** `Bundle.ports @10 :List(PortSpec)` and
  `Cluster.connections @8 :List(ConnectionSpec)`, append-only. In TOML these
  are `[[bundles.ports]]` and `[[connections]]` with one
  `[[connections.targets]]` row per `env` (ADR-0069, amended to the list form
  because capnp has no maps). `ConnectionSpec` is a different thing from
  ADR-0051's `Connection`. Only the `bundle` target kind exists so far.
- **Build-time checks** in `toml-to-cluster`, each refused by name:
  - per bundle: port names unique (a-z, 0-9, hyphen), port non-zero and
    unique, `expose` one of `none` / `cluster` / `edge`;
  - per connection: `from` declared, (from, name) unique, at least one target,
    `env` unique, target bundle declared and not `from`, target port exists
    and is exposed, and the `appProtocol`s match.
  - Labels use the one ADR-0030 §A4 validator, now in `cli/lib/app-protocol.mjs`.
    `art.mysql` joins the blessed set.
- **`cloister runtime plan --env <name> --channel-dir <abs>`** lowers a
  microvm bundle's exposed ports to `bind` grants and its connections to
  connect grants, both with `guestPort`, on `<channel-dir>/<bundle>.<port>.sock`.
  The two ends of an edge get the same path, so two plans join with no broker.
  - Refused: no target for `--env`, a guest port used twice (no auto-shift,
    because plans carry no workload env yet), a socket path over 103 bytes,
    ports or connections on a `process` bundle, and a target that is not a
    microvm bundle.
  - Plans for bundles with no declarations are byte-identical to before.
- **Review hardening.**
  - `runtime plan` parses `cluster.toml` with `parseTomlToCluster`, the same
    strict pipeline as `cluster:toml`. There is no second, looser parse path.
  - Build time refuses:
    - an exposed port or a connection end on any bundle that isn't an external
      `microvm` bundle (so ADR-0069 §3's no-SQL-from-workerd rule is
      structural);
    - a hand-written `confinement.unixSocket`, and any other unknown
      `confinement` or `[bundles.external]` key, which used to be dropped
      silently;
    - a channel-endpoint bundle whose name isn't a DNS label;
    - a duplicate edge.
  - `--channel-dir` refuses a trailing slash.
  - The host runtime creates missing bind-grant directories (0700) before
    launch, because LLO refuses a missing one.
  - The emitted dolt/orders plans are committed as
    `test/fixtures/runtime-plan/`, and both the JS emitter and the Rust parser
    test against them.
  - `cluster-to-toml` drops only empty scalars from port and connection rows.
  - New rail: `lint:conflict-markers`.
- Not built: forwarded placements, the strength rail, env lowering, and an env
  registry for ADR-0069's "resolves for every env" rail (ADR-0070 "What exists
  today").

### 2026-11 — Two microVMs over a declared edge: gRPC in one, Dolt in the other (`cloister-991e65`)

- **`tools/dolt-grpc-demo`** is a static Go gRPC service. It dials its database
  at `127.0.0.1:3306` and serves on `127.0.0.1:50051`, both guest loopback
  ports presented by §6 `guestPort` grants.
- **Verified live** on darwin-arm64 with LLO v0.28.0 and hijacking off.
  `grpcurl` on the host calls the service in microVM B. The service answers
  with a row it read from `dolt sql-server` in microVM A, over a connect grant
  on A's socket. No broker is involved.
- **Negative case.** The same service without that connect grant exits with
  its "database did not answer" code, and the host gets no reply.
- **Not yet done.** Launch plans and CAS rootfs are still written by hand. The
  `runtime plan` lowering of `cluster.toml` connections is the next step
  (ADR-0070 §4).

### 2026-11 — LLO v0.28.0: declared channels reach unmodified workloads; Dolt served over one (`cloister-da1a59`)

- **Pins.** Every ley-line-open channel moves to v0.28.0 (dafd2976). The krun
  worker is pinned at 52969c3c…, which matches SHA256SUMS. confinement/v1
  changed only in §6, additively (`guestPort`), so the mirrored dimensions are
  unchanged.
- **`guestPort`.** A launch plan's §6 grant can carry one. With connect, the
  workload dials `127.0.0.1:guestPort` and reaches exactly that peer. With
  `bind`, it listens there and only that channel reaches it. The port is in the
  attested document.
  - Plans are refused by name, before LLO sees them, for port 0,
    connect-bind with a port, and a port presented twice.
  - Tests run LLO's own fold over the carried document and show the port is
    part of the digest.
- **`tools/edge-probe` is plain std::net** (no vsock). Live on darwin-arm64:
  - it dialed its declared peer and served on its declared port;
  - undeclared loopback ports were refused;
  - TCP to anything else was unreachable, and UDP was denied;
  - interfaces were `lo` and `dummy0`.
- **Dolt `sql-server`** (static linux-arm64 1.86.1) ran in a microVM with one
  §6 bind grant on guestPort 3306. The host's stock `mysql` client, connecting
  over the declared UNIX socket, created a database, wrote a row and read it
  back.
  - Needed: the guest has no `/tmp`, so the rootfs ships `data/` and `tmp/`
    placeholders.
  - Until LLO a915e3 ships, a connect before the workload listens is accepted
    and then closed, so clients retry on EOF.

### 2026-11 — `cloister runtime import`: OCI image → microVM rootfs (`cloister-3a6dd7`)

- `cloister runtime import --layout DIR --image sha256:…` imports a
  digest-pinned OCI image layout into the microVM store through LLO's importer
  (`import_oci_layout`, in-process in the host runtime, not a subprocess). It
  prints LLO's import record, whose `rootfs` is the plan's `blake3-256:`
  digest. Tags are refused. Re-importing gives the same digest.
- Live on darwin-arm64 (LLO v0.27.0): `hello-world@sha256:c567b231…` imported
  and booted. This is the first boot of an import-oci rootfs. Its root-level
  `/hello` entrypoint exits 127 because LLO execs it as a bare name when no
  workspace is mounted (ley-line-open-fe130c). The same bytes under `bin/`
  exit 0.
- None of the first-party images cloister pins import yet. LLO's carries a
  `dev/console` device (ley-line-open-fe3d26), and mache and rosary carry
  dangling symlinks (ley-line-open-391965).

### 2026-11 — a declared channel, and no other: §6 grants reach the microVM (`cloister-bb0142`)

- A host-runtime launch plan can declare confinement/v1 §6 socket grants
  (`confinement.unixSocket.allow[]`, mode empty = connect, `bind`, or
  `connect-bind`). The execution adapter builds the confinement document with
  LLO's own compiler over the same deployment inputs the worker uses, adds the
  grants, and sends it with its digest. LLO folds §6 in and requires the
  documents to be equal, so they match by construction.
- Live on darwin-arm64 with LLO's v0.26.0 worker (hijacking off), the guest
  served on its one declared vsock port and the host reached it through the
  declared UNIX path. Every other way out failed: undeclared vsock ports had no
  answer, a guest-originated dial on the serve port was reset, and TCP and UDP
  reported "network unreachable" (interfaces: `lo`, `dummy0`).
  `tools/edge-probe` is the guest that ran it.
- Socket paths longer than the platform's `sun_path` are refused by name.
  libkrun only warns when it cannot bind one, so the channel would silently
  not exist (ley-line-open-bb2143).

### 2026-11 — runtime docs and CLI stop describing krunvm (`cloister-a4e446`)

- GETTING-STARTED's microVM path described the krunvm runtime that
  cloister-17e502 retired: a krunvm + Buildah prerequisite, a sparsebundle
  storage step, and `sha256:` OCI plans. It now describes what runs:
  `brew install libkrunfw`, `cloister runtime install`, and a plan over a
  `blake3-256:` root filesystem in the store. It also says plainly that OCI
  images wait on LLO's import-oci and that grants are refused by name until
  they are mapped.
- `cloister runtime storage gc` and `task runtime:storage:gc` are removed. Both
  failed with "managed krunvm's buildah storage, which cloister no longer
  uses".
- `cloister runtime storage init` without the LLO provider no longer creates a
  sparsebundle that nothing reads. It refuses and names `cloister runtime
  install`. The LLO-provider path is unchanged.
- `cloister runtime storage status` on the compatibility provider reports the
  microVM store directly instead of calling a host-runtime command that no
  longer exists.
- `doctor` labels the backend "libkrun microVM (LLO worker)". The persisted
  record identifier is unchanged, so existing installs still validate.
- The runtime-subprocess ratchet drops from 13 to 9 sites.

### 2026-11 — `runtime install` provides the microVM tier; `run` waits for the guest (`cloister-991e65`)

- `cloister runtime install` now installs LLO's `leyline-krun-worker`, a
  release asset pinned by digest in `schema-bridge.lock.json` (darwin-arm64
  only, which is the only platform LLO publishes it for). It also creates the
  content store and run roots under `~/.local/state/cloister` and records the
  libkrunfw it found, with that file's digest. Before this, the host runtime
  looked for the worker at `/usr/local/libexec` and its store under
  `/var/lib`, and nothing created either, so `doctor` reported
  `microvm: false` on every install. When this host can't have the tier,
  install says why and still installs the harness lane.
- The CLI starts the host runtime with those paths. Variables the operator
  has set explicitly still take precedence. A worker or libkrunfw whose bytes
  have changed since install is refused.
- `cloister-host-runtime run` now waits for the run to finish. It used to
  return as soon as the worker was ready, exit 0 without anyone seeing the
  guest's result, and then cancel the VM when the backend was dropped on exit.
  A guest that fails now gives `the workload ran and failed`, which is
  distinct from `launch refused`.
- `runtime doctor` prints `microVM:` / `process:` availability. It previously
  read `krunvm` / `buildah` fields that no longer exist, so it always printed
  "missing".
- `llo-bump` reads each family's platforms from the lockfile instead of a
  fixed list of four.
- Verified on darwin-arm64: `dolt version` in a microVM exits 0, and an
  unknown subcommand exits 1. Two upstream gaps were found along the way:
  libkrunfw is loaded by bare name (`ley-line-open-a267af`; worked around for
  now with `DYLD_LIBRARY_PATH`), and guest output is discarded
  (`ley-line-open-a26ad0`).

### 2026-11 — LLO's prebuilt signing wasm; pin rail covers `tools/` (`cloister-dbe9c3`, `cloister-b4d6eb`)

- The Worker now loads LLO's published `leyline_sign.wasm` instead of a local
  wasm32 build. It is digest-pinned under `"wasm"` in `schema-bridge.lock.json`
  at the same release version as the generators, fetched by `task llo:wasm`.
  `rs:sign:wasm` is removed. `cloister_cas.wasm` is still built locally until
  `ley-line-open-dbacd2` ships.
- `lint:upstream-pins` walks `tools/` as well as `rs/`.
  `tools/harness-sandbox`'s leyline-sign pin had sat at v0.7.6 while `rs/`
  moved to v0.21.1. It is now on v0.21.1.

### 2026-11 — ley-line-open v0.21.1 (`cloister-bc42d9`, `cloister-dac140`)

Every LLO channel moves from v0.18.2 (`75e3af6`) to v0.21.1 (`d11e89a8`) via
`task llo:bump`: the Cargo git deps, `[inputs.llo]`, `schema-bridge.lock.json`
(all twelve generator digests checked against the release's `SHA256SUMS`), and
`llo-execution-contract.lock.json` (the regenerated `execution.tools.json` is
byte-identical to the release asset). The execution/v1 vectors and the
confinement/v1 schema are re-vendored from the tag.

**BREAKING — execution/v1 `ResourceLimits` is the OCI shape.** `memoryBytes` /
`cpuMillis` are gone; limits are `wallTimeMs`, `outputBytes`, `memory{limit}`,
`cpu{quota, period}`, `pids{limit}`, zero meaning no ceiling. Every tier
refuses a non-zero `outputBytes`; native without a delegated cgroup root
refuses memory, cpu and pids; the microVM tier sizes whole MiB and whole vCPUs
and refuses pids. `cloister-host-runtime` requests its defaults (15 min wall
clock, 1024 MiB, 2 vCPUs) only on the dimensions the backend declares it
enforces.

**BREAKING — `cloister runtime run` refuses a daemon without the OCI limits
layout.** Before `start` it reads `llo_execution_capabilities` and requires
`cloister/execution/v1/resource-limits` at version `2`. A pre-v0.21 daemon would
read the OCI message as its old four words and drop every memory, cpu and pids
ceiling without saying so.

**BREAKING — `CLOISTER_LIBKRUN` is gone.** The LLO worker links libkrun. Grant
libkrunfw with `CLOISTER_LIBKRUNFW=<path>` (passed to the worker as a runtime
file); nothing is granted when it is unset.

**Lease certs must be Interlace-profile.** The lease gate verifies through
`leyline_verify_cert_path` with `expected_profile=1`, so a Signet-profile
(notme/signet) certificate under the lease anchor is refused instead of having
its `.1.5`/`.1.6` read as peer fingerprint and scope.

Also from v0.21.1: the native tier refuses Graph workspace grants (workspaces
are microVM-only). Cloister maps no workspace authority from a launch plan, so
nothing in cloister routes a workspace run to native.

## 2026-05 to 2026-08

### Shipped 2026-08-05

**BREAKING — the confinement digest changed twice. Re-mint dev certs.**

`cli/lib/harness/launch.mjs`'s confinement/v1 document changed shape, so the
`confinementDigest` committed into every previously-minted cert no longer
matches what the runner recomputes. The failure surfaces at exec time as an §8
commitment mismatch, far from the cause — hence the shout. Re-run
`task harness:dev` (or `cloister run`) to mint against the new shape; nothing
else is needed, and no production credential is affected (these are dev certs).

Two independent fixes, both found by running cloister's document through a
conforming runner rather than by any check in cloister:

- **`credentialSource: "vault://<service>"` removed** (`cloister-d2ba07`).
  `vault://` is not one of the six schemes §5 closes over — at any spec version
  — so every document cloister issued was refused at parse. The field is
  removed rather than corrected: a harness authenticates against no keystore,
  because the vault proxy injects the credential as a header and the process
  never holds it. §5: "A bundle needing no credentials omits the field."
- **`fs.allow` roots are now absolute** (`cloister-bd6399`):
  `workspace` → `/run/cloister/workspace/`. §2 requires absolute paths. The
  symbolic names stay symbolic — nothing resolves them on this plane, real
  directories travel on the nono manifest — following LLO's own
  `ATTESTED_RUN_ROOTFS` pattern, so per-repo digest stability survives.

**BREAKING — `cloister-host-runtime` needs `--features llo-execution` to
execute anything.**

The default build links no execution backend and refuses with a message naming
the feature. ley-line-open's runtime uses nono as its enforcement mechanism, so
depending on it unconditionally pulled the sigstore / aws-lc-rs / rustls closure
into the default dep graph — reopening threat model §17.1, which had closed
exactly that expansion. Detected by `cargo deny` (a license rejection on
`webpki-root-certs`), not by tests, because the code was correct and the closure
was the problem.

**BREAKING — `cloister-host-runtime status` and `gc` are retired.**

Both managed krunvm's buildah storage volume, which no longer exists. They fail
with a reason naming the replacement rather than "unknown command", so a script
calling them learns what happened.

### Also shipped

- **ley-line-open v0.15.1 → v0.17.0** across every channel, plus
  `task llo:bump` (`cloister-464216`) — the bump was 11 manual steps behind a
  rail that already enumerated all of them.
- **krunvm shell-out deleted** (`cloister-17e502`); cloister calls LLO's
  first-party execution API in-process. No PATH dependency on `krunvm` /
  `buildah`, and no "command not found" standing in for "this workload is not
  confined".
- **Content origin on receipts** (ADR-0065, `cloister-16f81c`). A receipt now
  commits to *what content was used*, not only *which bytes moved* — as a
  digest, so the set is disclosed under scope rather than published in a
  response header. Threat model §21.
- **The macOS unenforced-bind hole is closed** (`cloister-2d420c`). The harness
  was asking nono for `ports.localhost` — a bidirectional IPC grant — when it
  only ever dials the shim. It now asks for connect-only, and
  `CLOISTER_ACCEPT_UNENFORCED_BIND` is gone.
- **The confinement mirror is current and railed** (`cloister-d303b2`).
  `manifest/cluster.capnp` declared `confinement/v1 @ v0.7.3` against a v0.17.0
  tree; ~20 section citations had silently gone stale. `lint:spec-citation` now
  compares a mirror's declared version against the pinned one.
- New ADRs: 0064 (harness credential env by auth mode), 0065 (receipts carry an
  origin set), 0066 (what a notme WIMSE URI names).
- New rails: `lint:origin-derivation`, mirror-version agreement, Inv 11 §5, and
  a fix to `lint:sibling-bead-refs` whose error message documented a clearance
  path the code never implemented.
- **`task install` now needs the Cap'n Proto compiler and its standard
  schemas** (`cloister-28f440`). Building `cloister-host-runtime` with
  `--features llo-execution` pulls `capnp-json`, whose build script runs
  `capnp compile` on a schema importing `/capnp/c++.capnp`. On Debian/Ubuntu
  that is two packages — `capnproto` (the compiler) and `libcapnp-dev` (the
  schemas); `brew install capnp` carries both. The README names them, the
  clean-image install test installs them, and the `verify` CI job — which had
  the compiler but not the schemas — installs `libcapnp-dev`.

### Shipped 2026-07-15

- **`tools/schema-bridge/` deleted; the capnp→zod/go codegen plugin is
  consumed from LLO's `leyline-schema-bridge`** (`cloister-a7346b`,
  cloister-side of LLO PR #222 / `ley-line-open-0806dc`, ADR-0036 Phase
  2). LLO's `rs/ll-open/schema-bridge/` now hosts the crate; the two
  plugin binaries keep their names verbatim (`capnpc-schema-bridge-zod`
  / `capnpc-schema-bridge-go` — capnp's `-o<plugin>` argv[0] PATH
  dispatch). Cloister pulls it via a git dep pinned by SHA
  (`e8a501b`, v0.7.9) in `rs/crates/cas/Cargo.toml`, the same workspace
  anchor that carries `leyline-sign`; `task schema-bridge:build` now
  runs `cargo build -p leyline-schema-bridge --bin …` into
  `rs/target/release/` (the `leyline-sign-helper` pattern), and the
  `cluster:*` / `identity:*` Taskfile targets `-o` those paths. The
  upstream plugin (capnp `=0.25.0`) produces **byte-identical** zod +
  go output to the deleted vendored copy (capnp `0.24`) for both
  `cluster.capnp` and `identity.capnp` — proven by diff before deletion.
  - `tools/schema-bridge/scripts/verify-go.sh` → `scripts/verify-go.sh`
    (NOT lifted to LLO — it orchestrates cloister's own cluster const +
    `go.mod`; deliberately cloister-repo-local).

### Shipped 2026-07-09

- **`rs/crates/sign` deleted; cloister depends on LLO's canonical
  `leyline-sign`** (`cloister-8f4d3f`, cloister-side of LLO PR #160 /
  `ley-line-open-7226e3`). LLO's `rs/ll-open/sign/` now hosts the
  crate — the wasm32 verifier, the ADR-0019 host feature, and the
  `leyline-sign-helper` binary. Cloister pulls it via a git dep
  pinned by SHA in `rs/crates/cas/Cargo.toml`. The build outputs
  cloister depends on (`rs/target/wasm32-unknown-unknown/release/leyline_sign.wasm`
  + the native `leyline-sign-helper` binary) are byte-identical to
  the pre-consolidation fork — cargo builds the LLO crate at the
  same target paths, so `src/wire/signet-verify.ts` needs no code
  change. See ADR-0045 Follow-up.
  - `lint:cargo-pins` (+ its script + test) deleted — LLO enforces
    the ADR-0019 `ed25519-dalek ~2.1` tilde-pin upstream.
  - `rs/README.md`, ADR-0045 marked Accepted with the deletion set.
  - `crates/cas/Cargo.toml` doubles as the workspace anchor for both
    LLO git deps (leyline-cas-ffi + leyline-sign). `host` feature is
    enabled via a `cfg(not(target_arch = "wasm32"))` target-dep row
    so the wasm build path stays free of the tokio/mio/keyring
    closure while native builds get the host closure the
    `leyline-sign-helper` binary needs.

- **`cloister-spec/` deleted; substrate IDL consumed from LLO's
  `leyline-schema-spec`** (`cloister-a77222`, cloister-side of LLO PR
  #159 / `ley-line-open-729a7e`). LLO's `rs/ll-core/schema-spec/` now
  hosts the canonical `_traits.capnp`, `_capability-mapping.md`,
  `credential-isolation/v1`, `build-cache/v1`, `mcp-tool/v1` (plus
  VECTORS.sha256 gates and the Python reference-implementation
  conformance suite) — byte-identical to what cloister-spec/ shipped,
  now enforced by the `verify_vectors_sha256` test on the
  `leyline-schema-spec` crate. Cloister no longer runs the drift
  gates locally.
  - `.github/workflows/credential-isolation-spec-drift.yml` — deleted
    (LLO's cargo test owns the digest + version-bump check).
  - `Taskfile.yml` — `lint:capability-mapping-coverage` +
    `verify:cred-iso-conformance` deleted.
  - `scripts/lint-capability-mapping-coverage.mjs` + its test — deleted.
  - `scripts/resolve-inputs.mjs` + `scripts/lint-capability-scheme.mjs`
    — spec-path comments retargeted at `leyline-schema-spec/*`.
  - `src/routes/*` + `src/storage/*` + `test/**/*` — spec-path
    comments retargeted at `leyline-schema-spec/*`.
  - Docs (`CLAUDE.md`, `docs/STATUS.md`, `docs/ARCHITECTURE.md`,
    `docs/plans/credential-isolation-capability.md`,
    `docs/reference/task-done.md`, `docs/tenants/mache-mcp.md`,
    `docs/integration/*`, `docs/security/threat-model.md`,
    `interlace-spec/0.1.0/README.md`) — spec-path references
    retargeted; `docs/integration/authoring-server-json.md` links
    rewritten from relative paths to LLO GitHub URLs so
    `lint:doc-links` stays green.

### Shipped 2026-06-25

Two parallel workstreams: ADR-0036 schema-bridge Phase 1 (multi-output
IR generalization) and vault security fixes migrated from notme after
notme retired its vault.

- **ADR-0036 Phase 1 — schema-bridge multi-output IR** (`cloister-7536e7`
  epic, all 5 sub-beads closed):
  - A (`cloister-7585bc`) — output multiplexer in `tools/schema-bridge`;
    per-binary-name dispatch (`capnpc-schema-bridge-{zod,go}`) mirrors
    capnpc-rust/go/c++ convention. argv[0] basename selects format.
  - B (`cloister-75f6d5`) — Go emitter v1 (types + json tags). New
    `tools/schema-bridge/src/outputs/go.rs`; covers struct, enum, list,
    named/anonymous unions, void variants, consts.
  - C (`cloister-765d83`) — Void-variant Marshal/Unmarshal closes the
    wire-fidelity gap where Go's default encoder turned `*struct{}{}`
    into `{}` instead of capnp's canonical `null`. Emitted only when
    needed (union has at least one Void variant); payload-only unions
    skip the custom marshalers.
  - D (`cloister-76a9ea`) — `task cluster:go` + `cluster:go:check-drift`
    + `cluster:go:verify` round-trip gate. New `go.mod` at repo root +
    `pkg/cluster/cluster.go` (committed generated artifact) +
    `tools/schema-bridge/scripts/verify-go.sh`.
  - E (`cloister-77172d`) — second-schema proof; vendored notme's
    `manifest/identity.capnp`. Surfaced two IR/parser gaps closed
    in this bead: (a) skip top-level annotation DECLARATION nodes
    (from `import "/go.capnp"`); (b) emit anonymous-inline unions
    (`struct Foo { union { … } }` — flat shape). Promotes one README
    `#[ignore]`'d stub to active. `pkg/identity/identity.go` +
    `src/generated/identity.zod.ts` committed; `identity:{zod,go}` +
    `:check-drift` tasks landed.
  - ADR-0036 Amendment 2026-06-25 records three execution-time scope
    corrections (C required not optional; MarshalCBOR out-of-scope;
    IR gaps closed during E).
  - 4 emit drift gates green; 1 round-trip verify gate green.

- **Vault security migration from notme** (notme-9af5dd retired
  notme/vault → cloister is canonical). 8 notme/vault beads triaged;
  6 P1 + 2 P2:
  - 3 P1s already-fixed/N/A in cloister, closed with evidence
    (cloister-faa2a2 proxyRequest sub-pass; cloister-fcb3fc 404/403
    oracle collapse; cloister-fc4bc1 DPoP audience N/A — cloister
    uses leases).
  - cloister-fb1ea2 — 8 vault denial sites now emit structured
    `buildDenialAuditEntry` audit logs (bucketed cardinality on
    subjectFp + callerSub). Wire body stays constant-shape per §9.4.b.
  - cloister-fbc6eb — `VAULT_KEK_SOURCE` spec is pinned to DO storage
    on first resolve; mismatch throws on subsequent derive. Blocks
    the config-write attack where an attacker swaps `keychain://` for
    `env://ATTACKER` between DO evictions.
  - cloister-1d2e89 (P2 → P2 in cloister) — pre-auth IP burst limit
    (`src/routes/pre-auth-budget.ts`) runs BEFORE `verifyAndUpsertLease`
    on the vault-proxy-route. CF-Connecting-IP-keyed in-memory token
    bucket per isolate (CAPACITY=300, REFILL=10/s, LRU-evicted at
    10k IPs). Prevents lease-verify DoS amplification.
  - cloister-1d952e (P3) — wire `op://` + `apple-password://` +
    `keyring://` + `secret-tool://` KEK schemes via the existing
    `KEK_HELPER` sidecar (ADR-0019). `HELPER_SCHEMES` const introduced
    as single source of truth for the dispatch table.

- **New deferred-design beads filed**:
  - cloister-f34e2e (P3) — vault in-cluster bundle identity propagation
    (a/b/c decision); deferred-design with re-open trigger tied to
    the first in-cluster bundle Worker landing.

### Shipped 2026-06-22 – 2026-06-24

Multi-cycle session covering an adversarial-cycle close-out, two new
ADRs, the BeadStore-DO migration foundation, and three new
substrate-property lint invariants.

- **Adversarial cycle 2026-06-22 close-out** (`cloister-92e846` parent +
  C1-C7 sub-beads) — §13.7.6 oracle posture fully closed:
  - C3 (`cloister-9339c0`): `tenant-dispatch` unwired-binding warn
    throttled to one emit per binding + tenant name elided from log
    channel
  - C5 (`cloister-938b32`): vault decrypt-error `bundleIdName` replaced
    with stable FNV-1a fingerprint + defensive redaction in
    `error_message`
  - C6 (`cloister-93b0c2`): new `scripts/lint-vault-id-source.mjs`
    forward-guard against `.newUniqueId()` on vault source files (per
    ADR-0021)
  - §13.7.6(b): path-prefix scan converted to full-walk
    first-match-precedence (no early break)
  - §13.7.6(c): `match()` + `handle()` share a per-request WeakMap
    cache — matched requests cost exactly one scan
  - C7 (`cloister-93d674`): §13.7.8 + §13.7.3 + §13.7.7 residual-posture
    roll-up (boot-time config error channel; service-tier
    consumer-aspiration framing; Inv 6 no-op on empty inputs)

- **ADR-0033 — bd substrate binding** (`cloister-9d19e3`,
  [ADR-0033](docs/adr/0033-bd-substrate-binding.md)) — rsry IS the MCP
  server for the bead substrate; bd is the storage layer rsry consumes
  underneath. Cloister-Worker reaches the bead substrate via a new
  `rsry_*` `mcpProxy` backend routing to the existing rosary bundle.
  No new bundle, no new wire, no MySQL in workerd. Multi-substrate
  framing made explicit. Amendment 2026-06-23 corrects an early-draft
  bd-has-MCP-server assumption after verifying against `bd 1.0.0`.

- **ADR-0034 — multi-tenant access spec across the ecosystem**
  (`cloister-cbfd7f`,
  [ADR-0034](docs/adr/0034-multi-tenant-access-spec.md)) — classifies
  rosary / mache / ley-line / notme / signet by required-vs-deferred
  for true-multi-tenant deployments. Spawns 5 sub-beads for the
  in-scope work (3 cloister-side, 1 notme, 1 mache).

- **cloister-c8b907 BeadStore-DO deprecation migration** — three
  sub-beads delivered:
  - Sub-bead 1 (`cloister-dea77c`): TrustStore `peer_attestations`
    gains a `bead_id TEXT NULL` column + partial index + ALTER TABLE
    migration. New `attestationsForBead(sql, beadId)` helper. The
    §13.4 audit chain now reconstitutes via a JOIN on `bead_id` —
    rsry/bd-stored beads have no `content_hash` of their own, but
    the TrustStore attestation row links them back.
  - Sub-bead 2 (`cloister-decf0d`): `BEAD_STORAGE_BACKEND` env var
    routes the `bead_create` orchestrator's Step 2 between
    BeadStore DO (`"do"`, default) and rsry's `rsry_bead_create`
    over `ROSARY_BUNDLE` (`"rsry"`). Both paths thread the new
    bead_id into Step 3's attestation row. Operators can opt in
    today; default flip stays deferred.
  - Sub-bead 3 prep (`cloister-f34f7b`): one-shot structured
    deprecation warning (`event: "bead_create.legacy_backend"`)
    when an operator runs on the legacy path. Per-isolate module
    flag prevents log spam.

- **cloister-cedcf3 perTenant + Inv 7/8/9 lint coverage** (ADR-0034
  §Sequencing item #3) — operator-facing multi-tenant substrate:
  - Phase 1: `perTenant: Bool` field on `BundleSpec` in
    `manifest/cluster.capnp` + `cluster.zod.ts` regen. Back-compat
    via `unflattenBundleKind` default; existing cluster.toml parses
    without modification.
  - Inv 7 (`cloister-ce936e`): tenantDispatch row ↔ workerd-id
    alignment via input.tenancy.workerdId. Skipped on empty
    `inputs[]` (recipe-shape leniency).
  - Inv 8 (`cloister-cedcf3` Phase 2 piece 1): `perTenant = true`
    bundle MUST have a `tenantDispatch` route declared.
  - Inv 9 (`cloister-cedcf3` Phase 2 piece 3): perTenant bundle MUST
    be the `to` of at least one `[[wires]]` entry whose binding is
    referenced by a `tenantDispatch` row (the full chain
    `tenantDispatch row.binding → wire → bundle`).
  - emit-compose surfaces `perTenant=true` as a `cloister.per-tenant`
    container label (Phase 2 piece 2 — per-tenant container
    splitting — deferred for naming/volume design).

- **Threat-model §13.8 entries** — new bd-substrate binding section
  covering UDS perimeter (§13.8.1), rsry↔bd Dolt storage boundary
  (§13.8.2), the BeadStore-DO migration audit-chain reconstitution
  (§13.8.3, with the operator-facing SQL query), multi-tenant
  coexistence with ADR-0030 (§13.8.4). Summary table cross-links to
  the migration sub-beads + lint invariants.

- **Documentation + manifest plumbing**:
  - New `docs/reference/tenancy-model.md` — operator-facing model of
    the two existing tenancy primitives (per-input + per-route) and
    how Inv 7/8/9 enforce their composition
  - New `docs/tenants/rsry-mcp.md` — operator-facing tenant doc for
    the new `rsry_*` backend
  - New `recipes/multi-tenant-smoke/` — smallest demonstration of the
    `tenantDispatch` routing primitive
  - `task lint` deps extended with `cluster:zod:verify` — closes the
    drift gap where schema-vs-runtime mismatch only surfaced under
    `task verify`
  - Bidi pipeline supports the new `tenantDispatch` route variant +
    `perTenant` field via `scripts/emit-cloister-capnp.mjs` +
    `scripts/toml-to-cluster.mjs` + roundtrip tests

- **Test coverage** — 60+ new tests across 8 new test files (manifest
  rsry-backend pin, rsry e2e, recipe→instantiate pipeline,
  peer-attestations bead_id, orchestrator backend dispatch, rsry-mode
  integration, multi-tenant smoke, recipe-multi-tenant integration).
  Total: 84 test files / 1290 vitest + ~290 node:test, all green
  through every commit.

- **Cross-repo carry-overs cleaned up** (`cloister-a2809a` closed —
  LLO `lsp_*` route shipped via manifest-driven mcpProxy; LLO ticket
  marked retired with cross-link).

- **Bundle-type drift gate** (`cloister-204ac9`,
  [src/manifest/bundle-drift-guard.ts](src/manifest/bundle-drift-guard.ts)) —
  compile-time mutual-assignability check between the hand-maintained
  `Bundle` / `WorkerdBundle` / `ExternalBundle` interfaces in
  `src/manifest/cluster-types.ts` and the schema-bridge-generated
  counterparts in `src/generated/cluster.zod.ts`. `task lint`'s tsc
  pass fails fast on field-level divergence. `Normalize<T>` recurses
  `ReadonlyArray<X>` → `X[]` and strips property-level readonly so
  the gate ignores readonly-vs-mutable drift (818f2b half 1 has
  since landed schema-bridge readonly emit, commit `eac436e`;
  `Normalize<T>` stays as defense-in-depth). Full consolidation
  (delete `cluster-types.ts`) deferred until 818f2b half 2 (JSDoc
  carry-through) lands.

- **Stale tenant-doc cleanup** (`cloister-cedcf3` doc-hygiene sweep) —
  `docs/tenants/ley-line-mcp.md` deleted (orphaned: documented a
  `leyline-lifecycle` backend that no longer exists in
  `cloister.capnp` after the `[inputs.llo]` migration). Stale
  `lsp-mcp.md` row removed from `docs/tenants/README.md` (broken
  link since PR #94); replaced with a one-paragraph footnote
  explaining that `lsp_*` + `reparse` / `enrich` / `status` arrive
  via the lockfile→backend emitter as a `generatedBackend` keyed off
  `[inputs.llo]`, not as a hand-coded tenant. `task lint:tenant-docs`
  still reports 4 docs accounted for — no drift introduced.

- **LLO contract recovery** (commit `a062dd0`) — the committed
  `cluster.lock.toml` had drifted to a stale snapshot of LLO's
  `server.json` (bytes=1_213, 3 groups under
  `_meta.art.cloister/v1.groups[]`) while the on-disk source had
  advanced to v0.5.0 / 2603 bytes / 7 groups. Result: the
  `src/generated/manifest.ts` emitted to production silently
  dropped FOUR entire groups (`query`, `wire`, `validate`, `hdc`)
  and truncated `lifecycle` (missing `snapshot`) + `sheaf`
  (1-of-6 claims). The `query` group's 16 LLO TABLE_CONTRACT
  nodes-surface tools (`get_node`, `inspect_symbol`, `at_position`,
  `inspect_neighborhood`, `search_symbols`, `read_content`,
  `find_callers/defs/callees`, `get_refs_map`, `get_defs_map`,
  `get_schema`, `get_db_path`, `agreement`, `query`,
  `list_children`) were unreachable through cloister's MCP face
  until an operator noticed by hand. Re-ran `task cluster:resolve`
  + `task manifest`; all 31 LLO tools now correctly claimed across
  7 `mcpProxy` backends bound to `LSP_MCP` / `LLO_MCP_URL`.

- **Lockfile-drift lint** (commits `33c140b` + `baacdd7`) — the
  forward-guard against another LLO-contract incident.
  [`scripts/lint-lockfile-drift.mjs`](lint/lockfile-drift.mjs)
  parses `cluster.toml` + `cluster.lock.toml`, hashes each
  `file://`-resourced input on disk, and fails with a per-input fix
  hint (`run task cluster:resolve`) when the on-disk sha256 ≠ the
  committed digest. Wired into `task lint:lockfile-drift` + the
  `task lint` deps array + `task test:lint-scripts`. Six `node:test`
  cases cover the matrix (match / drift / lockfile-missing /
  source-missing-skip-with-warn / https-ignored / multi-input
  partial drift). `https://` + `github://` inputs are intentionally
  out of scope — their content-addressed pinning is load-bearing on
  its own; an https:// drift check is a separate decision (likely
  ADR-0026 Phase 3 + Interlace receipts).

- **Doc-links drift gate** (commit `fd1d905`) — forward-guard for the
  PR-#94 class of bug where deleting a doc leaves dangling
  `[foo](foo.md)` refs in sibling pages.
  [`scripts/lint-doc-links.mjs`](lint/doc-links.mjs) walks
  `docs/**/*.md` + the canonical top-level docs and asserts every
  relative URL resolves to a real file. Strips fenced + inline code
  blocks before scanning so doc snippets showing example URLs
  (e.g. the ellipsis-bearing `adr/0028-…` example in
  `docs/cross-repo-audit.md`) don't false-flag. Seven `node:test`
  cases. Wired into `task lint:doc-links` + the `task lint` deps
  array + `task test:lint-scripts`. 77 markdown files scanned on
  current main; all clean.

- **schema-bridge: emit `readonly` on List fields** (commit
  `eac436e`, half 1 of `cloister-818f2b`) — `tools/schema-bridge/
  src/outputs/zod.rs::render_zod_type` and `render_ts_type` now
  render `z.array(T).readonly()` + `readonly T[]` for capnp
  `List(T)` fields. Zod v4's `ZodReadonly<ZodArray<T>>` infers its
  output as `readonly T[]`, so the `z.ZodType<Bundle>` annotation
  type-resolves cleanly. `src/generated/cluster.zod.ts` regenerated
  — `holdsCredential`, `args`, `env`, `bundles`, `wires`, `claims`,
  `subjects` all carry the modifier on both schema + interface
  sides, matching what the hand-maintained `cluster-types.ts` has
  declared all along. `Normalize<T>` in `bundle-drift-guard.ts`
  stays as defense-in-depth. 2 integration tests updated; all 16
  schema-bridge tests pass. Half 2 (capnp `# comment` → JSDoc
  carry-through) remains open as the half-2 tracker on
  `cloister-818f2b`; requires capnp-rust source-span access which
  the parser doesn't surface today.

### Shipped 2026-05-17

Eight feature PRs + ten stale-close reconciliations in a single
session (`cloister-963bf6` doc-polish + reorg landing after).

- **Bidi TOML ↔ capnp pipeline (Phase 1)** (PR #9, `cloister-ae06f3`,
  [ADR-0025](docs/adr/0025-bidi-toml-pipeline.md)) — `cluster.toml`
  at the repo root is now the operator-facing source. `task cluster:toml`
  parses + validates against `ClusterSchema` (zod via schema-bridge)
  + renders `src/generated/cluster.ts`. Capnp stays the substrate
  schema authority. Lossless on the data layer; comments NOT preserved
  (P3 follow-up).

- **`cluster:toml` chains canonicalize** (PR #12, `cloister-fe891f`)
  — operator workflow is one verb. `task cluster:toml` now chains
  forward + reverse legs so `httpPort = 9999` lands as canonical
  `httpPort = 9_999` in one step.

- **`task done` pre-PR readiness gate** (PR #13, `cloister-0d5e0f`)
  — drop-in `done-rules/*.json` (mache smell-rules shape). Five
  seed rules; cargo-pin rule (PR #15) extended cleanly to six.

- **`/.well-known/interlace/index.json` epoch index** (PR #11,
  `cloister-c13fa5`, RECEIPTS.md §2.3) — discovery doc bumps to
  Interlace 0.2.0 + carries epoch list with per-epoch pubkey + §2.7
  compromise notices, projected from `TrustStore.listCaBundleEpochs()`.
  Backwards-compat with 0.1.0 readers preserved.

- **`lint:bundle-isolation` reads `cluster.ts` not `cluster.capnp`**
  (PR #10, `cloister-cf519b`) — post-ADR-0025, `cluster.toml` is
  authoritative + `cluster.ts` is the canonical derived artifact.
  Lint catches ADR-0013-violating bundles in `cluster.toml` even
  when `cluster.capnp` is stale.

- **schema-bridge emits `.strict()`** (PR #14, `cloister-cf2e6a`,
  skeptic N1 from `cloister-ae06f3`) — zod's default behavior
  silently drops unknown keys. `.strict()` rejects them at the
  boundary where schema-bridge is the source of truth.

- **`lint:cargo-pins` for ed25519-dalek tilde-pin** (PR #15,
  `cloister-9bfbf6`, ADR-0019 §15.7) — cargo-deny operates on
  resolved versions (Cargo.lock); the `~` vs `^` vs bare vs `*`
  shape is purely syntactic in Cargo.toml. Lint parses the string
  directly.

- **README §13.2 row split** (PR #16, `cloister-ff437f`) — the
  load-bearing-claims table's §13.2 row was a 470-char wall
  conflating request-side + response-side. Split into two; added
  "this is a summary; full prose lives at
  `docs/security/load-bearing-claims.md`" framing.

Plus ten **stale-close reconciliations** (work already on main; bead
just got reconciled): `cloister-e14804`, `cloister-1f249f`,
`cloister-99165e`, `cloister-d95f0d`, `cloister-ff3169`,
`cloister-dc21b3`, `cloister-d7a862`, `cloister-7cd202`,
`cloister-d7674e`, `cloister-906adf`.

### Shipped 2026-05-16

- **`CLOISTER_DO_PATH` env-var override** (PR #7, `cloister-addcdd`,
  [ADR-0023](docs/adr/0023-host-path-resolution.md)) — macOS
  unblocker for `task serve:local`. `scripts/emit-workerd-config.mjs`
  substitutes the resolved path into `dist/config.capnp`'s
  `do-storage` service entry at build time. No `sudo`, no firmlinks,
  no docker required.

- **`task image:run` composable OCI launcher + DO SQLite
  unencrypted-at-rest disclaimer** (PR #5, `cloister-a3681d`) —
  `image:run` chains image → image:load → docker run with `/data/do`
  as a named volume. Disclaimer added across GETTING-STARTED + ADR
  surface: vault ciphertexts ARE AES-GCM-encrypted; bead/trust/blob
  tables are not. Don't drop production-sensitive data into a dev
  install.

- **ADR-0024: `cloister/credential-isolation/v1` capability + STATUS.md
  tracking index** (PR #8) — first concrete capability spec under the
  substrate-as-kernel framing (`cloister-1b59a2`). Defines capability
  shape, wire protocol, identity model, audit invariants, injection-
  strategy union. `docs/STATUS.md` lands as the canonical reality
  index for "what's Shipped vs Drafted vs Blocked."

### Shipped 2026-05-13

- **leyline-sign-helper keystore federation + ResolveCache hardening**
  (PR #2, `fix/cloister-2a0faa`, beads `cloister-2a0faa`, `cloister-d95f0d`,
  `cloister-d9a3c6`, `cloister-da4a07`, `cloister-da87da`,
  `cloister-d7674e`) — host-side keystore now federates across
  `keychain://`, `op://` (1Password CLI), `security://` (macOS
  `/usr/bin/security`), and plain `https://` allow-list with byte-identical
  bytes from each backend. Six-specialist adversarial cycle (trust-root,
  dos, oracle, silence, isolation, replay friends + synthesis) ran inline:
  13 of 17 findings fixed pre-merge, 4 carry as follow-ups.
- **`ResolveCache` rewritten** (`cloister-d95f0d`, `cloister-d9a3c6`) —
  replaced `tokio::sync::OnceCell` with `tokio::sync::watch::channel` +
  `std::sync::Mutex` over a bounded `HashMap`/`VecDeque` pair. Two
  invariants closed: (a) **no panic on leader cancellation** — followers
  see `rx.changed().await → Err(_)` and bail with `HelperError::Internal`
  instead of hitting an `unreachable!()` (skeptic-friend P1); (b)
  **bounded growth** under unique-spec floods via FIFO eviction at
  `LEYLINE_SIGN_RESOLVE_CACHE_MAX` (default 1024). New testable entry
  `resolve_with<F, Fut>` separates wiring from the work-fn so unit
  tests can assert the singleflight contract directly.
- **`HelperError::KeystoreLocked` retired** (`cloister-da4a07`) — all
  keystore-side failures collapse to the §17.10 constant-time
  `NotFound` on the wire. Comment block on the removed variant
  warns future devs against re-introducing a distinct 503 (re-opens
  the §17.10 enumeration oracle); a `"keystore_locked"` outcome
  label remains on the operator-side `tracing` log only.
- **Coalescing test sharpened** (`cloister-da87da`) — the
  `concurrent_resolve_for_same_spec_*` HTTP-layer test was a
  wall-clock-budgeted shape check that would have passed even if
  singleflight regressed to N independent fetches. Renamed to
  `_smoke` (kept for HTTP-layer coverage); the actual invariant
  now lives in three unit tests on `ResolveCache` directly: real
  call-count assertion via `AtomicUsize` (16 concurrent callers →
  `counter == 1`), leader-cancellation no-panic, and bounded-flood
  size check.
- **Cargo feature split: `host` vs `host-extras`** — `host-extras`
  pulls in the OS-keystore federation (`keyring`, `secret-service`,
  `dbus-sys`), `host` is the lean default. `task verify` runs both
  feature shapes so the helper compiles + tests on linux-without-dbus
  builds where AGPL `secret-service` is not desired.
- **New env vars on the leyline-sign-helper** —
  `LEYLINE_SIGN_SIGN_ALLOW` (per-helper allow-list overlay for
  `/sign`), `LEYLINE_SIGN_OP_BIN` + `LEYLINE_SIGN_SECURITY_BIN`
  (subprocess paths for 1Password CLI and macOS `security`),
  `LEYLINE_SIGN_RESOLVE_TTL_MS` (positive-cache TTL; `0` disables
  caching), `LEYLINE_SIGN_RESOLVE_CACHE_MAX` (FIFO cap; default
  1024). All documented in ADR-0019 normative reqs 14–18.
- **ADR-0019 normative reqs 14–18** — env-var surface frozen for
  the pre-OSS release: `RESOLVE_CACHE_MAX` bound, `RESOLVE_TTL_MS`
  zero-means-no-cache semantics, subprocess-path overrides, allow-
  list overlay, host-extras feature flag.
- **CI hardening** (commits `7e4c3f1`, `7ef7c61`) — linux runner
  gained `libdbus-1-dev` + `pkg-config` so `keyring`'s
  `sync-secret-service` feature links; `dtolnay/rust-toolchain`
  pinned to `1.95.0` (matches `rust-toolchain.toml`) with a
  pre-warm step to stop the `rs:sign:host`/`rs:sign:wasm` parallel
  fan-out from racing rustup.

### Shipped 2026-05-12

- **Interlace 0.2.0 receipts (Phase 1)** (`cloister-ae713f`) — full
  TypeScript implementation of the six-piece arc. Server emit
  (Interlace-Receipt header on every authenticated 2xx), P-live verify,
  V-archival verify, SSE stream chain (open/close commitments with
  cryptographic pairing via `open_commitment_hash`), archival CA bundle
  endpoint, compromise notice mechanism. 104 new tests. Phase 1
  semantics: `RECEIPT_SIGNING_KEY` unset → no emission; peers verify-
  but-don't-enforce. Phase 2 cutover (peers fail-closed on missing
  receipts) is a future operator action, not a code change.
- **ADR-0018 Accepted** (`cloister-db99cd`) — notme co-location design
  with math-friend dual review synthesis. V8 isolate boundary trades
  memory-isolation for finer-grained policy expression; full
  prerequisite gate chain documented. Implementation gated on
  cloister-99165e + cloister-988589 + cloister-993bef Phase C.
- **ADR-0019 Accepted** (`cloister-98b693`) — sign-only trust-anchor-
  helper protocol. Cross-cutting prerequisite for ADR-0018 + ADR-0014
  v2b. Math-friend dual review synthesized: alg-substitution defense,
  opt-in pubkey return, base64url, 64 KiB MUST, 5s timeout, rate
  limit, ed25519-dalek pin, constant-time error shape, byte-hash-keyed
  SigningKey cache for zero-operator-action rotation propagation.
- **Lint-bundle-isolation gaps closed** (`cloister-988589`) — math-
  friend's 7 specific gaps fixed. New manifest fields
  (`holdsCredential`, `workerdServiceName`, `hypervisorRationale`),
  new Inv 5 (hypervisor-to-hypervisor wires must appear in
  cluster.capnp), Inv 1 extended to flag external-server-backed
  globalOutbound, Inv 3 requires non-empty hypervisorRationale for
  hypervisor-tier bundles. 9 new tests.
- **Threat model §2** — new row for the leyline-sign-helper binary
  trust root (per ADR-0019).
- **ADR-0020 Proposed + adversarial team chartered** (`cloister-1f249f`)
  — 7-role red-team rotation (dos-friend, oracle-friend, isolation-
  friend, replay-friend, trust-root-friend, silence-friend, synthesis-
  lead). Agent definitions in `~/github/jamestexas/agents/agents/`.
  Six specialists read-only; synthesis-lead owns the threat model.
  Origin: 5-why exercise surfaced pioneer-mode-under-resources-ops
  pattern across multiple surfaces.
- **dos-friend pilot dispatched** against `src/vault-store.ts` —
  4 findings: F1 unbounded RPC queue (`cloister-211b68`, open), F2
  identity propagation (`cloister-2140b5`, resolved by ADR-0021 below),
  F3 KEK rejected-promise cache (`cloister-2176e4`, **shipped**), F4
  credential-payload size cap (`cloister-21b5eb`, **shipped**).
- **F3 + F4 shipped in vault** (commit `4499f7c`) — `#getKEK` clears
  rejected promises with race-guard; `HelperKekSource.resolve` bounded
  retry (3 attempts, 100/250ms backoff + jitter, no 4xx retry);
  `validateCredentialPayload` enforces 32-header / 16 KiB / UTF-8-
  byte-counted caps at the input boundary before encrypt + SQL write
  can be triggered. 7 new adversarial tests.
- **ADR-0021 Proposed** — per-bundle vault DO instances. Closes the
  open identity-propagation question from `src/vault-store.ts:92-110`
  by implementing ADR-0013's documented binding-layer identity design
  (per-bundle `idFromName(bundleName)`) rather than adding new
  per-call signature or workerd-caller-name machinery. Gated by
  ADR-0018 (notme-as-bundle) landing. Layered-defense follow-on (per-
  call sig via ADR-0019 helper) noted but out of scope.
- **dos-friend F1 shipped** (commit `835816b`, `cloister-211b68`) —
  per-caller token-bucket budget + concurrency cap in vault DO.
  Math extracted as pure functions in `vault/src/rate-bucket.ts`
  (16 unit tests). DO-integration tests for Response-shaped paths
  in `test/vault-store.test.ts` (2 tests). Structured emit
  `vault.rate_limit_reject` for silence-friend's future audit hook.
- **trust-root-friend pre-merge gate** on PR #1 (cloister-99165e) —
  adversarial cycle 2026-05-12 surfaced 3 P1s + 3 P2s in the
  leyline-sign-helper. Merge held. Findings (one bead each):
  cloister-7aaab1 (/resolve byte exfil), cloister-7afedc (cross-UID
  loopback), cloister-7b5b9d (rate-limit wrong identity),
  cloister-7bb456 (binary integrity), cloister-7c2179 (CSRF simple-
  POST), cloister-7c737a (no-CL body cap bypass), cloister-7cd202
  (ed25519-dalek pin drift).
- **Threat model §15** — "Trust-anchor-helper attack surface" — 7
  new rows (§15.1–15.7) documenting each finding's invariant and
  closing playbook. Adversarial-cycle report at
  `docs/security/adversarial-cycles/2026-05-12.md`.
- **Failing tests on PR #1 branch** (`rs/crates/sign/tests/host_adversarial.rs`)
  — 5 tests that RED initially, each panic message points to a bead +
  threat-model row. PR CI now blocks the merge until they go green.
- **trust-root-friend cycle 1 fixes shipped on PR #1** (commits
  `de51d86` + `cb7ff50`): 5 of 7 findings closed code-side
  (§15.1 `/resolve` allow-list, §15.2 bearer-token auth, §15.3
  per-caller rate-limit, §15.5 strict Content-Type, §15.6
  RequestBodyLimitLayer, §15.7 ed25519-dalek pin). §15.4 (supervisor
  binary integrity) deferred as P2.
- **trust-root-friend cycle 2 verification** — re-dispatched after
  cycle-1 fixes. Headline NEW-1 (`cloister-9bd96c`, P1): supervisor
  templates were dropping operators into `AuthConfig::Disabled` =
  §15.2 restored for any operator following the install instructions
  verbatim. Closed same-cycle in commit `af794fb` via `--require-auth`
  fail-stop flag + `EnvironmentFile=`/`EnvironmentVariables` block in
  launchd plist and systemd unit. NEW-2 (P2, `cloister-9bee1f`) and
  NEW-3 (P3, `cloister-9bfbf6`) filed as non-blocking follow-ups.
- **Threat model §15.A** — cycle-2 per-row verification status +
  NEW-1/2/3 rows + "fix isn't done when code lands; done when the
  artifact operators follow enforces it" lesson captured.
- **PR #1 disposition: MERGE OK** for the trust-root surface. Other
  red-team specialists (oracle, isolation, replay, silence) queued
  for follow-up cycles.

### Arcs in flight

- **Cloister CLI in `rs/crates/cli/`** (`cloister-999532`) — Rust
  binary subsumes `scripts/cli-init.mjs`. Install/bundles/init/status
  subcommands. OCI-annotation-based tool installation per
  cloister-3a3b0d's CAS substrate.
- **External-consumer survey for notme's public surface** — ADR-0018
  prerequisite gate #5. Determines whether full co-location (this ADR)
  or Alternative 4 (split notme surface) is the right shape.
- **Joint benchmark** — `bead_create` burst + `cert_mint` on one
  workerd process. ADR-0018 prerequisite gate #6.
- **Receipts crypto TS → Rust-wasm port** (`cloister-9a1b72`) —
  attack-surface reduction follow-up to ae713f. P2; non-blocking.
- **TOML-derived config DX** (`cloister-277ae7`) — generate the three
  capnp files from extended wrangler.toml.

## [0.1.0] — 2026-05 (current)

The substrate baseline. Everything below is in `main` and gated by CI's
`task lint` + `task verify`.

### Hypervisor + cluster topology

- **v8-isolate hypervisor on `workerd`**. Same TypeScript bundle runs locally
  on `workerd serve` and on Cloudflare Workers in production.
- **Declarative routing** via `cloister.capnp`. Adding a route, backend, or
  bundle is a manifest edit; nothing in `src/` changes.
- **Per-tier bundle classification** per ADR-0011 — `hypervisor` (cloister-router,
  notme-identity, the singleton DOs) vs `cluster` (mache, rosary, ley-line-open).
- **Cluster runtime**: `task cluster:dev` (mac-native), `task cluster:up`
  (docker/podman/nerdctl compose). Boot-to-200-on-`/health` metric reported
  in `task cluster:test`.

### MCP face

- **`/mcp` Streamable HTTP** endpoint serves `bead_*`, `lsp_*`,
  `reparse`/`enrich`/`status`, and (with dynamic-tools) `mache_*`.
- **Sessionless protocol support** per SEP-2575 + SEP-2567 — cloister speaks
  both the current `2024-11-05` lifecycle and the next sessionless protocol
  concurrently. `MCP-Protocol-Version` header switches dispatch path. (`cloister-a35fdb`)
- **Spec-compliance test fixture** at `test/spec/fixture-mcp-server.ts` —
  asserts P-live verifier and V-audit invariants against both protocol versions.
- **MCP Registry** OpenAPI surface at `/.well-known/mcp-registry/v0.1/`
  exposes cloister's upstream catalog (`art.agentic-research/cloister/<id>`).
  Single-server lookup returns constant-time 404 for filtered-out backend
  kinds (`durableObject`, `serviceBinding`, `udsForward`). (`cloister-a30e40`,
  `cloister-ec7a52`)
- **Identity bridge** at `/.well-known/identity-bridge` — proxies WebFinger,
  Nostr NIP-05, OAuth2 client_credentials grant, OIDC discovery, JWK Set.
  (`cloister-c9922f`)

### Identity & trust

- **Interlace lease verification** in `src/routes/lease-middleware.ts` —
  full pipeline: header parse → clock-skew bound → wasm32 cert-chain verify
  → claims required → epoch + validity-window check → Web Crypto Ed25519
  request-sig verify → scope match → seen-nonces replay check → TrustStore
  RPC upsert. Active when `INTERLACE_ROOT_PUBKEY` is set; skipped when unset
  (deployment-binding granularity, not per-request bypass).
- **TrustStore + BeadStore + BlobStore** singleton/per-repo Durable Objects
  per ADR-0012. Cross-DO writes via ADR-0003 content-addressed handoff;
  `bead_create` orchestrator at `src/routes/bead-create-orchestrator.ts`.
- **Per-bundle credential namespacing** in CredentialVault DO — composite
  primary key `(subject_fp, service)` derived from `VerifiedLease.peerFp`,
  not from caller input. Cross-bundle write attempts fail at the SQL layer
  in addition to the binding layer. (`cloister-26546a`)
- **Pluggable KEK source** — vault DO resolves the KEK from a URL spec
  (`env://`, `file://`, `keychain://` via the kek-helper sidecar, etc.).
  macOS Keychain dogfood-validated end-to-end. (`cloister-268a01`)

### Wire codecs

- **leyline-net wire** at `src/wire/` — signed capnp manifests with AEAD;
  cross-implementation byte-equality maintained via test vectors and a
  Python reference implementation.
- **Wasm cert-chain verifier** — `rs/crates/sign/` compiles to
  wasm32-unknown-unknown; loaded by `src/wire/signet-verify.ts`. Build via
  `task rs:sign:wasm`.

### OCI distribution

- **`task image`** builds a distroless OCI image via melange + apko (Wolfi
  base). `task image:load` retags after apko's per-arch tar emit so
  `cluster.compose.yaml`'s bare `cloister:0.1.0` reference resolves.
- **OCI registry Phase 1** at `/v2/` — read-only pull path (manifests +
  blobs). Tags live in TrustStore's `registry_tags` table. (`cloister-cabd57`)

### Specifications + drafts

- **Interlace protocol** at `interlace-spec/0.1.0/` — FINAL. 6 test-vector
  files; Python ref impl passes the same 27 conformance vectors as
  cloister's runtime.
- **Interlace 0.2.0 draft** at `interlace-spec/0.2.0-draft/` — signed
  receipts amendment closing the §13.2 response-side non-repudiation gap;
  URL canonicalization (Option 5: sign path-suffix after operator-declared
  prefix); paired test vectors. Three rounds of math-friend review.
  Cloister's internal protocol — the rigor exists to make cloister itself
  defensible, not as a campaign to standardize externally.
  (`cloister-ae713f` + `cloister-aecd26` + `cloister-770464`)
- **MCP Proxy Server design note** at `docs/mcp-seps/SEP-XXXX-mcp-proxy-server-formalization.md` —
  internal design documentation. Describes what a first-class MCP Proxy
  Server data-layer concept could look like (a `proxy` capability +
  `proxy/upstreams` introspection RPC). Cloister implements this shape
  as a working prototype. No upstream submission planned — per the MCP
  SEP guidelines (modelcontextprotocol.io/community/sep-guidelines),
  protocol changes derive from community + working-group consensus, not
  from cold spec drops. Kept here so the design rationale survives.

### Substrate properties (load-bearing)

- **§9.4 constant-time 404** at the disclosure endpoint — verified via
  `docs/perf/2026-05-10-disclosure-endpoint.md` bench-pinned at 60µs
  post-fix (was 17× delta pre-fix).
- **Slice-grant via V8 isolate + service-binding-as-syscall** per ADR-0013.
  19-case prompt-injection demo at `test/security/prompt-injection.test.ts`.
- **Substrate-property lint** (`scripts/lint-bundle-isolation.mjs`) — enforces
  ADR-0013 invariants at manifest level (no `globalOutbound` on cluster-tier;
  credential bindings only on the allow-list; every bundle declares a tier;
  cluster-tier bindings must have matching wires). (`cloister-ac30e7`)

### Build + CI

- **`.npmrc`** pins `package-import-method=hardlink` for pnpm. Without it,
  pnpm's default `auto` silently falls back to copy mode on macOS APFS;
  fix saves ~400MB per worktree (verified empirically).
- **`task ci`** mirrors GitHub Actions exactly (`task lint` + `task verify`).
  `scripts/git-hooks/pre-push` available for opt-in local enforcement.
- **CI drift gate** for interlace-spec vectors at
  `.github/workflows/interlace-spec-drift.yml` — pinned SHA-256 set
  refuses silent vector mutations. (`cloister-af1290`)

### Documentation

- README load-bearing claims table is honest about §13.2's current state
  (response-side non-repudiable only at Phase 2 cutover of receipts impl).
- ADRs 0001–0017 cover every substrate decision. ADR-0017 documents the
  workerd-config generator rationale (so reviewers don't keep asking why
  `[[wasm_modules]]` doesn't work).
- Navigability READMEs at 9 subsystem directories. (`cloister-be36ea`)
- MCP-client onboarding at `docs/integration/mcp-client.md`.

### Known gaps (the OSS-launch caveat list)

- **`mache_*` / `lsp_*` tools/list** is empty against `task cluster:up` —
  cloister-router doesn't complete the spec-mandated `notifications/initialized`
  handshake with upstream MCP servers. Tracked as `cloister-91e5d4`; fixed by
  Phase 1 of the spec-alignment arc (`cloister-a3ae4c`).
- **§13.2 chain-completeness** is currently honest-actor-at-admission only on
  the response side. interlace-spec 0.2.0 receipts close the gap; spec text
  complete, **cloister-side implementation Phase 1 shipped 2026-05-12**
  (`cloister-ae713f`, commit `a0d3fd3`) — emit-but-don't-enforce mode.
  Phase 2 cutover (peers fail-closed on missing receipts) is an operator
  action (flip `RECEIPT_SIGNING_KEY` env), not a code change. (Self-attested
  via three rounds of LLM adversarial review — no third-party cryptographic
  audit has been performed.)
- **Notme runs as a separate workerd process**. Co-location into
  cloister-router's workerd (`cloister-db99cd`) — ADR-0018 **Accepted
  2026-05-12** with math-friend dual review synthesized. Implementation
  gated on `cloister-99165e` (Rust helper binary) + `cloister-988589`
  (lint gaps, shipped) + `cloister-993bef` Phase C (sign-only helper
  available as opt-in) + external-consumer survey.
