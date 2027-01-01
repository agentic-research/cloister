---
title: "ADR-0042: Turnkey local harness run (`task harness:dev`): dev-mode seams for the credential-isolation plane"
status: Accepted (2026-12-30)
date: 2026-07-07
---

# ADR-0042 — Turnkey local harness run (`task harness:dev`): dev-mode seams for the credential-isolation plane

- **Tracking bead:** `cloister-caab2d` follow-on (turnkey run — file a dedicated bead when rsry MCP is reachable)
- **Pairs with:**
  - ADR-0040 (harness-in-cloister — this makes L1 *runnable*, not just declared)
  - ADR-0013 / ADR-0024 (the vault proxy + `credential-isolation/v1` this drives)
  - ADR-0007 (the Interlace lease the run must present)
  - ADR-0014 / ADR-0019 (KEK source + sign-only helper — the same "dev relaxes the source, not the shape" discipline)
  - ADR-0039 (local DO-at-rest security — the vault this seeds)

## Context

ADR-0040 established cloister as the credential plane for agent harnesses, and
`cloister-caab2d` shipped the lease-signing shim + a real-gate proof. But the
end-to-end run is **proven, not turnkey**: a developer cannot yet point Claude
Code / Codex at cloister and go. Four pieces require operator setup that has
**no path today**:

1. **A lease cert** — the shim's `CertSource` v1 reads a dev cert from env, but
   nothing *produces* one. Production mints via notme (`cloister-c3c7b9`).
2. **A CA bundle** — `verifyAndUpsertLease` verifies the cert against a bundle
   fetched by an injected `BundleFetcher`, hardcoded in `defaultLeaseVerifier`
   to `notmeBundleFetcher`. Local dev has no notme.
3. **Credential ingestion** — the vault DO has `putCredential`, but **no
   operator-facing route or CLI** puts a key into it. The Gap-2 test only works
   via the in-memory test seam.
4. **Authz opt-in** — `defaultAllowedSubs = []` (deny-all by design); the
   caller's `peerFp` must be opted in.

None of these should require standing up notme for a laptop run. But three of
the four are **trust-boundary surfaces** (cert issuance, CA-bundle trust,
credential ingestion), so a turnkey path must relax them *without* opening a
surface that could exist in production. Hence this ADR (per the repo rule:
trust-boundary changes get a numbered ADR first).

## Decision

Ship **`task harness:dev`** — a one-command local run — built as **one system
with the dev/production difference behind seams**, selected by a single
`CLOISTER_MODE=dev` flag. Dev is *never* a fork of the code; it is a different
implementation behind the same interface, the way `CertSource` already splits
env-cert (dev) from notme-mint (prod).

| Seam | Interface | Dev impl (`CLOISTER_MODE=dev`) | Prod impl |
|---|---|---|---|
| Identity | the shim's certificate source (`src/harness-shim/certificate-source.ts`) | the run's authority, a **dev master** held in the run's memory, issues a lease cert each time the shim asks for one (amended 2026-12-23, below); `DEV_CA_MASTER` = its master | a program the shim runs that asks notme (`HARNESS_SHIM_CERTIFICATE_COMMAND`, ADR-0040, amended 2026-12-23; `cloister-c3c7b9`) |
| CA bundle | `BundleFetcher` | **static dev bundle** built from the dev master (`{epoch, keys:{active: devMaster}, keyId}`), no notme fetch | `notmeBundleFetcher` |
| Key → vault | `CredentialIngest` (new) | **boot-time seed**: the vault DO ingests a `DEV_VAULT_SEED` entry via existing `putCredential` — in-boundary, no external write route. The calls it proxies wait for the seed, and one that was not stored is tried again at the next call (amended 2026-12-24). *The seed is gone: a run gives the key as the binding its service names (amended 2026-12-29, [below](#a-run-gives-its-key-as-a-deployment-does-amended-2026-12-29))* | designed ingestion surface (future ADR) *(ADR-0058, amended 2026-12-29: a secret of the deployment's)* |
| Authz | `defaultAllowedSubs` | dev **overlay** sets the target service's subs to the dev `peerFp` (not committed to the shared `cluster.toml`) | operator-managed |

`task harness:dev` orchestrates: mint the dev master+cert → write the dev env
(`CLOISTER_MODE=dev`, `INTERLACE_ROOT_PUBKEY`, static bundle, `DEV_VAULT_SEED`,
authz overlay) → boot `serve:local` + the shim → print the
`export ANTHROPIC_BASE_URL=…` line. After that, running a harness in cloister is
one command. *Amended 2026-12-23: a run makes its certificate authority in
place of minting a cert, and the shim asks it for each one (below).*

### The load-bearing safety rail

Every dev relaxation — dev master, static bundle, boot seed, authz overlay — is
gated behind the single `CLOISTER_MODE=dev` flag, and:

- **A lint guard (`lint:no-dev-mode`) fails the strict gate if any production-
  tier artifact enables a dev-mode seam.** `CLOISTER_MODE` must be unset/`prod`
  in every committed prod config; the dev bundle / seed env vars must not appear
  in any `hypervisor`/`cluster`-tier bundle. Dev convenience is structurally
  incapable of shipping.
- **Dev key material is ephemeral** — the dev master + cert + ephemeral key are
  generated per run into a gitignored dev dir (or `.env.local`), never
  committed. *(Amended 2026-12-22: into a directory of the run's own, outside
  the checkout; see
  [What a run gives the gateway](#what-a-run-gives-the-gateway-amended-2026-12-22).)* The static bundle is dev-only; production always fetches from
  notme + verifies the signature.
- **The pipeline is otherwise real.** Dev changes only the *source* of the cert,
  bundle, and credential — the cert-chain verify, Ed25519 request-sig check,
  scope match, replay ledger, and vault AEAD are the same code paths production
  runs. A dev run that passes proves the real gate, not a bypass.

This is the same principle as ADR-0007's rejection of `INTERLACE_DEV_BYPASS`:
**no per-request bypass.** Dev mode relaxes *where the trust roots come from*
(local, ephemeral) at deployment-binding granularity — it never weakens the
per-request verification.

**The rail reads each configuration by its parser (amended 2026-12-09).** It
had matched each file's text against one pattern, which a binding written over
two lines, or one whose text is a constant, passed. It reads now:

- `config.capnp`, the workerd config the gateway image ships, as `capnp eval`
  gives it, with the bindings `gen/emit-workerd-config.mjs` writes into it
  (since [ADR-0090](0090-the-gateway-runs-what-its-cluster-directory-declares.md),
  the template of the config `cloister cluster generate` renders, with the
  bindings the render writes). A
  Worker sees a variable only through a binding. A `CLOISTER_MODE` binding
  must be the text `prod`, so one that takes its value from the process
  environment (`fromEnvironment`) is refused, and the environment a placement
  gives the gateway's process cannot set it.
- `wrangler.toml`: the vars of each environment, and `keep_vars`, which it
  refuses because it keeps the vars set in Cloudflare's dashboard on each
  deploy.
- The env rows of every bundle in each cluster this repository ships: its own
  `cluster.toml` and each recipe's.

The dev seams' inputs are the keys named `DEV_*`, and the rail refuses one with
any value, in any bundle whatever its tier: a tier is what the operator
declares, and a wrong one should not hide a key. The rail used to admit an
empty value, and its list of the keys lacked `DEV_PASSTHROUGH_SERVICES`. A
Cloudflare secret is kept outside the repository, and the rail cannot read it. `lint/test/no-dev-mode.test.mjs` holds the rail, and
[ADR-0081](0081-cloister-is-a-core-drivers-and-features.md) §2 cites it for
the scope of guarantee 4.

### What a confined run may reach (amended 2026-12-21)

A run is served from trees outside its confinement. `wrangler dev` runs the
gateway from the cloister checkout, and each companion Worker from the
directory its `CLOISTER_WORKER_DIR_*` variable names (a `[[services]]` row of
`wrangler.toml`). Each tree holds what the custody this ADR builds keeps from
the agent:

- `.dev.vars`, where the run writes the dev CA's master and, in custody mode,
  `DEV_VAULT_SEED`, which carries the provider's key *(amended 2026-12-22: a
  run writes them outside the checkout, in a directory no grant reaches; see
  [What a run gives the gateway](#what-a-run-gives-the-gateway-amended-2026-12-22))*;
- `.env.local`, which holds the vault's key and the rest of the local
  configuration;
- `.wrangler/`, the Worker's stored state, the vault's sealed credentials among
  it;
- the Worker's source, which `wrangler dev` reloads when a file it bundled
  changes, so a write there is code the gateway runs with its keys.

`task harness:dev` granted the checkout itself (`--repo "$PWD"`), and a run
given no root granted the directory it was started in.

So no grant of a confined run reaches a tree it is served from: a grant is not
the tree, does not lie inside it and does not hold it. Every grant is held, not
only the roots a command names: the system directories every confined run is
given, the harness's runtime, state and install directories, its config file
and skills store, and the run's scratch directory, which are the one list the
policy writes (`runFilesystem` and `withheldOverlaps`,
`cli/lib/harness/run-filesystem.mjs`). A path is read as the kernel reads it
when it applies a grant: every link followed, and each directory known by its
device and inode, so a link to the checkout, or its name in another case on a
volume that ignores case, is the checkout. A path that does not exist yet is
placed by its nearest ancestor that does.

- A root the command names that reaches a tree is the command's error: a run
  and `cloister run --dry-run` refuse it alike, with exit 2.
- Any other grant that reaches one is the machine's, a checkout beneath a
  directory every run reads, say. A run refuses it before it mints anything,
  with exit 2, and the dry run, which describes the machine, reports it under
  the grants it lists.

A run grants only the roots it is given: none is assumed, and
`task harness:dev` passes its arguments to `cloister run`, which requires
`--repo`. An agent that works on cloister itself works in a checkout of its
own (`git worktree add`), and the run is served from this one. A harness
executable whose path a run cannot resolve is refused, since its install tree
is a grant the run could not hold to the rule; it had been left out of the
policy without a word.

The agent's scratch directory, its `TMPDIR`, was `.harness-scratch` in the
checkout: one directory every run shared and none removed, inside the tree
that serves the run. Each run now makes its own beneath the system's temporary
directory, `cloister-run-<uuid>`, readable by its user alone, when the agent
starts, and removes it once the agent has ended. The removal follows no link
it finds there, since the agent wrote the tree, and waits for the agent, so
nothing writes the tree while it is walked.

What a path lies beneath is read along its own ancestors, so a tree mounted a
second time beneath a grant (a bind mount, a firmlink on macOS) is not found
there. The dry run does not resolve the harness, so it does not hold the
install tree. `cli/test/harness/checkout-roots.test.mjs` holds the rule, and
`cli/test/harness/run-scratch.test.mjs` the scratch directory.

### What a confined run's identity commits to (amended 2026-12-22)

A run's dev identity commits to a confinement/v1 document, and
`cloister-harness` checks the commitment before it confines (confinement/v1
§8). The document was a profile of the run, built from the number of roots
it was given: its paths were symbolic (`/run/cloister/workspace/`, `state/`),
so its digest did not change with the repositories a run named, and the
sandbox applied a second list, nono's capability manifest, which nothing
compared with it. The second list granted what the document left out: the
system directories every run reads, the harness's install tree, skills
store, config file and runtime directory, and the run's scratch directory.
And the document granted a host on loopback, every port of it, where the
sandbox let the agent dial one port.

The document is now the one declaration, as ley-line-open's ADR-0035
(decision 1) makes it for its runtime: the rules applied and the digest
committed are projections of one object.

- `confinementManifest` (`cli/lib/harness/launch.mjs`) writes it from the
  run's grants, each by the path the kernel resolves, every link followed
  (`canonicalGrants`, `cli/lib/harness/run-filesystem.mjs`): a directory
  with a trailing slash and a file without, as ley-line-open's runtime reads
  §2, a read grant as its path and a read-write grant as
  `{"path": …, "mode": "rw"}`. Two grants that resolve to one path are one
  entry, read-write if either is. Its `network` is the shim's port as
  `connectLocal`, which the agent may dial and may not bind.
- The policy carries the document and no nono manifest, and
  `cloister-harness` compiles it into the rules it applies
  (`capabilities_from_manifest`), as ley-line-open's runtime compiles one
  (`compile_capabilities`,
  `ley-line-open:rs/ll-open/runtime/src/backends/libkrun/confinement.rs`): a
  directory through nono's `allow_path`, a file through `allow_file`, and
  `connectLocal` through `proxy_only`. It refuses a path the kernel resolves
  to another, since nono grants the path it resolves to, a dimension it does
  not apply (`allowHosts`, which nono cannot filter by host, `port`,
  `credentialSource`, `unixSocket`), and a second loopback port.
- The policy's `credential` field, which no run wrote, is removed: a
  credential the sandbox put in the agent's environment would be a
  dimension the document did not state.
- A run mints its identity once its document is built, so the digest names
  the run's own directories, its scratch directory among them, and differs
  from run to run. Nothing compared one across runs: each run mints its own
  identity, and the gateway reads no confinement digest. A reader of the
  certificate reads the document with it.
- A run with `--no-sandbox` confines nothing, so its identity commits to no
  document: the minter is given none.
- The policy named three directories to deny (`~/.ssh`, `~/.aws`,
  `~/.config/gcloud`). nono's library builds its rules from grants alone,
  and leaves deny rules to its command line, so the denial was never
  applied, and a v1 document has no denial to state. Those directories are
  held as the trees a run is served from are: no grant is one, lies inside
  one or holds one. A root the command names that reaches one is the
  command's error, and any other grant that reaches one refuses the run
  before it mints.

`cli/test/harness/confinement-shape.test.mjs` holds the document to the
grants and to the pinned schema, and the crate's own tests hold each
refusal of `capabilities_from_manifest`.

*Amended 2026-12-23: the run's authority, below, hashes the document in
memory, and every certificate it issues commits to it; the certificates of a
run with `--no-sandbox` commit to none.*

### What a run gives the gateway (amended 2026-12-22)

A run wrote what it gives the gateway into `.dev.vars` in the checkout: dev
mode, the dev CA's master, and in custody the vault's seed with the
provider's key. Named no file, `wrangler dev` binds `.dev.vars` when one
exists and `.env` and `.env.local` otherwise, so the run's file dropped every
value of `.env.local`, the vault's key among them, and a `.dev.vars` a run
left behind put a later `task dev` in dev mode. The seed was a JSON text
inside double quotes, and wrangler's reader does not unescape a quote, so
the gateway could not parse what it read. `--setup-only` kept the file.

- **Every launch names the files `wrangler dev` binds**, by absolute path
  (`--env-file`; `cli/lib/dev/wrangler-env-files.mjs`), a later file's value
  over an earlier one's: `task dev` and `task cluster:dev` the checkout's
  `.env.local`, and a run `.env.local` and then a file of its own. Each sets
  three of wrangler's settings over the operator's environment,
  `CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=true`,
  `CLOUDFLARE_INCLUDE_PROCESS_ENV=false` and an empty `DOTENV_KEY`, so
  wrangler binds the files it is named, as they are written, and no variable
  of its own process: where `DOTENV_KEY` is set, dotenv reads an encrypted
  vault, `<file>.vault`, in a file's place. A file wrangler is named can set
  `DOTENV_KEY` before it reads the next, so a launch refuses a file with a
  vault beside it *(amended 2027-01-01: wrangler 4.177.0 reads no vault,
  whatever `DOTENV_KEY` holds, so a launch sets the first two alone and
  refuses no file for what stands beside it)*. wrangler also loads each into
  its own environment, which it starts workerd with.
- **Each file a launch names exists** (amended 2026-12-24). Node reads the
  files too, before wrangler starts: it looks for `--env-file` among a
  program's arguments as well as its own, takes `NODE_OPTIONS` from each file,
  and ends with status 9 at one that does not exist. So a launch refuses to
  name a missing file. `task dev` and `cloister run` need the checkout's
  `.env.local`, and say what writes one. `task cluster:dev` and the cold-start
  bench need none. Where the checkout holds none they name an empty file,
  `/dev/null`, since wrangler named no file binds the ones above, and
  `task cluster:dev` says so in its plan.
- **The run's file is its own.** It is `gateway.env`, readable by the
  operator alone and created only where none exists, in a directory of the
  run's own, `harness-runs/<uuid>`, beneath cloister's state directory
  (`~/.local/state/cloister`, or `$CLOISTER_STATE_DIR`), outside the
  checkout. The run removes the directory when it ends, when its setup fails
  once the directory is made, and under `--setup-only` once the setup has
  been checked. No grant of a confined run reaches `harness-runs`: it is held
  as the trees a run is served from are, and a `--repo` that holds it is
  refused, pointing at `CLOISTER_STATE_DIR` to move it.
- **The sandbox's policy is written there too** (amended 2026-12-24), as
  `policy.json`, for the operator alone to read. A run wrote it in the
  checkout, as `.harness-policy.json`, and added it to the paths its teardown
  removes once it was written, so a stop while the run's authority issued the
  certificate the policy carries left it there: the teardown had removed those
  paths by then. The run looks for a stop once it has the certificate, before
  it writes, and all it writes for the processes it starts is in its own
  directory, which goes whole, so no list says what to remove. The run removes
  the directory while those processes end, so a run killed outright then
  leaves less, and again once they have ended: a `wrangler dev` asked to end
  as it starts may write there first.
- **The run writes every dev-mode name the gateway reads**: `CLOISTER_MODE`
  and each `DEV_*` name TypeScript's checker finds the gateway's code
  reading, one its mode does not use empty, which the gateway reads as
  unset. So a dev-mode value in `.env.local` never reaches a run.
- **A value reaches the gateway as written.** The seed is the JSON the vault
  parses *(gone since 2026-12-29)*, and each value is written as wrangler's
  reader reads it back:
  single-quoted with each `$` escaped, or in backquotes when it holds a `'`.
  A value that reader would read as another is refused before anything is
  minted, naming the variable and never the value: a lone surrogate, a NUL,
  which no environment holds, a carriage return, a trailing backslash, or
  both quotes.
- **A `.dev.vars` in the checkout is refused** by `task dev`, `cloister run`
  and `task lint` (`config:check`), naming the file and nothing in it. No
  launch reads one, but a `wrangler dev` started by hand binds one in place
  of `.env.local`, and an older run's may hold its key.

`cli/test/dev/wrangler-env-files.test.mjs` holds the files and the settings
to wrangler's own reader, through `getPlatformProxy`, which binds a Worker's
variables as `wrangler dev` does, in a workerd it starts and stops: every string of
`cli/test/fixtures/awkward-strings.mjs` and of dotenv's syntax the writer
accepts is bound as written, and the refused ones are the ones it cannot
carry. It also starts wrangler by the command line a launch writes, which Node
reads first, in a checkout with an `.env.local` and in one without.
`cli/test/harness/run-variables.test.mjs` holds the names, the
values, the file's modes and place, and the refusals.

### What dev bootstrap writes (amended 2026-12-22)

`cloister dev bootstrap` read `.env.local` with a reader of its own, which cut
each line at its first `=`, and wrote the file again from what it read: a line
dotenv reads as `NAME: value`, a value over several lines past its first, and
every comment went. It wrote its own vault key source over the file's
(ADR-0014, amended 2026-12-22), the authority's key over the file's when
`INTERLACE_PUBKEY_REFRESH` was set, and the key's fingerprint over an
`INTERLACE_ACTOR_FP` that differed.

- **It reads the file as `wrangler dev` binds it**: with the checkout's own
  wrangler, by the function `wrangler dev` binds with (`getVarsForDev`), in a
  process of its own given the launch's settings (`wranglerReads`,
  `cli/lib/dev/wrangler-env-files.mjs`). The file's text reaches that process
  as its standard input, a file under no name, and the values come back over
  a pipe, so neither is written where a name reaches it. It passes wrangler
  no `secrets`, as `wrangler dev` passes none on a config that declares none:
  given them, wrangler binds the names they list alone, from its own
  environment as well as the files. The checkout's `wrangler.toml` declares
  none.
- **It adds what the Worker needs and the file does not set, and changes
  nothing the file sets.** It appends, after what the file holds, what
  `envFileText` writes, and first reads the file with the addition: it writes
  only when wrangler reads every value as before, each added one as written,
  and nothing more, since a file's last line can read otherwise once a line
  follows it. A file it makes is readable by its owner alone, and it narrows
  the mode of one that is there to its owner's.
- **A value the Worker cannot use is named, never shown, and nothing is
  written**: a vault key source or key set empty, a key the runtime cannot
  read, a fingerprint the runtime refuses or that is not the key's, and
  `INTERLACE_PUBKEY_REFRESH`, which is retired: to fetch the key again, the
  operator removes it and the fingerprint from the file.

`cli/test/dev/bootstrap.test.mjs` holds the plan and the file, read with this
checkout's wrangler.

### A run's certificate authority (amended 2026-12-23)

A run's identity was one certificate, minted before the run started by a Rust
example of the cas crate through `cargo`. A run now makes an authority of its
own, which issues a certificate each time the shim asks for one.

- **The authority** (`devAuthority`, `cli/lib/harness/dev-authority.mjs`) is
  made once the run's plan is resolved: an Ed25519 master that Web Crypto
  makes with a private key it cannot export, held in the run's process and
  written nowhere. The run gives the gateway its public key as the dev CA's
  master (`DEV_CA_MASTER`), the epoch every run's authority carries
  (`RUN_EPOCH`, 1) as `DEV_CA_EPOCH`, and the fingerprint every certificate
  claims as `DEV_ALLOWED_SUBS` *(and, since 2026-12-24, when it made the
  authority, as `DEV_CA_ISSUED_AT_MS`; since 2026-12-31 the fingerprint is
  `DEV_RUN_PEER`: below)*.
- **Each certificate** names a key pair made when it is issued, has a serial
  of its own, and is valid from the second it is issued for the gateway's
  declared maximum, `[gateway.policy].maxCertLifetimeSeconds` (300 seconds
  unless declared), and no longer. Its scope is `*`, as the minter's was
  (ADR-0007). A confined run's certificates each commit to its confinement
  manifest, which the authority hashes in memory with LLO's BLAKE3, in the
  CAS wasm the gateway runs (`confinementDigest`), so no manifest is written
  for it.
- **The shim asks for each one.** The run starts the shim with a Node IPC
  channel and answers each request on it, in order, with a certificate
  issued then, or with why none was issued (`serveCertificates`,
  `cli/lib/harness/launch.mjs`; `src/harness-shim/certificate-protocol.ts`).
  The shim asks when the certificate it holds would not stay valid for the
  `MAX_CLOCK_SKEW_MS` (60 seconds) a signed request may take to reach the
  gateway (ADR-0040, amended 2026-12-23). The sandbox is given one of the
  run's certificates in the policy, and checks its commitment (§8), which
  every certificate of the run carries.
- **A maximum the shim cannot sign within is refused.** A certificate valid
  for 60 seconds or less is one the shim can sign with only in the second it
  was issued, so a run, and its dry run, refuse a declared maximum of 60 or
  less, naming the field, before anything is made
  (`runCertificateLifetime`).
- **The certificate's bytes are LLO's.** `cli/lib/harness/lease-certificate.mjs`
  writes the certificate `leyline_sign`'s test minter writes
  (`mint_test_cert`): `test/helpers/lease-cert.test.ts` holds it byte for
  byte to LLO's golden certificate, and `test/wire/run-certificate.test.ts`
  reads a run's certificate with LLO's wasm verifier, as the gateway does,
  and gets back the claims it was issued with. The Rust minter is removed
  (ADR-0084, amended 2026-12-23).

`cloister run --setup-only` makes the authority, has it issue a certificate
and writes the run's variables, then removes what it wrote.

`cli/test/harness/dev-authority.test.mjs` holds each certificate's bytes,
key, window, serial and fingerprint, the lifetimes the authority refuses, and
the digest to every case of LLO's confinement vectors.
`cli/test/harness/shim-certificates.test.mjs` holds the run's answers, and
`cli/test/harness/describe-run.test.mjs` the refusal of a maximum of 60
seconds and the acceptance of 61. `test/routes/vault-proxy-dev-mode.test.ts`
sends the gateway's lease pipeline a request signed with a certificate a
run's authority issued.

### What a run's host processes are started with (amended 2026-12-23)

A run starts processes on the host beside the harness: the gateway's
`wrangler dev`, a `wrangler dev` for each companion Worker it has a directory
for, the harness shim, and `cloister-harness`, which confines the harness and
execs it. Each was started with the operator's environment, from which
wrangler, Miniflare, workerd and Node each read settings of their own, and
Miniflare starts workerd with wrangler's. Each is now given the environment
the run states for it, and no other variable of the operator's environment
(`cli/lib/harness/environment.mjs`):

- **The shim** is given its settings alone (`shimEnvironment`,
  `cli/lib/harness/launch.mjs`): its port, the gateway's address, and in
  audit the setting that keeps the caller's authorization. Those are the
  only variables it reads (ADR-0040, amended 2026-12-23).
- **`cloister-harness`** is given the variables its policy keeps that the
  operator's environment holds, each as it holds it (`keptVariables`). Those
  are the only variables it reads, and it gives them to the harness with the
  values the run sets (ADR-0064, amended 2026-12-22).
- **Each `wrangler dev`** is given what every harness keeps
  (`KEPT_EVERYWHERE`) and `XDG_CONFIG_HOME`, so it reads the configuration
  the operator's wrangler reads; `SSL_CERT_FILE` and `SSL_CERT_DIR` when the
  operator sets them and not empty, as `task serve:local` hands them on
  (`trustedCertificateVariables`, `cli/lib/cluster/trusted-certificates.mjs`;
  ADR-0013, amended 2026-12-20); `TMPDIR`, `TMP` and `TEMP`, a directory of
  the run's own, where Miniflare keeps its files; `WRANGLER_REGISTRY_PATH`,
  a dev registry of the run's own, so a run's Workers find each other and
  no other `wrangler dev` on the host; and settings for no usage metrics, no
  error report, which wrangler asks for at the terminal, the harness's
  during a run, no `cf` object fetched, as the worker tests have it, no
  banner, which asks the npm registry for a newer wrangler, and no log file
  (`WRANGLER_RUN_SETTINGS`; `wranglerEnvironment`), and since 2027-01-01 for
  no local explorer (below). The gateway's is also
  given the settings that it bind the files the run names
  (`ENV_FILE_SETTINGS`, above); a companion binds what its own checkout
  gives `wrangler dev`. Both directories are made by the run's setup in its
  own directory, readable by the operator alone, and removed with it.
- **Each `wrangler dev` is the one installed for its directory**, found as
  Node finds a package (`wranglerBin`, `cli/lib/dev/wrangler-bin.mjs`), and
  run by its bin with the Node that runs cloister, as the image's build runs
  it (`gen/emit-workerd-code.mjs`), so no package manager starts between
  them, reading settings of its own from the environment. A companion
  directory with no wrangler installed, or with no config for it (amended
  2026-12-24, below), is reported `[not connected]` and not started, as one
  with no directory is; a checkout with none refuses the launch, naming
  `cloister install`. `cloister dev serve` starts the checkout's wrangler the
  same way, with the operator's environment, and so does `task cluster:dev`
  (`dev/cluster-dev.mjs`) the wrangler of each Worker it runs, the gateway's
  and notme's *(amended 2026-12-24)*. It skips a Worker whose directory has
  none installed, as it skips a bundle whose binary is not on `PATH`, and
  `CLUSTER_DEV_BIN_<BUNDLE>` names another program for either.

A run passes no other variable. A list of variables an operator names for a
run's processes is open until a run needs one.

`cli/test/harness/environment.test.mjs` holds each environment's values
exactly, and `cli/test/harness/run-ends.test.mjs` what a run starts each
process with, from an operator's environment that holds what wrangler,
Miniflare, workerd and Node read. `cli/test/harness/run-wrangler.test.mjs`
starts the checkout's wrangler with the environment a run states, on a
Worker of its own: it serves the Worker, keeps Miniflare's files in the
run's directory and records the Worker in the run's registry, a variable
Node reads reaches no process, and on Linux each workerd it starts holds no
other variable of the operator's. `cli/test/dev/wrangler-bin.test.mjs` holds
the lookup to Node's resolver, and `dev/test/cluster-dev.test.mjs` which
wrangler the cluster launcher starts for each Worker.

### A run's authority signs its gateway's receipts (amended 2026-12-23)

A receipt is signed with the master of the authority whose certificates the
gateway trusts (RECEIPTS.md §2.1). A deployed gateway's is notme's, which
signs through its `ReceiptSigner` entrypoint (`NOTME_RECEIPTS`). A run's
gateway trusts the run's authority (above), whose master the run's process
holds and cannot export, so the run signs its gateway's receipts, as notme
signs a deployed gateway's, by the same contract: the facts a commitment
carries, and a signature over a commitment it checks first.

- **The authority signs a commitment and nothing else.** The run's authority
  signs with its master the bytes the gateway sends when they are a
  commitment as RECEIPTS.md §2.1 writes one, read by the gateway's own reader
  (`decodeCommitment`, `src/wire/receipts.ts`): canonical CBOR (RFC 8949
  §4.2) of a map with the eight keys a commitment requires, each of its type
  and length, and an optional key only in the form §2.1 gives it
  (`signReceipt`, `cli/lib/harness/dev-authority.mjs`). It makes the checks
  notme's signer makes (`validateCommitment`,
  `notme:worker/src/receipts/commitment.ts`), in its order, each refusal named
  by notme's code: the status is 2xx (`STATUS_NOT_2XX`); the time is within
  the lease's skew bound of the run's clock (`MAX_CLOCK_SKEW_MS`, 60 s;
  `TIMESTAMP_OUT_OF_RANGE`), which §2.2.1 step 12 holds a receipt to; the
  actor fingerprint is the SHA-256 of the master's public key
  (`ACTOR_FP_MISMATCH`), the epoch is `RUN_EPOCH` (`EPOCH_MISMATCH`), and the
  commitment names no delegation, since the run's authority derives none
  (`DELEGATION_MISMATCH`). Bytes the reader does not read as a commitment are
  refused as `NOT_A_COMMITMENT`, with the reader's reason. The reader reads no
  bytes but the ones `encodeCommitment` writes for what it read, so no byte
  signed says what the checks did not read. (Amended 2026-12-26: the signer
  compared the two itself, and refused a difference as `NOT_CANONICAL`. A time
  past 2^53 ms was the one there could be, since the reader rounded it, and
  RECEIPTS.md §2.1 now has a reader refuse one.) A
  certificate the master signs is a DER `SEQUENCE` (`0x30`), and a
  commitment it signs a CBOR map of eight or nine keys (`0xa8`, `0xa9`), so
  no commitment is a certificate's bytes.
- **The run serves it on loopback.** Once the authority is made, and before
  the gateway's variables are written, the run listens on `127.0.0.1` at a
  port the system gives it (`serveReceiptSigner`,
  `cli/lib/harness/receipt-signer.mjs`), and answers two requests:
  `GET /receipt-facts`, with the actor fingerprint and epoch a commitment
  carries, as notme's `receiptFacts` gives them, and `POST /sign-receipt`,
  whose body is a commitment's bytes (`application/cbor`), with the signature,
  or the refusal as 422 with its code and message. It answers a request only
  when it carries the run's token as a bearer credential (RFC 6750 §2.1; the
  scheme in any case, RFC 9110 §11.1), compared in constant time, and answers
  one without it 401 before it reads anything else of it. Each path answers
  one method (405, naming it), any other target is 404, another media type
  415, and a body of more than 64 KiB 413, by its declared length before a
  byte of it is read or as it arrives: ADR-0019's bound on a request to its
  helper (requirement 3). A request not received whole 5 s after it starts,
  and a connection that sends none for 5 s, is answered 408 and closed, at
  the next of the checks Node's server makes each second; a commitment is
  some hundred bytes sent over loopback. ADR-0019 also bounds its helper's
  signature at 5 s (requirement 4), for the keystore the helper may unlock.
  The run's master is in the run's memory, so its signature waits on
  nothing. Every answer closes its connection, so the gateway never sends a
  request on a connection the signer is closing, and no body sent with a
  refused request is read. The token is 32 random bytes made for the run,
  written in hex. The run gives the gateway the server's origin as
  `DEV_RECEIPT_SIGNER` and the token as `DEV_RECEIPT_SIGNER_TOKEN`, in the
  file the operator alone reads (above). It stops the server when the run
  ends, when its setup does not finish, and under `--setup-only` once the
  authority has issued its certificate (`closeReceiptSigner`), and a stop
  while the authority is made starts none. The server holds no process open.
- **Why loopback and a token.** notme serves its signer as an RPC entrypoint
  and as no route, since the internet reaches a Worker's routes and a path is
  no access control (`src/wire/receipt-delegated-signer.ts`). The run's signer
  is no Worker's route: it listens on its host's loopback address, which only
  the host's own processes reach, as ADR-0019's helper does, and answers the
  one caller that holds its token. A confined harness dials one loopback
  port, the shim's (`connectLocal`, above), and no grant reaches the file
  that holds the token, so it reaches neither.
- **A gateway given the run's signer asks no other.**
  When `CLOISTER_MODE` is `dev` and `DEV_RECEIPT_SIGNER` is set,
  `buildEmissionContext` (`src/routes/receipt-emitter.ts`) signs each receipt
  through it, by notme's contract read over HTTP (`httpReceiptSigner`,
  `src/wire/receipt-delegated-signer.ts`): the facts it answers, and one
  retry on `EPOCH_MISMATCH`, as for `NOTME_RECEIPTS`. It reads the origin as one
  on `127.0.0.1`, written as the URL parser writes an origin, as the run
  writes it (`http://127.0.0.1:<port>`), and the token as a `b64token`
  (`bearerTokenProblem`), and refuses either by the
  variable's name, never its value. When the run's signer refuses a
  commitment or does not answer, the answer carries no receipt and the log
  says why: every other signer the gateway could hold signs as another
  authority, whose receipts a peer that trusts the run's would refuse.
  Outside dev mode neither name is read. `lint:no-dev-mode` holds both out of
  every configuration this repository ships, as it holds every `DEV_*` name,
  and `lint:trust-env-locality` holds their reads to the emitter.
- **What a holder of the token can do.** Have the master sign a commitment
  the checks admit, as the run's gateway does for each answer it signs, and
  as a holder of `NOTME_RECEIPTS` can of notme. It cannot have the master
  sign anything else, and never reads it.

`cli/test/harness/dev-authority.test.mjs` holds each signature to the
master's public key and each refusal to its code and message.
`cli/test/harness/receipt-signer.test.mjs` holds the server's answers, its
token and its bounds, and signs a receipt through it with the gateway's
client, which the verifier a peer runs (`verifyReceiptPLive`) accepts
against the run's master. `test/wire/receipt-delegated-signer.test.ts` holds
what the client sends and how it reads each answer, and
`test/routes/receipt-emitter.test.ts` holds the gateway to the run's signer
in dev mode alone, and to no other signer when it refuses or does not
answer. `cli/test/harness/run-variables.test.mjs` holds the setup to starting
the signer for the authority it made and writing where it listens, and
`cli/test/harness/run-ends.test.mjs` each way a run ends to stopping it once.
`cli/test/harness/run-wrangler.test.mjs` holds a Worker that `wrangler dev`
serves with a run's environment to reaching a server on the host's loopback
address, which Miniflare's network for a Worker allows (`private`, which
workerd's schema reads as a superset of `local`).

### A run's gateway publishes the run's authority (amended 2026-12-24)

A peer that checks a receipt takes the actor's fingerprint from the gateway's
discovery index and the key of the receipt's epoch from its CA bundle
(RECEIPTS.md §2.2.1 steps 6-8). The run's authority signs every receipt of a
run (above), and the run's gateway published the actor its declaration names,
with the epochs TrustStore records, whose rows outlive the run in the
checkout it serves its gateway from. A run's gateway now publishes the run's
authority.

- **One test says whether the gateway serves a run**: dev mode, with
  `DEV_RECEIPT_SIGNER` set (`runSignerOrigin`, `src/routes/receipt-emitter.ts`).
  The signer the gateway asks and the actor it publishes both take it from
  there.
- **The run's authority is read from the run's variables** (`runAuthority`):
  the master the run gives as `DEV_CA_MASTER`, read as the lease gate reads
  it (`devCa`, below); its fingerprint, the SHA-256 of that key, which a
  receipt it signs carries (RECEIPTS.md §2.1); the epoch `DEV_CA_EPOCH`
  names; and when the run made it, `DEV_CA_ISSUED_AT_MS`, in Unix
  milliseconds, a decimal with no leading zero. The run writes it with its
  other variables (`runVariables`, `cli/lib/harness/launch.mjs`), from the
  time its authority records when it makes its master (`devAuthority`).
- **The discovery index names it** (`/.well-known/interlace/index.json`;
  `publication`, `src/routes/published-actor.ts`): its fingerprint, its key
  in standard base64, and `ed25519`, the algorithm of every master a run
  makes. What the deployment declares of itself, its attestation repository
  and its tunnel, is still the declaration's. The index's `epochs` list the
  run's one epoch, active from `DEV_CA_ISSUED_AT_MS` and never retired, which
  is its `current_epoch`, and the index is served whether or not the
  declaration or `INTERLACE_ACTOR_FP` names a fingerprint.
- **The CA bundle serves that epoch alone** (`GET /interlace/ca-bundle[/<epoch>]`):
  it lists that epoch and answers its entry, and answers any other epoch 404.
  A run's gateway reads no row of TrustStore's `actor_ca_bundle` table and
  writes none (ADR-0007, amended 2026-12-24).
- **It signs as no other.** The emitter reads the run's authority before it
  asks the run's signer for its facts, and when they name another actor or
  epoch it signs nothing: the answer is sent whole, without a receipt, and
  the log says `run_signer_not_the_run_authority`.
- **A run whose variables do not name its authority publishes none**: one
  with no `DEV_CA_MASTER` or no `DEV_CA_ISSUED_AT_MS`, or with either of
  them, or `DEV_CA_EPOCH`, malformed. The discovery index and the CA bundle
  answer 503, `{"error":"run_misconfigured"}`, which is not to be cached, and
  log the error, which names the setting and never its value. The emitter
  signs nothing and logs a failed `attach_receipt`.
- **`DEV_CA_MASTER` is read once, as the gate reads it** (`devCa`,
  `src/storage/ca-bundle-source.ts`): as the pinned root is, the 32 bytes of
  an Ed25519 public key in base64 or base64url (ADR-0007, amended
  2026-12-24), and refused, naming the setting, when it writes none. The gate
  refuses such a master as it refuses a CA bundle it cannot have
  (`CaUnavailableError`), and the dev CA bundle carries the key written back
  as canonical standard base64.
- **The disclosure page's header names the key the gate verifies certificate
  chains under** (`certificateAuthorityKey`): the dev master in dev mode,
  where the gate verifies under it, and the root `INTERLACE_ROOT_PUBKEY` pins
  otherwise, each written in base64 (ADR-0007, amended 2026-12-24: a CA
  bundle's active key is the root the gateway pins).
- **The identity bridge is unchanged.** Its JWKS publishes the key its tokens
  are signed with, and the run's authority signs no token.
- **Why a dev-mode variable may name the actor.** `resolveActorFingerprint`
  lets `INTERLACE_ACTOR_FP` name a fingerprint only where the declaration
  names none, so a deployment's environment cannot repoint the actor its
  build declares. A run's variables are read in dev mode alone, where they
  already name the authority the gate trusts, and `lint:no-dev-mode` holds
  dev mode and every `DEV_*` name out of each configuration this repository
  ships.

`test/routes/well-known.test.ts` and `test/routes/ca-bundle.test.ts` hold the
routes, in a run, to the run's authority and its one epoch whatever the
declaration, `INTERLACE_ACTOR_FP` and TrustStore say, and to the 503 for each
misconfigured run (`MISCONFIGURED_RUNS`, `test/helpers/run-authority.ts`).
`test/routes/receipt-emitter.test.ts` holds the emitter to signing as the
run's authority alone, `test/storage/ca-bundle-source.test.ts` and
`test/routes/lease-gate.test.ts` the master's reading, and
`test/routes/disclosure.test.ts` the header's key.
`cli/test/harness/run-variables.test.mjs` and
`cli/test/harness/dev-authority.test.mjs` hold the variable the run writes.

### Each wrangler cloister starts reads the config it is named (amended 2026-12-24)

Named no config, wrangler finds one from the directory it runs in
(`findWranglerConfig`, wrangler 4.91): it looks for `wrangler.json` there and
in each directory above it, up to the root, then for `wrangler.jsonc` the
same way, then for `wrangler.toml`, and reads the first file it finds. It
looks upward, too, for a file a build writes to send it elsewhere,
`.wrangler/deploy/config.json`, and reads the config that file names. So the
Worker a `wrangler dev` serves depended on the directories above the one it
runs in: in a companion directory that holds no config it read one from a
directory above, and a `wrangler.json` in any directory above was read before
the directory's own `wrangler.toml`. Named a config, with `--config`, wrangler
reads that file, looks for no other and follows no redirect.

- **Every wrangler cloister starts is named its config**
  (`cli/lib/dev/wrangler-config.mjs`). The gateway's, in a run and in
  `cloister dev serve` (`startLocalRouter`, `cli/lib/dev/router.mjs`), in
  `task cluster:dev` (`dev/cluster-dev.mjs`), in the image's build
  (`gen/emit-workerd-code.mjs`), in `task build`, in the smoke
  (`dev/e2e-smoke.sh`) and in the cold-start bench
  (`dev/bench-cold-start.mjs`), is named the checkout's `wrangler.toml`
  (`checkoutWranglerConfig`), the one the rails read. The worker tests
  already named it (`dev/worker-test-config.mjs`).
- **A companion's config is the one its directory holds**
  (`wranglerConfigIn`): the first of wrangler's names that is a file there,
  in wrangler's order, and none from a directory above. A run reports a
  companion directory that holds none `[not connected]`, naming the names it
  looked for, and one whose config it cannot read, naming why, and starts
  neither, as it starts no companion with no directory or no wrangler
  installed; the run goes on. `task cluster:dev` skips notme's Worker the
  same way, naming its directory.
- **wrangler refuses a config it is named and cannot read**, so a checkout
  with no `wrangler.toml` ends its gateway's wrangler with wrangler's own
  error, which names the file, and cloister adds no check of its own.

`cli/test/dev/wrangler-config.test.mjs` holds the reading to the pinned
wrangler: named none, it builds the Worker of a `wrangler.json` in a
directory above, from a directory that holds a `wrangler.toml` and from one
that holds none, and the Worker a redirect file names; named the directory's
config, it builds the directory's Worker. `cli/test/harness/run-ends.test.mjs`
holds what a run starts a companion with, and what it reports of a directory
with no config and of one whose config it cannot read;
`cli/test/runtime/cli-runtime-boundary.test.mjs`,
`dev/test/cluster-dev.test.mjs`, `gen/test/emit-workerd-code.test.mjs` and
`dev/test/bench-cold-start.test.mjs` hold the gateway's arguments in a run,
in the cluster launcher, in the image's build and in the bench, and
`cli/test/dev/wrangler-config.test.mjs` `task build`'s. The smoke
(`dev/e2e-smoke.sh`) reads its config from `checkoutWranglerConfig`, as it
reads wrangler's settings, and no test reads its arguments.

### The ports a run serves at (amended 2026-12-24)

A run's health check, its shim and its harness each reach a server by its
port, so what answers there must be what the run started.

- **Each `wrangler dev` cloister starts is named its port** (`--port`). Named
  none, wrangler 4.91 serves at 8787, or at another free port when something
  holds that one, and says which only in what it prints. A run started its
  gateway so, and asked 8787 for its health, which whatever held 8787
  answered. Named a port something holds, wrangler serves nowhere, prints the
  address it could not have and ends, and a run ends when its gateway does.
  The gateway's port is one constant, `ROUTER_PORT`
  (`cli/lib/dev/router.mjs`): a run and `cloister dev serve` start wrangler at
  it, and the run's health check and shim ask it there. The shim ends, too, at
  a port it cannot have. A companion is told its address as well, since its
  config is another repository's (ADR-0078 §5, amended 2026-12-26).
- **A run asks whether something holds a port by binding it** (`addressInUse`,
  `cli/lib/ports.mjs`): the gateway's, the shim's and each companion's it
  starts, before it writes anything, and again before it starts anything. The
  port is bound at the loopback and the wildcard address of each IP version,
  as a server that is to listen there binds it, and let go. On Linux a
  listener at one of the two keeps a server from the other; on macOS it does
  not, and one of the two servers takes the other's clients, so each is
  asked. A bind the system refuses for another reason is reported, not read as
  a free port.
- **That needs no program on the machine.** The check had run `lsof`. Where a
  machine has none, every port read as free, and where it has one, a client's
  connection to a port counted as a server at it.
- **No two of a run's own processes are given one port.** A shim port
  (`HARNESS_SHIM_PORT`) that is the gateway's or a companion's is refused.
  *Amended 2026-12-30:* `--shim-port` names it, and a dry run refuses it too
  (below).

`cloister cluster up` asks about an edge port with the same function before it
publishes one (ADR-0069 §2).

`cli/test/ports.test.mjs` holds the answer to listeners at each address, and
to a stand-in for a machine that refuses one address alone, as macOS does.
`cli/test/harness/confinement-shape.test.mjs` holds what refuses a run,
`cli/test/harness/run-ends.test.mjs` which ports a session asks about and that
one stopped while it asks starts nothing, and
`cli/test/runtime/cli-runtime-boundary.test.mjs` the port the gateway's
wrangler is named. `cli/test/harness/run-wrangler.test.mjs` and
`lint/test/harness-shim-lifeline.test.mjs` start the pinned wrangler and the
shim at a port something holds.

### A run gives its key as a deployment does (amended 2026-12-29)

In custody a run gave the vault its key in a seed, `DEV_VAULT_SEED`, which the
vault stored before it answered its first call. No deployment had that path,
and none had another. A service names the binding that holds its credential
now, and the vault reads it at each call
([ADR-0058](0058-vault-credential-source.md), amended the same day). So:

- **The run writes the key as that binding**, in its `gateway.env`. A run
  exercises the path a deployment uses, and the seed is gone, with the code
  that stored it.
- **It writes the binding of each other service empty.** `DEV_ALLOWED_SUBS`
  admits the run's peer to every service, and `wrangler dev` binds every name
  `.env.local` holds, so a key kept there would serve the run otherwise. In
  audit mode the run writes every service's empty. *(Since 2026-12-31 a run
  admits its peer to one service, and leaves the others' to `.env.local`:
  below.)*
- **A target that declares custody needs its service to name one.**
  `cloister run` refuses it otherwise, before anything is minted, and names
  the service.

`cli/test/harness/run-variables.test.mjs` holds the names and the values, and
`cli/test/harness/harness-targets.test.mjs` the refusal.

### `cloister run` is the one way to start a run (amended 2026-12-30)

Two programs started a run. `cloister run` takes flags. `dev/harness-dev.mjs`,
the script this decision began as, took variables of the environment, and
started the harness unconfined unless `SANDBOX=nono` asked otherwise. The
`harness:dev` tasks are aliases of `cloister run`, so nothing started the
script any more, and one README still said how to.

The two did not take the same things. `docs/RUNNING.md`, and a run's own
refusals, said that `HARNESS_SHIM_PORT` moves the port the run's shim listens
on. The script read it, and `cloister run` did not: its shim listened on 8799
whatever the variable said.

- **`cloister run --shim-port <port>` names the shim's port**, 8799 when it is
  not given. The command's declaration states that default, and nothing else of
  the run does. The dry run shows the port, and the run's confinement manifest
  states it.
- **A port of the run's own is refused as the command's fault**, by the run and
  by its dry run, with exit 2: the shim's is the one port of a run the command
  chooses. The run alone had refused it, once it asked for its ports.
- **The script is removed**, with the names it read. Each has its flag:
  `HARNESS_WORKDIRS` and `HARNESS_WORKDIR` are `--repo`, `HARNESS_CMD` is
  `--harness-bin`, `HARNESS_ARGS` is what follows `--`, and a run without
  `SANDBOX` is `--no-sandbox`. `HARNESS_SHIM_PORT` stays the shim's own setting,
  which a run gives the shim it starts.
- **A root is `--repo` in every refusal.** The launch had taken a name for it
  from its caller, since the two called it by different ones.

`cli/test/harness/cli-run.test.mjs` holds that the flags reach the request and
what a dry run says of the port, and
`cli/test/harness/confinement-shape.test.mjs` what a run and its dry run
refuse. `cli/test/cli-surface.test.mjs` holds that the command calls the
launch in its own process.

### A run changes one service, the one its harness uses (amended 2026-12-31)

A run admitted its peer to every service of the vault, so it wrote the binding
of each but its harness's own empty. A backend can name a service now, and the
vault makes the backend's requests with that service's credential
([ADR-0092](0092-a-backends-credential-is-the-vaults.md)). A run's gateway had
none for it, so the backend's tools were not listed there.

- **The run names the service it changes** (`applyDevRun`,
  `src/routes/vault-proxy-route.ts`). `DEV_RUN_SERVICE` is the one its harness
  uses, and that one admits `DEV_RUN_PEER`, the peer the run's certificates
  name. With `DEV_RUN_MODE` at `audit`, the route passes its calls through.
  Every other service is as the declaration has it. `DEV_ALLOWED_SUBS` and
  `DEV_PASSTHROUGH_SERVICES` are gone.
- **It gives that service's credential, and no other's**: the key in custody,
  and the empty text in audit, where the harness brings its own. Another
  service's is `.env.local`'s to give, as it is under `task dev`. The vault
  sends it for a backend that names the service, or for a peer the declaration
  admits. A run's peer is new each run, so the vault's route refuses it there
  unless the declaration admits any peer, by a glob.
- **It says which backend it leaves without one.** Where a backend's service
  has no credential, the run names the two and says why, before it makes
  anything, and goes on: only that backend's requests are refused. The
  checkout's wrangler reads `.env.local` for it, as `wrangler dev` binds the
  file, and only where a backend's service is one the run does not decide.

`test/routes/vault-proxy-dev-mode.test.ts` holds what a run changes, and calls a
tool of such a backend with a run's certificate.
`cli/test/harness/run-variables.test.mjs` holds what a run gives, and
`cli/test/harness/backend-credentials.test.mjs` what it says.

### A run starts the gateway `cluster.toml` declares now (amended 2026-12-31)

A run reads `cluster.toml` for its harness, its skills and how long its
certificates last. Its gateway serves `gateway/gateway.json`, which
`cloister cluster generate` writes from the same file, so after an edit that was
not generated the two said different things, and a run did not notice.

A run, and its dry run, refuse such a declaration before anything is made, with
exit 1, and name the command that writes it
([ADR-0090](0090-the-gateway-runs-what-its-cluster-directory-declares.md) §4,
amended the same day). `cli/test/harness/served-declaration.test.mjs` holds it.

### A Worker's port answers as the Worker alone (amended 2027-01-01)

`wrangler dev` answers more at a Worker's port than the Worker does. Beneath
`/cdn-cgi/` it serves its local explorer, unless `X_LOCAL_EXPLORER` says
`false`: a page, and the API the page calls, which list what a Worker is bound
to, read it and change it. Asked with the pinned wrangler (4.91.0) at the port
of a Worker that had written a row, the API named the Worker's Durable Object
class and its one object, gave the row to a `SELECT`, and took an `INSERT`,
which the Worker then read as its own. It asks for no credential. It answers a
request whose `Host`, and whose `Origin` where it has one, names this machine.

The gateway's own routes ask for a lease (ADR-0053), and its stores hold what an
audit reads, so each `wrangler dev` that cloister starts is told to serve no
explorer (`explorerSettings`, `cli/lib/dev/wrangler-explorer.mjs`):

- **A run** tells the gateway's and each companion's, whatever the operator's
  environment holds (`WRANGLER_RUN_SETTINGS`).
- **`cloister dev serve`, `task cluster:dev`, the cold-start bench and
  `task smoke`** tell each one they start, unless the shell sets the variable. A
  developer who wants the explorer sets `X_LOCAL_EXPLORER=true`.

A confined harness did not reach the explorer: it may dial the shim's port
alone, and the shim forwards the paths it signs for and no other.

Beneath `/cdn-cgi/` wrangler still runs a Worker's handler for a schedule or for
an e-mail when it is asked to, and the gateway has neither. Its proxy for a Node
program's bindings asks for a secret that the process keeps.

**Amended the same day, with wrangler 4.177.0.** That one serves the explorer
beneath `/cdn-cgi/local/`. It also keeps what the explorer shows of past
requests in its state directory, the checkout's `.wrangler/state`, unless
`X_LOCAL_OBSERVABILITY` says `false`. Read back from there, the record of one
request held its URL and the URL of the `fetch` the Worker made, each with its
query, and the line the Worker logged. It held none of their headers and bodies.
The vault writes a credential into a query where its service is declared with
`queryParam` (ADR-0082), so the record is off wherever the explorer is. A shell
that turns the explorer on has both, unless it says otherwise of the record.

`cli/test/harness/run-wrangler.test.mjs` starts the checkout's wrangler both
ways, asks for the page, and looks for the record.
`cli/test/harness/environment.test.mjs`,
`cli/test/runtime/cli-runtime-boundary.test.mjs`,
`dev/test/cluster-dev.test.mjs` and `dev/test/bench-cold-start.test.mjs` hold
what each launcher sets.

## Consequences

- A developer runs Claude Code / Codex in cloister with **one command**, key
  vaulted, on a laptop, no notme.
- The `CredentialIngest` seam is new trust surface. The **dev** impl is safe by
  construction (in-boundary boot seed, no external write route); the **prod**
  impl is explicitly deferred to its own ADR + threat-model section — this ADR
  does *not* authorize a production credential-write route.
- The threat model gains a "dev-mode boundary" subsection before the code lands
  (house rule): what dev relaxes, why each relaxation is local-only-safe, and
  the lint invariant that keeps it out of production.
- `task harness:dev` is the reference that later swaps to production impls
  (notme `CertSource`, real ingestion) with **no change to the orchestration** —
  only which seam impl is wired.

## Alternatives considered

- **Reuse the committed test fixture cert.** Fastest, but puts repo-committed
  key material (scope `*`) in a run path. Rejected for the default; a fresh
  per-run dev master is cleaner and closer to prod shape.
- **Run notme locally for the dev run.** Most faithful, but pulls
  `cloister-c3c7b9` forward and adds a service to boot for a laptop run.
  Deferred — it's the *production* `CertSource`, available behind the same seam.
- **An open `POST /vault/put` credential-write route for dev.** Rejected — an
  ingestion *route* (even dev-gated) is a bigger, riskier surface than an
  in-boundary boot seed. The prod ingestion surface deserves its own ADR, not a
  dev shortcut that hardens into production.
- **Do nothing (status quo).** The run stays proven-but-unrunnable. This ADR
  exists to close that gap.
