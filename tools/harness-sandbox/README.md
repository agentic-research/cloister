# harness-sandbox — kernel-level harness confinement via nono

This is the **pluggable sandbox behind cloister's UDS/HTTP seam**
(cloister-24717d, ADR-0040/0024 credential-isolation plane). The agent
harness runs kernel-confined; its only way out is the seam cloister
already exposes — localhost HTTP (`http://127.0.0.1:<port>/vault/proxy`)
and unix sockets. That confinement **is** the isolation: v8's isolate
boundary protects cloister's inside; this protects the host from the
harness.

- **Today: the [nono](https://nono.sh) CLI.** Constellation-native (LLO's
  `ll-open/sign` already depends on the `nono` crate), capability-based,
  kernel-enforced — Seatbelt on macOS, Landlock on Linux, one flag
  surface for both. No VM.
- **Later: libkrun (ADR-0044).** The stronger swap-in — a hardware-backed
  microVM behind the *same* seam. Nothing about the shim, the vault
  proxy, or the transport changes when the provider swaps; only the
  confinement mechanism does.

## What the confinement enforces

| Surface | Policy |
|---|---|
| `$HOME` | **Denied by default** — `~/.ssh`, `~/.aws`, dotfiles, everything. Kernel `EPERM`, not convention. |
| Workdir | `-a <workdir>` — the rw workspace (recursive). |
| Harness state | `-a ~/.claude` + `--allow-file ~/.claude.json` — its own config/session state and (audit mode) its OWN credentials. |
| Network (outbound) | `--block-net` + `--open-port <shim port>` — external connects fail `EPERM` before a packet leaves. Port-filtered on both platforms. `--allow-unix-socket <path>` for UDS seams. |
| Network (bind/inbound) | **macOS: NOT restricted.** Seatbelt cannot filter bind or inbound by port, so nono emits an unqualified `(allow network-bind)` + `(allow network-inbound)` whenever localhost TCP is permitted at all — verified in the locked nono 0.70.0, `src/sandbox/macos.rs:812`. A confined harness may open a listener on any port and accept from any source; that is a channel out of the sandbox which does not traverse the vault proxy and emits no receipt. Linux (Landlock V4+) does restrict it. Tracked as `cloister-2d420c`. |
| System | nono default-allows system/toolchain paths + `/tmp` so binaries load. Don't stage secrets in `/tmp` — `$HOME` is the protected surface. |

## Usage

Wired into the ADR-0042 turnkey run:

```sh
SANDBOX=nono task harness:dev
```

launches cloister (:8787) + the lease shim (:8799), then the harness
(`HARNESS_CMD`, default `claude`) under this binary, as `cloister run` does.
Its environment holds only what the run's policy names: the target's base-URL
variable pointed at the shim, and none of the credentials the target reads.
`SANDBOX` unset keeps the existing print-the-export-line behavior.
`HARNESS_WORKDIR` overrides the workdir (default: cwd).

Standalone shape:

```sh
nono run -a <workdir> --allow-cwd \
  -a ~/.claude --allow-file ~/.claude.json \
  --block-net --open-port <cloister-port> \
  [--allow-unix-socket <sock> | --allow-unix-socket-dir-bind <sockdir>] \
  -- <harness cmd>
```

## Deliberate non-overlap: nono's credential proxy is NOT used

nono ships its own credential-injection reverse proxy (`--credential`,
`--proxy-port`) plus rollback + audit. Cloister already IS the
credential plane here — `/vault/proxy` holds custody (or receipts the
harness's own auth in audit mode). **Do not double-proxy.** nono is used
strictly for filesystem + process confinement. Whether cloister should
some day *delegate* credential injection to nono's proxy (or keep its
own) is an open design question — a future ADR, not this wiring.

## The policy: one confinement/v1 manifest (ADR-0042, amended 2026-12-22)

`cloister-harness <policy.json>` confines the harness to the run's
confinement/v1 manifest, which the policy carries, and to nothing else: it
compiles the manifest into the rules it applies itself
(`capabilities_from_manifest`), as ley-line-open's runtime compiles one, so the
manifest the run's identity commits to is the one applied. `cloister run`
writes the policy (`buildPolicy`, `cli/lib/harness/launch.mjs`):

```json
{
  "manifest": {
    "version": "cloister/confinement/v1",
    "fs": { "allow": ["/usr/bin/", { "path": "/abs/repo/", "mode": "rw" }, "…"] },
    "network": { "connectLocal": 8799 }
  },
  "commitment": { "cert_der_b64url": "…", "master_pub_b64std": "…" },
  "env_keep": ["HOME", "PATH", "…"],
  "env_set": { "…": "…" },
  "harness_bin": "/abs/path/to/harness",
  "harness_args": []
}
```

- `fs.allow`: a path that ends in `/` is a directory and everything beneath it
  (nono's `allow_path`), any other a file (`allow_file`); a string grants read,
  `{"path", "mode": "rw"}` read and write. Each is written as the kernel
  resolves it (§2), and anything else is refused: nono grants the resolved
  path, so a link, or a path written with `.`, `..` or `//`, would grant one the
  manifest does not name.
- `network.connectLocal`, one port, is the shim's: the harness may dial it on
  loopback and may not listen on it (nono's one-way `proxy_only`; on macOS it
  emits outbound alone, `cloister-2d420c`). With none the network is blocked.
- A dimension the binary does not apply refuses the run: `allowHosts` (nono
  filters by port, not by host), a second port, `port`, `unixSocket` and
  `credentialSource`.
- `env_keep` and `env_set` are what the manifest does not model: the names the
  harness keeps from the binary's own environment, those of them it has, and
  the values the run sets, its base URL and scratch directory. The harness
  starts from an empty environment and is given these alone, so a credential
  reaches it only if the policy names it, and no run's does (ADR-0064, amended
  2026-12-22). A name no environment can carry, or one the policy keeps or
  sets twice, refuses the run.
- On Linux the binary empties its capability sets and sets `no_new_privs`
  before it execs the harness, so the harness holds no capability, whoever
  started it.

### §8 confinement commitment (cloister-c80953)

When the policy carries a `commitment`, the run's Interlace identity cert and the
CA master pubkey, the runner — **before** the irreversible `Sandbox::apply` —
`verify_cert_chain`s the cert against the master, extracts the committed
`confinementDigest` (Interlace extension OID `.1.7`), recomputes the BLAKE3-256
of the §7-canonical manifest it is about to apply, and **refuses to confine on
any mismatch**. This is fail-closed: a cert that commits *no* digest, a cert that
doesn't verify, or a manifest that digests differently all `bail!` before the
harness ever execs.

**Digest-required is expressed by presence of the commitment.** A policy that
carries one requires a valid, digest-committing cert — there is no opt-out once
it's declared. A policy *without* one runs the harness confined but
un-attested: that is a deliberate deployment choice, the same
**deployment-binding granularity** the lease gate uses with
`INTERLACE_ROOT_PUBKEY` — NOT a per-request bypass. `cloister run` always
writes one, so a confined run is attested end-to-end, and a run with
`--no-sandbox` writes no policy, and its identity commits to no manifest.

## Tests

`test/nono-isolation.test.mjs` (node:test, part of `task lint` via
`test:node`; skips when the nono CLI isn't installed, otherwise
runs on darwin AND linux) proves each row of the table above against a
real `node` binary, a `$HOME` decoy secret that provably exists, and
live localhost/UDS listeners. A denial only counts when it's a nonzero
exit **plus** the kernel `EPERM`/`EACCES` message — empty output is
never accepted as evidence, and `ENOENT` fails the test (the target must
exist for the denial to mean anything). The decoy deliberately does NOT
live under `os.tmpdir()`: nono default-allows the temp dirs, so a decoy
there would prove nothing.

`test/cloister-harness-binary.test.mjs` (`task test:harness-binary`) drives
the built binary, the artifact that ships, rather than the nono CLI.

The crate's own tests run with `task harness:sandbox:test`, in
`verify:strict`: the commitment check (a manifest that matches the
certificate's digest runs; a widened one, a certificate that commits no
digest and one signed by another master are refused), the §7
canonicalizer, held to every case of LLO's confinement/v1 vectors, vendored in
`test/fixtures/llo-confinement-v1` by `gen/vendor-llo-spec.mjs`, and the
compile: each grant applied as written and the shim's port one way, the
network blocked with no port, and each path the kernel resolves to another and
each dimension it does not apply refused.

## History: the hand-rolled Seatbelt profile

The first iteration of this directory was a hand-written deny-default
`sandbox-exec` profile, proven working against real Claude Code
(macOS-only). It was retired in favor of nono — same Seatbelt mechanism
under the hood, but nono owns the low-level allowances (dyld cache,
`file-map-executable`, mach-lookup, the `/private/var/db/timezone` chain
that SIGTRAPs bun binaries…) and adds Linux. If you ever need the raw
profile + its test, they live at commit `12f4442`.
