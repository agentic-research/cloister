---
title: "ADR-0014: Pluggable vault KEK source (env / file / OS keystore via kek-helper sidecar)"
status: Accepted (2026-05-11)
date: 2026-05-11
tags: [security, vault, self-host, kek, keychain, libsecret, workerd, isolation]
supersedes_framing: []
threat_model: docs/security/threat-model.md
relates_to:
  - 0010-vault-and-bundle-clusters.md
  - 0013-slice-grant-enforcement.md
---

## Amendment 2026-12-23 — the vault's key is the bytes its source gives, a key that does not unseal what the vault holds is refused, and the vault pins the source of a key it takes

**The vault read its key as text, held the spec that names its key rather
than the key, and pinned a spec before it read a key from it.**

- The key helper answers `/resolve` with the key's bytes ("200 + raw bytes
  (no JSON envelope)", below), and LLO's helper sends them as
  `application/octet-stream` (`ley-line-open:rs/ll-open/sign/src/host/server.rs`).
  The vault read the answer as text (`res.text()`), which decodes UTF-8 and
  writes U+FFFD for each sequence UTF-8 does not read, trimmed the line ends
  at its end, and derived its key from the text's UTF-8. So two keys could
  derive one: two that differ only where UTF-8 does not read them, or only in
  the line ends at their end.
- The vault pins its key source's spec (`kek_source`, `cloister-fbc6eb`) and
  refuses another, but it pinned nothing of its key. A source whose key
  changed under the same spec, an item written again in a keystore or a
  variable given another value, gave another key, and the vault sealed what
  it stored next under it, beside what it had sealed under the key before.
  It then failed each call to an older credential with the wire's 502, and
  its log did not say that the key had changed.
- The vault wrote its pin when it first derived a key, before it read the
  spec or the key. A first call with no spec, a mistyped one or a source it
  could not read pinned that spec, and the vault then refused the spec set
  right until the pin was cleared by hand. A pin cleared to change the source
  was written the same way, by the next source given, whether or not the
  vault took its key.

### Decision

- **A source gives bytes.** `KekSource.resolve` returns the key's bytes
  (`vault/src/kek-source.ts`), and `deriveKEK` derives the vault's key from
  them as they are (`vault/src/crypto.ts`). An `env://` source gives its
  text's UTF-8. The helper's answer gives its body's bytes as the helper sent
  them: the vault decodes nothing, trims nothing and reads no `Content-Type`.
  LLO's helper trims trailing CR and LF from what it reads, whatever the
  scheme (`ley-line-open:rs/ll-open/sign/src/host/keystore.rs`), so its
  answer ends with neither. An empty answer is refused, as it was.
- **Which keys change.** UTF-8 decoded and encoded again is the bytes it
  was, so a key that is UTF-8 derives the key it did: every `env://` key,
  and every key LLO's helper reads from an OS keyring (`keychain://`,
  `secret-tool://`, `keyring://`), which it reads as UTF-8 text. A key that
  holds bytes UTF-8 does not read derives another key now, and so does one a
  helper of the operator's own sends with a line end at its end. A vault
  whose key is one of these refuses it while it holds a credential sealed
  before (below). A source that gives the bytes the vault took before opens
  them again: for a helper of the operator's own, the same key without the
  line ends at its end. A key that is not UTF-8 lost what UTF-8 does not
  read, so its credentials are deleted and each is stored again under the
  key as it is.
- **A tenant's key changes only where its root's does.** Under
  `VAULT_KEK_TENANT_SCOPED`, the cluster scope derives a tenant's key from
  the root's bytes (`deriveClusterTenantKek`, `vault/src/kek-scope.ts`) and
  gives the vault the bytes of its lowercase hex, which it gave as text
  before.
- **A key unseals what the vault holds, or the vault refuses it.** Each time
  the vault derives its key, it unwraps each credential's data key under it
  (`#heldKey`, `src/vault-store.ts`; `unseals`, `vault/src/crypto.ts`). AES-GCM
  checks the wrapped key's tag, so an unwrap under another key fails, and
  Web Crypto fails it with `OperationError`. The wrapped data keys are the
  key's check values, as the digest of its master key in a LUKS header is,
  and every one is checked, so a store sealed under two keys is refused
  whichever key the source gives. A key that does not unseal them all is
  refused: the vault logs `derive_kek` with outcome `key_does_not_unseal` and
  the counts, seals and opens nothing under it, and throws a refusal that
  names neither the spec nor the key and says how to recover. It keeps no
  refusal: the next call resolves the key again. A vault that holds no
  credential takes the key its source gives. The check costs one unwrap for
  each credential the vault holds, each time it derives its key, and the
  vault keeps a key it takes for the instance's life.
- **The vault pins the source of the key it takes.** It refuses a source
  other than the pinned one before it reads a key, and pins the source once
  it takes the key, after the check above (`#holdKeySource`,
  `src/vault-store.ts`). So a source whose key it refuses, or from which it
  reads none, is never pinned: a first call with no spec or a mistyped one
  leaves no pin, and a pin cleared to change the source is written by the
  next source whose key the vault takes. Each part of the source, the spec
  and `VAULT_KEK_TENANT_SCOPED`, is pinned under its own key in
  `vault_state`, and one whose pin was cleared is pinned again while the
  other is kept. The vault wrote both only where the spec's pin was absent,
  and compared the flag with its pin whether or not one was written: a vault
  whose tenant pin alone was cleared refused every key, and one whose spec
  pin alone was cleared failed the call that pinned the spec again, since it
  wrote again the tenant pin it still held.
- **The pin's refusal names no spec.** The refusal of a spec other than the
  pinned one quoted the first forty characters of each, and the route logs
  the refusal it is given (`VaultDoCredentialStore.forward`). A helper's spec
  names the item its key is kept in, which the key source's refusals of a
  helper's answer leave out, naming its scheme alone (`vault/src/kek-source.ts`).

### What holds it

- `vault/src/__tests__/kek-source.test.ts`: an `env://` text gives its UTF-8,
  and the helper's answer gives its bytes as sent, a trailing line end and
  bytes that are not UTF-8 included, whatever its `Content-Type`.
- `vault/src/__tests__/encryption.test.ts`: a key given as text derives the
  key the vault derived when it took text (it opens a credential Node
  sealed), bytes that are not UTF-8 derive a key of their own, and `unseals`
  is true under the sealing key, false under another and for a wrapped key
  too short to hold its tag, and throws for a wrapped key that is not
  base64url.
- `vault/src/__tests__/kek-scope.test.ts`: each tenant's key is pinned by
  known answers, computed with an HKDF other than the one the vault calls
  (OpenSSL's, through Node), a root that is not UTF-8 among them. The
  derivation's tests had held its shape and its determinism alone.
- `test/vault-store.test.ts`: a vault refuses a key that does not unseal a
  credential it holds, for a write and for a call, seals nothing under it
  and logs the counts; it keeps no refusal; a new instance takes its key
  when every credential unseals under it; the vault refuses a spec other
  than the pinned one, naming neither; it pins no source it reads no key
  from, and none whose key it refuses, so a pin cleared and another source
  given leaves the pin cleared; and a part of the source whose pin was
  cleared is pinned again when the vault takes its key.

### What is still open

- Changing the key is still the playbook the refusals give: delete the
  credentials, and for another spec the pin, and store each credential
  again. A rotation that re-wraps each data key under the new key is not
  decided here ("KEK rotation / multi-key support", below).

## Amendment 2026-12-22 — `cloister dev bootstrap` adds a key source and a key only where `.env.local` sets none

`cloister dev bootstrap` wrote `VAULT_KEK_SOURCE=env://DEV_VAULT_KEK` into
`.env.local` on every run, over a source the file set. The vault keeps what it
stores under the key its source gives, so a source that changes leaves what it
stored unreadable.

It now reads `.env.local` as `wrangler dev` binds it, with the checkout's own
wrangler (ADR-0042, amended 2026-12-22), and adds `VAULT_KEK_SOURCE` and
`DEV_VAULT_KEK` only where the file sets none, after what the file holds. A
source the file sets is kept, and one of the operator's own is given no key.
A source set empty, or an empty `DEV_VAULT_KEK` under bootstrap's own source,
is named as one the vault reads no key from, and nothing is written.
`cli/test/dev/bootstrap.test.mjs` holds each case.

## Amendment 2026-12-20 — under workerd, `env://NAME` names a variable the render binds

The amendment of 2026-12-09 below says `env://` takes the value from the
gateway host's environment (ADR-0090 §5), which each placement sets. That was
so under `wrangler dev`, and nowhere workerd runs. A Worker reads a variable
only through a binding, and the render kept a value row of the gateway's host
only where the template or the gateway's declaration takes its name. Neither
takes the name an `env://` spec gives, which a deployment chooses, so the
render refused a row of that name, and the vault read no key. The helper's
schemes reached nothing either: only `task serve:local` gives `KEK_HELPER` an
address. Under compose, and wherever the gateway's image runs, no key source
the vault reads could be given.

The render now binds the variable (ADR-0090 §5, amended 2026-12-20). The
gateway's host declares the key source as a literal and its variable as a
secret, and lists the variable in `holdsCredential`, which Inv 2 requires:

```toml
[[bundles.external.env]]
name = "VAULT_KEK_SOURCE"
value = "env://VAULT_KEK"

[[bundles.external.env]]
name = "VAULT_KEK"
secret = "VAULT_KEK"
```

Each placement gives the secret from its store: compose from the variable of
the environment it runs in that the compose file names, and `task serve:local`
from the shell's (ADR-0074 §4). The render refuses a name the vault refuses,
a name the config binds as something else, a host that declares no row of
that name, and a row written as a literal, which would put the key in
`cluster.toml` (the v2 amendment's "no plaintext key material in committed
config"). A key source declared as a secret names its variable in no file,
so nothing binds a variable for it; the refusal of the unread row says to
declare the source as a literal.

The key is still plaintext in the gateway's environment, as v2a has it. What
the helper's schemes need under a placement, an address for `KEK_HELPER` and
a way for the vault to authenticate to the helper, is not decided here.

## Amendment 2026-12-09 — `file://` is refused: no deployment path binds `KEK_DISK`

`file:///path` read the key through `KEK_DISK`, a workerd `disk` service the
operator was to add to `config.capnp` ("when they set up `file://`, they wire
`KEK_DISK`", Service-binding wiring below). Since ADR-0090, `config.capnp` is
a template the gateway's image fixes: the image's build writes its code's
half, the gateway refuses to start when the two halves name different
templates, and `cloister cluster generate` writes only the bindings a cluster
declares (a connection's, an input's) and the configuration values. None of
them is a disk. No configuration this repository ships binds `KEK_DISK`, and
`wrangler.toml` cannot, so no deployment path can give the scheme what it
reads.

- `buildKekSource` refuses a `file://` spec when it builds the source, by
  name, saying why and naming the schemes to use instead. Before, the spec
  was accepted and failed at first resolve on the unbound `KEK_DISK`.
- `KEK_DISK` leaves `CoreEnv`: a binding no path declares is one the code
  reads as undefined wherever it runs.
- What `file://` gave, a key that is not written in a config file, the other
  schemes give: `env://` takes the value from the gateway host's environment
  (ADR-0090 §5), which each placement sets (ADR-0074 §4), and the helper
  schemes read a keystore the key never leaves the host through (ADR-0019).
  (Under workerd, not until 2026-12-20: see the amendment above.)
- What none of them gives is a key delivered to the gateway as a file, which
  keeps it out of the process's environment. A `file://` source returns with
  a placement that gives a bundle a secret as a file, decided where ADR-0074
  §4 decides how each placement gives a secret, and a template that binds the
  directory every placement writes those files to.
- A vault whose pinned spec is `file://` fails closed with the same message.
  Moving it to another scheme is a key rotation, which this ADR does not
  cover.

## Context

[ADR-0010](0010-vault-and-bundle-clusters.md) introduced the vault DO
as the cluster's credential primitive — envelope encryption with a
per-credential DEK wrapped by a singleton KEK. [ADR-0013](0013-slice-grant-enforcement.md)
ratified the enforcement model: the V8 isolate boundary plus
service-binding-as-syscall is what isolates the KEK from compromised
bundles. **Neither ADR specified where the KEK secret itself comes
from at boot time.**

Today (pre-0014) the answer is: `env.VAULT_KEK_SECRET` — a plaintext
workerd text binding declared in `config.capnp` and `wrangler.toml`. For
CI and disposable local dev this is fine. For the **OSS launch / r/mcp
self-host story** it's a footgun:

- The operator has to put a high-entropy secret in a file
  (`config.capnp` for workerd, `wrangler.toml`'s `[vars]` table for
  `task dev`, or a dotenv shimmed in via tooling). That file is
  trivially world-readable on a default `chmod` and tends to end up
  in `git status` two commits later.
- Cloudflare's prod path can use `wrangler secret put`, which avoids
  the plaintext-file problem, but the self-hoster on macOS or Linux
  has no equivalent.
- The macOS Keychain and Linux libsecret already solve "where do I
  store a 32-byte secret on this host" and integrate with the OS
  login session ACL. We should let operators use them.

## The workerd constraint

A naive design says: "have the vault DO read from `node-keytar` /
shell out to `/usr/bin/security` / link `libsecret`." This is
impossible:

> **The vault DO runs inside workerd, in a sandboxed V8 isolate.** It
> has no filesystem, no `child_process`, no native bindings, no FFI.
> [ADR-0013](0013-slice-grant-enforcement.md) makes this an
> *intentional* property — the isolation that protects the KEK from a
> compromised bundle is the same isolation that prevents the DO from
> shelling out to the host OS.

The only escape hatch the DO has, per ADR-0013, is **service bindings**
(`service-binding-as-syscall`). Anything the DO needs from the host
must be exposed via a Worker or external HTTP service the DO can
`fetch()`.

So the design has two parallel surfaces:

1. **In-DO `KekSource` interface.** A URL-driven resolver that handles
   anything the DO can fulfill via bindings it already has.
2. **Out-of-DO `kek-helper` sidecar.** A small Node process running on
   the cloister host, with OS-keystore access, exposed to the DO over
   a service binding.

## Decision

### KEK source is URL-driven via `VAULT_KEK_SOURCE`

A new env binding `VAULT_KEK_SOURCE` (text) is read at vault-DO
construction time and passed to `vault/src/kek-source.ts:buildKekSource()`.
The URL scheme picks the backend:

| Scheme | Where the secret lives | How the DO reaches it |
|---|---|---|
| `env://NAME` | workerd `text` binding `NAME` | direct env read |
| `file:///path/to/file` | a directory mounted into workerd as a `disk` service | `KEK_DISK.fetch()` (refused since 2026-12-09, see the amendment above) |
| `keychain://service-name` | macOS Keychain | `KEK_HELPER.fetch()` → `security find-generic-password` |
| `secret-tool://service-name` | Linux libsecret | `KEK_HELPER.fetch()` → `secret-tool lookup` (NOT YET) |
| `http(s)://helper/...` | any HTTP-reachable secret service | `KEK_HELPER.fetch()` |

If `VAULT_KEK_SOURCE` is unset, the DO falls back to the legacy path:
behave as if `VAULT_KEK_SOURCE=env://VAULT_KEK_SECRET`. **Every existing
config.capnp, wrangler.toml, test, and CI invocation continues to work
unchanged** — the only thing this ADR adds is opt-in plurality.

### The `kek-helper` sidecar (scripts/kek-helper.mjs)

The helper is a single-file Node script — no dependencies, ~150 lines.
It listens on `127.0.0.1:<port>` (loopback only — refuses to bind to
anything else, because it has no auth and trusts everything on its
port). It exposes:

```
GET /healthz                      → { ok, platform, schemes }
GET /resolve?url=<encoded URL>    → 200 + raw bytes  (no JSON envelope)
                                   404 / 500 / 501 + { error: ... }
```

For `keychain://`, the helper shells to `/usr/bin/security
find-generic-password -a cloister -s <service> -w`. No quoting hazard
— `spawnSync` with argv, never `exec` with a string. The macOS
Keychain ACL does the right thing: the secret is readable by processes
running as the user who created the entry, prompting on first access
from a new binary.

For `secret-tool://`, the helper returns 501. A follow-up bead
(`cloister-…` — file before merging) will wire `secret-tool lookup
service <name>`.

### Service-binding wiring

`Env` gains two optional fetcher bindings:

- `KEK_DISK` — a `disk` service binding for `file://` URLs.
- `KEK_HELPER` — an HTTP service binding for `keychain://` /
  `http(s)://` URLs.

These are **optional**. When `VAULT_KEK_SOURCE` uses `env://`, neither
binding is consulted. When the operator sets up `keychain://`, they
wire `KEK_HELPER` (in `config.capnp` or `wrangler.toml`); when they
set up `file://`, they wire `KEK_DISK`. The DO throws at first read
if a required binding is missing, with a message that names the
binding.

## Security properties

This ADR does **not** change the isolation properties from
[ADR-0013](0013-slice-grant-enforcement.md):

- The KEK still never leaves the vault DO's V8 isolate. It is held as
  a `CryptoKey` with `extractable: false`.
- The KEK source resolution happens once at first
  encrypt/decrypt; the secret string passes from helper → DO → HKDF
  → CryptoKey and is dereferenced. There is no on-DO-disk plaintext.
  (The key's bytes, not a string, since 2026-12-23: see the amendment
  above.)
- A compromised bundle still cannot reach `KEK_HELPER` or `KEK_DISK`
  — those bindings live on the vault DO, not on bundle isolates. The
  three-criterion isolation property from ADR-0011 holds.

What this ADR **does** add to the threat model:

- **The kek-helper is a new trust surface on the host.** Anything that
  can reach `127.0.0.1:<helper-port>` reads your KEK. Mitigation: the
  helper refuses to bind to non-loopback addresses. Threat model
  audience: if you run untrusted code as your UID on the cloister
  host, that code can already read your Keychain — this is a
  property of the macOS security model, not a new exposure.
- **The helper is the only thing that touches the OS keystore.** The
  DO never holds the keystore-locator string except in `KEK_HELPER`
  fetch URLs. The helper logs entry names only when started with
  `--verbose`.

## What this ADR does NOT cover (follow-up beads)

The recommended scope here is the **r/mcp launch-blocker minimum**.
Listed elsewhere; tracked separately:

- **Linux libsecret (P2)** — kek-helper `secret-tool://` backend.
- **Windows DPAPI (P3)** — kek-helper Windows backend.
- **TPM2 / hardware-backed KEK (P3)** — a `tpm://` scheme.
- **Cloud KMS** (AWS / GCP / Azure / HashiCorp Vault) — `kms://`
  schemes; these would use the existing `http(s)://` helper plumbing
  but with proper SDK-style auth instead of `security`/`secret-tool`.
- **KEK rotation / multi-key support** — the DO assumes a single
  current KEK forever. Rotation requires unwrapping every DEK with
  the old KEK and re-wrapping with the new — a separate orchestration
  problem.
- **HSM / hardware token** (YubiKey, Nitrokey) — would land as another
  helper backend.

## Status

- `vault/src/kek-source.ts` — interface + `env://`, `file://`,
  `keychain://`/`http(s)://` resolvers. 21 unit tests.
- `src/vault-store.ts` — vault DO calls `buildKekSource()`; legacy
  `VAULT_KEK_SECRET` path preserved.
- `src/types.ts` — `Env` extended with `VAULT_KEK_SOURCE`, `KEK_DISK`,
  `KEK_HELPER` (all optional).
- `scripts/kek-helper.mjs` — sidecar with macOS Keychain backend.
- `README.md` / `GETTING-STARTED.md` — self-host walkthrough.

Dogfood-validated 2026-05-11 on macOS: end-to-end round-trip from
`security add-generic-password` → kek-helper → curl reads the bytes
back verbatim.

---

## Amendment 2026-05-12 (v2): env-fallback dropped; env:// carrier semantics

### Why the v1 contract has to change

The v1 contract preserved the legacy `env://VAULT_KEK_SECRET=<plaintext>`
path "for backward compatibility with manifests built against pre-0014
schemas." Live cloister deployments today still ship this:

```capnp
( name = "VAULT_KEK_SECRET",
  text = "local-dev-only-CHANGE-IN-PRODUCTION",
),
```

Three concrete harms:

1. **Dev/prod path divergence.** Dev exercises one code path (read
   plaintext from a workerd `text` binding). Prod exercises another
   (`keychain://` → kek-helper → OS keystore). Bugs that surface only
   in prod become real.
2. **Plaintext-in-config drift.** A reviewer doesn't notice the
   placeholder. A contributor copies the binding shape for some other
   credential. Eventually a real secret lands in a `text` binding and
   gets committed.
3. **The metavisor / airgapped story breaks symmetry with signet.**
   Once signet's master_sk also adopts the URL-spec resolver
   (`cloister-127a3c`), both cloister + signet must enforce the same
   non-empty-source discipline, or one repo becomes the soft-underbelly
   the other depends on.

### The v2 contract

Staged in two parts:

**v2a (this amendment, shipped today):**

- `VAULT_KEK_SECRET` text binding is **removed** from config.capnp +
  wrangler.toml.
- `VAULT_KEK_SOURCE` MUST be a non-empty URL spec. Empty/unset throws at
  vault-DO construction with an actionable error pointing at
  `task dev:bootstrap`.
- The legacy fallback path (`VAULT_KEK_SECRET present → behave as if
  VAULT_KEK_SOURCE=env://VAULT_KEK_SECRET`) is gone.

**v2b (future bead, separate):**

- `env://VAR` semantic tightens: `env[VAR]` MUST carry an age-encrypted
  ciphertext; the decryption recipient is resolved via a query-param URL
  spec (`env://VAR?recipient=keychain://...`). Plaintext env values get
  rejected at resolver entry. Requires age library integration and a
  recipient-resolution chain that doesn't exist today.

**v2b prerequisite — sign-only helper protocol (ADR-0019).** The age-
encrypted carrier path requires that recipient-key bytes never re-enter
workerd's V8 heap during age-decryption. This means the trust-anchor-
helper must perform decryption operations host-side (analogous to the
sign-only protocol). See [ADR-0019](0019-sign-only-helper-protocol.md)
for the wire spec; the helper protocol extends naturally to support
`POST /decrypt` alongside the `POST /sign` op v2b's master_sk consumers
will use.

In v2a, `env://VAR` still returns the env value as-is — this is a
deliberate staging boundary, not an oversight. The discipline change
that matters NOW is "no plaintext key material in committed config"
(v2a's deletion of the `VAULT_KEK_SECRET` binding makes that
unrepresentable). The "no plaintext in env at runtime either" property
(v2b) is a stricter follow-up that requires separate implementation
work.

| Scheme | v1 semantic | v2a semantic (today) | v2b future |
|---|---|---|---|
| `env://VAR` | Plaintext bytes in `env[VAR]`. Default fallback. | Plaintext bytes in `env[VAR]`. **Not the default — explicit URL spec required.** | age-encrypted ciphertext with `?recipient=` resolution. Plaintext rejected. |
| `file://path` | unchanged | unchanged | unchanged |
| `keychain://name` | unchanged | unchanged | unchanged |
| `secret-tool://name` | unchanged | unchanged | unchanged |
| `http(s)://...` | unchanged | unchanged | unchanged |
| (unset) | Falls back to `env://VAULT_KEK_SECRET`. | **Throws.** `buildKekSource()` errors with an actionable message. | unchanged from v2a |

Tests, CI, and disposable dev use `env://VAR` with a non-secret known
value in the test/CI env. Production uses `keychain://`, `secret-tool://`,
`file://` (with a real keystore-backed file), or a remote `http(s)://`
helper. The v2b enforcement applies the same in either environment,
but tests will switch to using `file://` ephemeral paths when v2b lands.

### What disappears from the codebase

- `config.capnp`: the `VAULT_KEK_SECRET` text binding is **deleted**.
  The `VAULT_KEK_SOURCE` binding stays, with comment-block tightening
  that "empty means throw, not fall back."
- `wrangler.toml`: same — the `[vars]` entry for `VAULT_KEK_SECRET`
  is **deleted**. CF prod sets `VAULT_KEK_SOURCE` via
  `wrangler secret put`, pointing at a `kms://` or `http(s)://` helper
  reachable from the Worker.
- `vault/src/kek-source.ts:buildKekSource()`: the empty-source branch
  throws `KekSourceUnset` (new error type) instead of falling back.
  Existing callers handle by surfacing the actionable message.
- `scripts/lint-bundle-isolation.mjs` `CREDENTIAL_BINDINGS`: drop
  `VAULT_KEK_SECRET` from the allow-list (the binding no longer exists).

### Migration window

None. There are no external consumers of cloister's vault DO; the only
deployments are this repo + the cluster compose stack. `task dev:bootstrap`
(separate bead, `cloister-12e706`) lands alongside the v2 contract so
new contributors have a frictionless path to a real keystore-backed dev
setup.

### Security properties (delta vs v1)

v2 preserves all v1 properties and adds:

- **Plaintext key material is not representable in committed config.**
  The schema doesn't have a place to put it. Reviewers don't need to
  catch "is this a real secret or a placeholder" — the question can't
  arise.
- **`env://` no longer means "the secret is the env value."** It means
  "the env value is a ciphertext, decrypted via the recipient resolved
  from the query param." Same `env://` scheme, fundamentally different
  trust assumption — the secret of last resort is whatever holds the
  recipient key, never the env value itself.
- **Dev/prod code-path parity.** Both environments run the same URL-spec
  resolver. The only difference is which scheme is configured, not
  whether the resolver path is exercised at all.

### Coordinated with

- `cloister-127a3c` — signet master_sk adopts the same URL-spec
  resolver (cross-repo work in `~/github/art/signet`).
- `cloister-12b062` — the kek-helper sidecar generalizes to a shared
  trust-anchor-helper consumed by both cloister + signet.
- `cloister-12e706` — `task dev:bootstrap` + CI ephemeral-keystore
  integration so the no-fallback contract is ergonomic to live with.

Together these four beads form the "trust-anchor discipline" workstream:
no long-term key material in process heaps, no plaintext in committed
config, dev/prod path parity, both cloister + signet aligned on the
same model.

### Status (v2 delta)

- ADR-0014 amended (this section).
- `cloister-125199` tracks the implementation: config.capnp edits,
  vault DO error path, lint update, GETTING-STARTED rewrite.
- The other three beads track dependent + cross-repo work.
