# Confinement model — how cloister isolates what it runs

This is the operator-facing companion to
[`tenancy-model.md`](tenancy-model.md). Tenancy answers *"which tenant is
which, and who may reach it."* Confinement answers *"when cloister runs a
thing — a harness, a tool, a pod — what can that thing actually touch?"*

The one principle underneath everything here: **one declared, default-deny,
fail-closed policy drives two enforcement planes at once.**

- **The cloister plane** — the V8-isolate boundary, service-binding-as-syscall
  (ADR-0013), the lease gate, and a vault that gives a request its credential
  on the way out (ADR-0082). This is what a
  *bundle* declares in the manifest. The parser holds each cluster's
  declaration to its rules, and `lint:bundle-isolation` holds this repository's
  clusters and the configs they render (the invariants
  [the script](../../lint/bundle-isolation.mjs) states).
- **The kernel plane** — an OS sandbox (Seatbelt on macOS, Landlock on Linux)
  applied to a *host process* so its filesystem and network reach are cut to an
  allow-list. This is what `cloister-harness` applies today, and what the
  libkrun compute-substrate (ADR-0044) will strengthen.

The two are not stacked layers glued together — they derive from the same
declaration, so a confined thing's reach is the *same* whether you read it as
"what the bundle declares" or "what the kernel enforces."

---

## Default-deny is the contract, and it is not free

Everything cloister confines is **allow-list, deny-by-default**: a path or a
network egress that is not explicitly granted is denied. That is the whole
security value — "give the harness its tools" must never mean "give the harness
the disk."

**But default-deny is not automatic on every axis.** The kernel sandbox's
filesystem is allow-list by construction (no grant → no access), but its
*network* default is *allow-all*. So the sandbox blocks the network itself, and
opens only the one loopback port its policy names (`network.connectLocal`). A
policy that names none reaches nothing, and one that asks for what the sandbox
cannot hold, a hostname or a second port, is refused before the harness starts.

---

## Confining a harness (shipped)

A *harness* is an agent runtime — Claude Code, Codex — that you point at cloister
instead of at the model provider directly. Confining it means: it reaches the
model **only** through cloister's vault proxy, and it cannot read your secrets or
the wider disk while doing so.

### Run it

```sh
cloister run --harness claude-code --repo /abs/path/to/repo
```

This makes the run's certificate authority, starts cloister + the lease shim, then launches your
harness **kernel-confined** via the `cloister-harness` binary
(`tools/harness-sandbox/`), confined to the repositories you name
([`RUNNING.md`](../RUNNING.md)). With `--no-sandbox`, the same command prints an
`export ANTHROPIC_BASE_URL=…` line and you launch the harness yourself,
unconfined — useful for debugging, but not the isolated path.

### What it confines to

`cloister run` writes the run's confinement/v1 manifest into its policy
(`policy.json`, in the run's own directory), and `cloister-harness` checks that
the run's identity commits to it, compiles it into the kernel's rules and
applies them: the manifest is the only list of grants the sandbox is given
([ADR-0042](../adr/0042-turnkey-harness-dev-run.md), amended 2026-12-22). The
harness gets:

| Grant | Why |
|---|---|
| **rw** each `--repo` | the code it's working on |
| **rw** `~/.claude` and `~/.claude.json` (harness state) | sessions, config |
| **rw** a scratch directory of the run's own, as `TMPDIR` | made for the run and removed when the harness ends, so no two runs share one |
| **ro** the harness binary + system dirs | so it can actually start (dylibs, `~/.local/bin`) |
| **network: blocked**, except the shim's port on localhost (**`:8799`**, or what `--shim-port` says), to dial | the vault-proxy seam — its *only* egress (`connectLocal`); the harness may not listen on it |

Everything else is denied, and every outbound host but the proxy. No grant is,
holds or lies inside `~/.ssh`, `~/.aws` or `~/.config/gcloud`: the sandbox
applies grants alone, so a run that would grant one refuses to start rather
than carve it out. The model credential never enters the harness's
environment — cloister injects it at the proxy and **receipts every call**
(`cloister/credential-isolation/v1`).

No grant reaches a tree the run is served from: the cloister checkout, which
holds the vault's key (`.env.local`), the gateway's state (`.wrangler/`) and
the code `wrangler dev` reloads, and each companion Worker's directory. A run
checks every grant against them, a system directory as much as a `--repo`, and
refuses to start when one is the tree, lies inside it or holds it
([ADR-0042](../adr/0042-turnkey-harness-dev-run.md), amended 2026-12-21). Nor
does one reach the directory runs keep what they give the gateway in, the dev
CA's master and, in custody, the harness's key
(`~/.local/state/cloister/harness-runs/`, beneath `$CLOISTER_STATE_DIR` when
that is set; amended 2026-12-22), or the one they keep the receipts their
harness shim verifies in (`harness-receipts/`, beside it;
[ADR-0040](../adr/0040-harness-in-cloister.md), amended 2026-12-24).

### What is proven today

A confined harness has been verified end-to-end against the live stack: the real
harness executes confined, reaches the vault proxy (a receipt fires), and is
denied `~/.ssh` (EPERM) and all direct external network. See
[`tools/harness-sandbox/README.md`](../../tools/harness-sandbox/README.md) for the
invariant tests.

### A note on credentials and the Keychain

The nono base profile denies the macOS Keychain Mach services (`securityd`,
`keychaind`) by default, so a confined harness *cannot* read an OAuth token that
lives in your login Keychain. Export the provider's API key instead: the run
gives it to the gateway, whose vault puts it in each call to the provider, and
the harness is never given it ([`RUNNING.md`](../RUNNING.md#prerequisites)).

---

## Confining services / tools / pods (partly shipped)

A *service* (a `tenants/` backend — an MCP server, a Durable Object, a proxied
tool) is confined along the **cloister plane** wherever it runs, and has a
kernel of its own where it is placed in a microVM.

### What's enforced now

- **Tier boundary** (ADR-0011) — every bundle is `hypervisor` or `cluster` tier;
  a hypervisor-layer bundle must carry a non-empty rationale, and a cluster-tier
  one lists no credential binding. The parser refuses a cluster that breaks
  either (ADR-0025, amended 2026-12-28).
- **Slice-grant** (ADR-0013) — a bundle reaches a credential or a peer bundle
  *only* through a declared service binding; cluster-tier bundles can't hold vault
  bindings. `lint` Inv 1, 2, 4, 5.
- **Multi-tenant chain** (ADR-0034) — `tenantDispatch row.binding → env row →
  connection → bundle ← input.tenancy.host` for per-tenant deployments. The
  parser refuses a `perTenant` bundle no tenant reaches and an input whose tier
  is not its host's; `lint` Inv 7 holds a row to the bundle its input runs in.
- **Process/container separation** — `deployment/cluster-in-a-pod.md` runs each
  service as its own container with its own bindings; peers reach each other only
  over declared connections.

These are **declarative**: the isolation is what the manifest says. `cloister`
refuses a cluster that breaks a rule the parser holds, and in this repository
`task lint` fails the build if a bundle's declared reach violates an invariant.
See [`tenancy-model.md`](tenancy-model.md) and
[`backend-kinds.md`](backend-kinds.md).

- **A guest of its own** (ADR-0070) — a bundle placed `microvm` runs with its
  own kernel, and holds only the sockets its declared ports and connections
  grant, so it has nothing else to dial. `cloister cluster up --env <env>`
  starts it, on macOS on arm64 alone today.
- **Needs, not grants** (ADR-0078) — a bundle declares what it needs: its ports,
  its connections, the workspace, the state it keeps. Each placement gives it
  that or refuses the bundle by name, and `cluster.toml` takes no list of what a
  bundle may touch beside it (§9).
- **A way out of the cluster is a need too** (ADR-0078 §10) — a bundle that calls
  hosts outside the cluster says `outside = "any"`. One that does not has no way
  out in a microVM, nor under compose unless its port is published on the host.
  On Kubernetes and Knative a NetworkPolicy refuses its pods every host outside,
  but at port 53, where names are looked up. Cloud Run does not hold one in yet.
  `cloister cluster graph` says of each bundle what holds it, or that nothing
  does. No field says which hosts (`cloister-1569a0`).
- **Root is a need too** (ADR-0078 §11) — a bundle whose program needs root says
  `needsRoot = true`, and keeps root's rights over its own container's files and
  users. Under compose, and on Kubernetes and Knative, any other keeps none of
  root's rights and can gain none, whatever user its image starts it as. In a
  microVM a program is root of a kernel of its own.
- **A pod is a guest of its node** (ADR-0078 §12) — no field asks for a node's
  own network, processes or files, so `cloister cluster k8s` refuses a manifest
  whose pods do, and the namespace it writes for a bundle placed `kubernetes`
  has the cluster refuse any other such pod. A node's directory, a share or a
  disk reaches a pod by a claim, from a volume that whoever runs the cluster
  applies. The priorities that a cluster has for its own pods are held the same
  way, by a quota in that namespace.
- **A token for the cluster's API is for a bundle that calls it** (ADR-0078 §14)
  — such a bundle declares a connection to its cluster's API server. The pods of
  any other hold no token for that server: `cloister cluster lower` writes that
  they don't, and `cloister cluster k8s` refuses a manifest that does not say
  it.
- **What holds a bundle is not the bundle's to change** (ADR-0078 §15) — what
  its program may do at that server is what a Role in its manifest says.
  `cloister cluster k8s` refuses one by which the program could change its
  Namespace or the policies there, or reach past its bundle. It refuses what is
  the whole cluster's too: whoever runs the cluster applies that.

### What's forthcoming

Every bundle as a guest ([ADR-0080](../adr/0080-the-host-runs-the-platform-every-bundle-is-a-guest.md)),
with a filesystem the host mediates (ADR-0043, ADR-0044). Until then a bundle
that runs as a process or a container is held by the V8-isolate boundary, the
declarative slice-grants and its container, whose kernel is its host's, **not**
by an OS sandbox of its own.

---

## The per-tool checklist

For any tool you mount in the cluster, the operator questions are the same three,
and each has a home:

1. **Use it** — its tools, scopes, and endpoint: its page under
   [`tenants/`](../tenants/) + [`integration/mcp-client.md`](../integration/mcp-client.md).
2. **Configure it** — its backend kind + bindings:
   [`backend-kinds.md`](backend-kinds.md), [`bundle-topology.md`](bundle-topology.md),
   and [`authoring-server-json.md`](../integration/authoring-server-json.md).
3. **Confine it** — its tier, its slice-grants and where it is placed: this
   doc + [`tenancy-model.md`](tenancy-model.md).

The `tenants/` pages own #1 and #2 per tool. #3 is the model above, the same for
every tool.
