---
title: "Threat model — Interlace lease + attestation surface"
status: Living (drafted 2026-05-09; each status update is a dated section below)
scope: cloister-bd7770 (lease middleware, shipped), cloister-9d49eb (cert chain verifier, shipped), cloister-bd5241 (TS wrapper, shipped), cloister-bdcbe7 (peer_attestations, shipped), cloister-bdef0c (disclosure endpoint, shipped), cloister-c80953 (confinement/v1 §7 identity-digest verify — the runner recomputes the enforced manifest's BLAKE3 digest and fail-closes against the cert-committed value before Sandbox::apply; shipped)
related_adrs:
  - 0007-interlace-substrate.md
  - 0011-hypervisor-bundle-boundary.md
  - 0012-truststore-vs-beadstore.md
audit_log: _agent_log/theoretical-foundations-analyst_2026-05-09_agent_log.md (gitignored)
---

> Audience: the careful reviewer in six months who has forgotten everything
> and needs to know whether to trust this surface. The order is per-seam
> from outside in. The honest disposition of each invariant — what holds it, or
> that it is open — is recorded in §11 *Test contract*. Do not skip §11; that
> is where the tests-vs-claims accounting lives.

## Status update 2027-01-01 — the gateway on Kubernetes

The gateway's bundle may be placed on Kubernetes, where what it serves is a
ConfigMap that `cluster k8s` writes (ADR-0090 §4, amended the same day, a second
time). The gateway reads it as it starts, and Kubernetes makes no pod anew for a
ConfigMap that has changed.

| Row | Change | Test |
|---|---|---|
| P.10 | **Changed**: a gateway on Kubernetes serves what `cluster.toml` declares once what `cluster k8s` writes has been applied again, as one under compose does once `cluster up` has run | `cli/test/cluster/manifest-gateway.test.mjs`, and the `lowered-gateway` CI job |
| §13.16 | **Changed**: no program of the bundle that runs the gateway is given a right to change what the gateway serves | `cli/test/cluster/manifest-rights.test.mjs` |

## Status update 2027-01-01 — a running gateway follows its declaration

The gateway reads `gateway/` as it starts, and compose compares no file that a
container mounts. So `cluster up` records what the gateway serves where compose
does look (ADR-0090 §4, amended the same day).

| Row | Change | Test |
|---|---|---|
| P.10 | **Added**: a gateway that runs under compose serves what `cluster.toml` declares once `cloister cluster up` has run again | `cli/test/cluster/gateway-drift.test.mjs`, `cli/test/cluster/compose-up.test.mjs`, and the `compose-serves` CI job |

## Status update 2027-01-01 — what a newer workerd hands on, and what it keeps

The gateway moved to a newer workerd (ADR-0001, amended the same day). It hands
a request's `Host` on as it was sent, passes over an interim response, and can
send what its Workers do to a collector (ADR-0002 and ADR-0013, amended the same
day).

| Row | Change | Test |
|---|---|---|
| L.41 | **Changed**: a request whose `Host` says more than a host and a port names no host, and gets the one 404 | `test/routes/gateway-names.test.ts`, `gen/test/emit-workerd-code.test.mjs` |
| D.11, W.9 | **Changed**: a peer's interim response is passed over, and its client gets the answer that follows. One with no answer after it gets the 502, as before | `gen/test/emit-workerd-code.test.mjs` |
| W.25 | **Added**: the workerd that runs the gateway sends what its Workers do to no collector | `lint/test/workerd-start.test.mjs`, `lint/test/bundle-isolation.test.mjs` |

## Status update 2027-01-01 — what a Worker's port answers beside the Worker

`wrangler dev` serves an explorer of a Worker's stores at the Worker's own port,
and asks for no credential there. So each one that cloister starts is told to
serve none (ADR-0042).

| Row | Change | Test |
|---|---|---|
| P.9 | **Added**: the port of each Worker that wrangler serves for cloister answers as the Worker alone | `cli/test/harness/run-wrangler.test.mjs`, `dev/test/cluster-dev.test.mjs` |

## Status update 2027-01-01 — a pod's priority

A cluster has two classes of priority for its own pods, and takes a pod of
either in any namespace. Where a node has no room, such a pod has others put off
it. So no bundle's pod is of one (ADR-0078 §12).

| Row | Change | Test |
|---|---|---|
| §13.15 | **Changed**: a manifest's pod is of no priority that the cluster has for its own. A quota in the namespace of a bundle placed `kubernetes` has the cluster refuse any other | `cli/test/cluster/k8s-privileges.test.mjs`, `dev/test/pod-levels.test.mjs` |

## Status update 2027-01-01 — one more advisory for what the key helper reads the Secret Service through

| Row | Change | Test, or where it is tracked |
|---|---|---|
| 17.14 | **Changed**: RUSTSEC-2026-0752 names a deadlock of a program that serves objects on the bus with zbus 4, and the key helper serves none. The row stays open | `ley-line-open-275db8`. `lint/test/rust-audit.test.mjs` holds each exception to the one lock it is for, and to the work that ends it |

## Status update 2026-12-31 — what a pod's volumes bring

A pod's node gets its volumes for it, and no policy on what the pod calls holds
a node. So a pod's volume is its namespace's, a claim or an image
(ADR-0078 §12).

| Row | Change | Test |
|---|---|---|
| §13.15 | **Changed**: a manifest's pod has no volume that its node gets from elsewhere, such as an `nfs` share. One that a driver of the cluster's makes of what the manifest says to it is printed, and a strict run refuses it. `--locked` holds an image that is a volume to a digest | `cli/test/cluster/k8s-privileges.test.mjs`, `cli/test/cluster/locked.test.mjs` |

## Status update 2026-12-31 — what a Knative bundle's program may run

Nothing holds a pod in a Knative bundle's namespace that is not its Service's.
So the bundle's program is given no right to run one there (ADR-0078 §15).

| Row | Change | Test |
|---|---|---|
| §13.16 | **Changed**: no Role lets a Knative bundle's program run a pod in its namespace, or add a container to one there. A `kubernetes` bundle's may, and is held as before | `cli/test/cluster/manifest-rights.test.mjs` |

## Status update 2026-12-31 — how callers outside the cluster reach a Knative bundle

No policy says who calls a Knative bundle. So its manifest holds no way in from
outside the cluster but the route that Knative gives its Service, and that where
its port says so (ADR-0070 §2).

| Row | Change | Test |
|---|---|---|
| §13.17 | **Closed**: a Knative bundle's manifest leads callers outside the cluster to it only where its port has `expose = "edge"`, and by Knative's own route | `cli/test/cluster/knative-routes.test.mjs`, and the `lowered-knative` CI job |
| §13.16 | **Changed**: no program is given a right to open such a way, or to have Knative run pods in a `kubernetes` bundle's namespace | `cli/test/cluster/manifest-rights.test.mjs` |

## Status update 2026-12-31 — what a manifest holds beside its pods

A bundle's manifest holds nothing that is the whole cluster's, and lets no
program of its bundle undo what holds it (ADR-0078 §15).

| Row | Change | Test |
|---|---|---|
| §13.16 | **Closed**: what a manifest lets its bundle's program do at its cluster's API server is read, and held to its own bundle | `cli/test/cluster/manifest-rights.test.mjs`, and the `lowered-kind` CI job |
| §13.17 | **Added**: a manifest holds no object that is in no namespace, but for its bundle's own Namespace, and lists no address for a Service | `cli/test/cluster/manifest-scope.test.mjs`, `dev/test/cluster-kinds.test.mjs`, and the `lowered-kind` CI job |

## Status update 2026-12-31 — what a pod holds for its cluster's API server

A pod holds a token for its cluster's API server only where its bundle declares
that it calls that server (ADR-0078 §14).

| Row | Change | Test |
|---|---|---|
| §13.16 | **Added**: a pod holds no such token unless its bundle declares the call. **Added, open**: what a pod that no manifest shows holds, and what the account of a bundle that calls that server may do there | `cli/test/cluster/manifest-tokens.test.mjs`, and the `lowered-kind` and `lowered-knative` CI jobs |

## Status update 2026-12-31 — what a container reaches of its engine's host

Under compose each internal network asks that the engine's host has no IPv4
address on it, and that it has no IPv6. Docker holds both. The host of podman run
as root is reached there all the same (ADR-0078 §13).

| Row | Change | Test |
|---|---|---|
| §13.14 | **Changed**: under Docker, a container on internal networks alone reaches nothing that its engine's host serves. Under podman run as root it still does, at the host's address on the network | `cli/test/cluster/outside.test.mjs`, the `compose-hold` CI job |

## Status update 2026-12-31 — what a manifest asks for on Kubernetes

`cluster k8s` holds a manifest that an operator wrote to what its bundle
declares, and its pods to what a guest of their node may ask for (ADR-0078 §12).

| Row | Change | Test |
|---|---|---|
| §13.15 | **Closed**: an operator's own manifest says what its containers keep of root's rights, and is held to its bundle's declaration. **Added**: a pod asks for nothing that is its node's. **Added, open**: what a pod that no manifest shows keeps, and what it asks for in a Knative bundle's namespace | `cli/test/cluster/k8s-privileges.test.mjs`, `dev/test/pod-levels.test.mjs`, and the `lowered-kind` CI job |

## Status update 2026-12-31 — what a container may do as root

A bundle whose program needs root says so, and any other container keeps none of
root's rights (ADR-0078 §11).

| Row | Change | Test |
|---|---|---|
| §13.15 | **Added**: a container keeps no right of root's that its bundle does not ask for | `cli/test/cluster/privileges.test.mjs`, `cli/test/cluster/compose-up.test.mjs`, `cli/test/runtime/emit-host-launch-plan.test.mjs`, and the `compose-hold`, `lowered-kind` and `lowered-knative` CI jobs |

## Status update 2026-12-31 — what starts a gateway asks first

What starts the gateway from a cluster directory's files compares them with what
its `cluster.toml` renders now (ADR-0090 §4, amended 2026-12-31).

| Row | Change | Test |
|---|---|---|
| P.8 | **Added**: the gateway that is started is the one `cluster.toml` declares now, or none is | `cli/test/cluster/gateway-drift.test.mjs`, `cli/test/cluster/compose-up.test.mjs`, `cli/test/harness/served-declaration.test.mjs`, `cli/test/dev/cli-dev.test.mjs`, `dev/test/cluster-dev.test.mjs`, `dev/test/serve-local.test.mjs`, `dev/test/bench-cold-start.test.mjs` |

## Status update 2026-12-31 — a listing that comes in pages

An upstream may list its tools in several pages, and the gateway reads every one
of them (ADR-0006, amended 2026-12-31).

| Row | Change | Test |
|---|---|---|
| L.45 | **Added**: what an upstream lists is read to its last page, or not taken, and an upstream whose pages do not end is asked for no more of them | `test/manifest/mcp-proxy-dynamic.test.ts`, `test/manifest/vaulted-upstream.test.ts` |

## Status update 2026-12-31 — an input names a vault service

An input may name the vault service that makes its backends' requests, as a
backend `cluster.toml` declares may (ADR-0092, amended 2026-12-31).

| Row | Change | Test |
|---|---|---|
| W.24 | **Added**: which vault service makes the requests of an input's backends is `cluster.toml`'s to say | `cli/test/cluster/resolve-inputs.test.mjs`, `cli/test/cluster/cluster-lock.test.mjs`, `cli/test/cluster/input-connection.test.mjs`, `cli/test/cluster/emit-gateway.test.mjs` |

## Status update 2026-12-31 — a run changes one vault service

A `cloister run` admitted its peer to every service of the vault. It admits it to
the one its harness uses, and leaves each other as it is declared (ADR-0042,
amended 2026-12-31). §19 says what that leaves a run's gateway.

| Row | Change | Test |
|---|---|---|
| R.25 | **Added**: a run opens one service of the vault to its peer, the one its harness uses | `test/routes/vault-proxy-dev-mode.test.ts`, `cli/test/harness/run-variables.test.mjs` |

## Status update 2026-12-31 — a backend's credential is the vault's

An `mcpProxy` backend may name a vault service, and the vault then makes each of
its requests, with the credential its server asks for (ADR-0092).

| Row | Change | Test |
|---|---|---|
| W.10 | **Changed**: names what the client of such a backend's tool is told where the vault refused the call | `test/manifest/vaulted-upstream.test.ts` |
| W.14 | **Changed**: names what holds a tool's call through the vault to it | `test/manifest/mcp-proxy-dynamic.test.ts` |
| W.21 | **Added**: a backend's requests go through the one vault service its declaration names, and naming it opens that service to no peer | `test/manifest/vaulted-upstream.test.ts`, `test/manifest/declaration.test.ts`, `test/manifest/runtime.test.ts` |
| W.22 | **Added**: a call through it is made for the peer its lease names, or not at all | `test/manifest/vaulted-upstream.test.ts` |
| W.23 | **Added**: what one peer's requests cause is spent from that peer's own budget and rate, and refuses no other | `test/manifest/vaulted-upstream.test.ts` |

## Status update 2026-12-31 — what several clients wait for is seen through

A listing of an upstream's tools, and a session with it, are asked for once for
the requests that need them at the time (ADR-0006, amended 2026-12-31).

| Row | Change | Test |
|---|---|---|
| L.44 | **Added**: a client that leaves ends what its request asked for it alone, and no request waits for a shared ask longer than 30 seconds after it began | `gen/test/emit-workerd-code.test.mjs`, `test/manifest/shared-ask.test.ts`, `lint/test/kept-promises.test.mjs` |

## Status update 2026-12-30 — what a manifest lets a bundle's pods call

The NetworkPolicies in a bundle's manifest are held to what `cluster.toml` says
the bundle calls (ADR-0070 §4).

| Row | Change | Test |
|---|---|---|
| §13.14 | **Changed**: one that lets the pods of a bundle call what its connections do not reach is refused, unless the bundle declares a way out | `cli/test/cluster/manifest-policies.test.mjs` |

## Status update 2026-12-30 — what a bundle's pods may call

On Kubernetes and Knative a NetworkPolicy holds the pods of a bundle to what its
connections reach, unless it declares that it calls hosts outside the cluster
(ADR-0070 §4, ADR-0078 §10).

| Row | Change | Test |
|---|---|---|
| §13.14 | **Changed**: a bundle on Kubernetes or Knative that declares no way out is refused every host outside, but at port 53, and the cluster's API server | `cli/test/cluster/pod-calls.test.mjs`, the `lowered-kind` and `lowered-knative` CI jobs |

## Status update 2026-12-30 — a bundle that calls out of the cluster says so

A bundle declares that it calls hosts outside the cluster, and one that does not
has no way out where its placement can hold it to that (ADR-0078 §10).

| Row | Change | Test |
|---|---|---|
| §13.14 | **Added**: what leaves a cluster, and what holds a bundle that declares no way out | `cli/test/cluster/outside.test.mjs`, the `compose-hold` CI job |
| W.7 | **Changed**: what the gateway requests with no binding goes to `internet` where its bundle declares that it calls hosts outside the cluster, and to the no-network Worker where it does not | `lint/test/bundle-isolation.test.mjs`, `cli/test/cluster/gateway-config.test.mjs` |

## Status update 2026-12-29 — a service's credential is a secret the deployment gives

Outside dev mode nothing put a credential in the vault, so a deployed gateway
could use none of its services. A service names the binding that holds its
credential now, and the deployment gives that binding as a secret (ADR-0058,
amended 2026-12-29). A run in custody gives its key the same way, and the dev
seed is gone (§19).

| Row | Change | Test |
|---|---|---|
| W.17 | **Added**: a credential the declaration names goes to the upstream its service declares, for the callers that service admits | `test/vault-store.test.ts`, `test/routes/vault-proxy-route.test.ts` |
| W.18 | **Added**: it is given as a secret, and is written in no file this repository renders or ships | `cli/test/cluster/gateway-config.test.mjs`, `lint/test/binding-parity.test.mjs` |
| W.19 | **Added**: no secret the gateway reads for itself is a service's credential | `test/manifest/vault-proxy-services.test.ts`, `cli/test/cluster/gateway-config.test.mjs`, `test/vault-store.test.ts` |
| W.20 | **Added**: a service whose credential is not given sends nothing, and only the audit says that it lacks one | `test/vault-store.test.ts`, `cli/test/cluster/vault-credentials.test.mjs` |
| W.4 | **Changed**: a secret the vault reads from a binding is held to the rule a stored one is | `test/vault-store.test.ts` |

## Status update 2026-12-29 — a secret is given to the gateway as one

Two of the values the gateway's code reads by a name of its own are secrets.
Each deployment path takes them from its store of secrets alone (ADR-0090 §5,
amended 2026-12-29).

| Row | Change | Test |
|---|---|---|
| L.43 | **Added**: a secret the code reads by name is written in no configuration file, on either path | `cli/test/cluster/gateway-config.test.mjs`, `lint/test/binding-parity.test.mjs` |

## Status update 2026-12-29 — two more advisories for what the key helper reads the Secret Service through

| Row | Change | Test, or where it is tracked |
|---|---|---|
| 17.14 | **Changed**: a message zbus 4 finds invalid can end the key helper's read of a key too (RUSTSEC-2026-0740). What RUSTSEC-2026-0741 names in zvariant, the helper does not reach. The row stays open | `ley-line-open-275db8`. `lint/test/rust-audit.test.mjs` holds each exception to the one lock it is for, and to the work that ends it |

## Status update 2026-12-28 — a body is read once the gate admits its certificate

The lease signs a request's body, so each route read its body before its lease
was checked. The certificate is judged by the request's head alone. The gate
checks that first now, reads the body itself, and checks the signature over it
before anything reads what the body says (ADR-0053, amended 2026-12-28). What
comes before that costs the gateway little, so no limit by address stands in
front of it (amended again 2026-12-28).

| Row | Change | Test |
|---|---|---|
| L.18 | **Changed**: a body is held for a caller whose certificate the gate admits, up to its route's bound, and what a refused caller still sends is read past, so that it reads why | `test/routes/lease-middleware.test.ts`, `test/routes/lease-gate.test.ts`, `test/wire/bounded-body.test.ts`, `gen/test/emit-workerd-code.test.mjs`, and each route's tests (the row names them) |
| L.42 | **Added**: what a message holds is read for the caller whose lease signs it, and changes nothing of what another is told | `test/routes/lease-middleware.test.ts`, `test/mcp-auth.test.ts`, `test/contracts.test.ts`, `test/routes/well-known-identity.test.ts` |
| W.12 | **Changed**, still open: the vault's route reads a call's body for a caller whose certificate the gate admits, and still reads no bound | `cloister-ca2582` |
| 6.5.4 | **Changed**, still residual: the vault's route asks no limit by address before the gate. Refusing a certificate costs less than twice the gateway's 404, and callers that share an address shared its limit | How many requests arrive is for what stands in front of the gateway (§13.7.6) |

## Status update 2026-12-28 — a receipt is read key by key, as its bytes write it

A commitment holds the keys RECEIPTS.md §2.1 names, and no other. The reader
gives a map each key its bytes hold, and each text whole, so `__proto__`, which
an object of JavaScript's has by itself, and a key that starts with a byte
order mark are keys the spec does not name, as any other is.

| Row | Change | Test |
|---|---|---|
| R.9 | **Changed**: held by keys beside a commitment's own too, which changing one byte does not write | `test/wire/receipts.test.ts`, `cli/test/harness/dev-authority.test.mjs` |

## Status update 2026-12-28 — the certificate wrapper holds what the lease check calls

Section S named three tests of a CMS signature's check, which no route made, and
of a buffer copied into the wasm and read back. The gateway makes one call into
that wasm, a certificate's check, and each row names a test of it now.

| Row | Change | Test |
|---|---|---|
| S.1, S.2 | **Changed**: held by the certificates the gateway's check reads | `test/wire/signet-verify.test.ts` |
| S.3 | **Changed**: a call leaves the wasm's memory no larger than it found it. The test before allowed more growth than its 25 calls could leave behind | `test/wire/signet-verify.test.ts` |
| S.4 | **Changed**: a certificate another key signed is refused, which row 6.1.2 cites it for. It was about a CMS signature | `test/wire/signet-verify.test.ts` |
| S.6 | **Changed**: held by a certificate whose claims are one byte longer than the gateway gives the wasm room for | `test/wire/signet-verify.test.ts` |

## Status update 2026-12-28 — the headers kept for the vault's proxy are its alone

credential-isolation/v1 keeps `Server` and `Interlace-Receipt` for the proxy to
write (`proxy-envelope.md`, "Response"). An answer that comes through the vault
carries either only as the gateway writes it (ADR-0082, as amended 2026-12-21).

| Row | Change | Test |
|---|---|---|
| W.9 | **Changed**: an upstream's own `Interlace-Receipt` does not return, as its `Server` does not | `test/routes/vault-proxy-reserved-headers.test.ts`, `test/routes/vault-upstream-answer.test.ts` |

## Status update 2026-12-28 — a vault's service is named by one rule

The route, the declaration's reader and the vault each said what a service may
be named, and they said three things. One rule says it now, the grammar
credential-isolation/v1 reads a request's path by (ADR-0082, amended
2026-12-28).

| Row | Change | Test |
|---|---|---|
| W.16 | **Added**: a service is declared, and a credential stored for it, under a name a request can give | `test/manifest/vault-proxy-services.test.ts`, `test/vault-store.test.ts` |
| V.1 | **Changed**: a refusal is written from its kind and the service's name, and is given nothing of the row | `test/security/prompt-injection.test.ts` |

## Status update 2026-12-28 — a cluster's own rules are held where it is read

What `cluster.toml` alone decides of a cluster is the parser's to hold, for
every cluster a command reads (ADR-0025, amended 2026-12-28). The lint held it,
for the clusters of this repository.

| Row | Change | Test |
|---|---|---|
| §13.7.7 | **Changed**: the parser refuses an input whose `trustedTier` is not its host's tier | `cli/test/cluster/hosts.test.mjs` |
| §13.8.4 | **Changed**: the parser refuses a `perTenant` bundle that no tenant reaches | `cli/test/cluster/per-tenant-placements.test.mjs` |

## Status update 2026-12-27 — the servers that read and write the workspace have a row

ley-line-open's daemon runs in the default cluster (ADR-0075 §21). It reads and
writes the workspace, as mache does, and is reached as mache is: at a port, by
callers it does not tell apart. §13.8.1 says that of rosary, and no section said
it of these two. §13.13 does:

| Row | Change | Test, or where it is tracked |
|---|---|---|
| §13.13 | **Added, open**: a call of mache's tools or of the daemon's carries no credential that tells the gateway's from another's | ADR-0024. The `compose-serves` CI job (`task smoke:compose-serves`) dials both ports from each network namespace of the running cluster |

## Status update 2026-12-27 — a disclosure page's cursor is sealed by the trust store

The cursor was signed under a key an operator set, and a gateway with none
served no page. TrustStore seals it now as it seals a tool's request state
(§13.12), under the key it makes, for the peer whose page gave it (ADR-0007,
amended 2026-12-27). What is sealed says which of the two a text is.

| Row | Change | Test |
|---|---|---|
| 9.4, D.5 | **Changed**: a page starts where a cursor the gateway gave with the same peer's page says, and a request that brings any other is refused | `test/routes/disclosure.test.ts`, `test/routes/sealed-text.test.ts` |

## Status update 2026-12-27 — each bundle has a network namespace of its own

mache serves on loopback alone, so under compose it ran inside the gateway's
network namespace, and was on every network the gateway is on. Its port says so
now, and a relay presents it (ADR-0091): workerd with one socket and one external
service, in mache's own namespace, with no Worker, no binding and no credential.
No bundle runs in another's namespace, and a declaration that asks for it is
refused.

| Row | Change | Test |
|---|---|---|
| §13.8.1 | **Closed**: the gateway's host is alone with rosary on its network, since mache has left the gateway's namespace. What stays open is that a call carries no credential that tells the gateway's from another's (ADR-0024) | `cli/test/cluster/emit-compose.test.mjs` (`emitCompose: a relay presents a port its program serves on loopback alone, and holds the bundle's network namespace`), and the `compose-serves` CI job (`task smoke:compose-serves`), which dials rosary from each network namespace of the running cluster |

## Status update 2026-12-27 — each Rust lock is audited by itself

`task rs:audit` read every `Cargo.lock` under the exceptions written for the key
helper's dependencies. It now reads each from its own directory, and those
exceptions are the `rs/` workspace's alone. The harness sandbox linked a client
for the platform's keyring and read no key with it, so it is built without one.
In §17 a row is added:

| Row | Change | Test, or where it is tracked |
|---|---|---|
| 17.14 | **Added, open**: on Linux, a message on the session bus can end the key helper's read of a key (RUSTSEC-2026-0724) | `ley-line-open-275db8`. `lint/test/rust-audit.test.mjs` holds each exception to the one lock it is for, and to the work that ends it |

## Status update 2026-12-27 — rosary is reached at a port on its network

Rosary serves MCP over HTTP on a TCP port, and its unix socket carries none, so
the gateway reaches it at the port (ADR-0075 §19; ADR-0033, Amendment 4). What
holds that edge under compose is a network of its two ends, where it was the
socket's directory. §13.8.1 says who is on it:

| Row | Change | Test |
|---|---|---|
| §13.8.1 | **Added, open**: mache, which shares the gateway's network namespace, is on that network until it leaves the namespace (ADR-0075 §16) | **OPEN**: ADR-0075 §16 names the two ways to take it out |

## Status update 2026-12-27 — a call that writes in another's store is recorded around the call

A server that keeps a store of its own shows what it writes as it writes it,
so the gateway cannot hold a write back there until it is attested, as it does
in its own store (H.8). It now records the call instead: what a peer asked,
before the tool is asked, and what it was answered, before the peer is
(ADR-0012, amended 2026-12-27; interlace-spec 0.2.0-draft DISCLOSURE.md §2.1).
The `/mcp` route names the tools (`[[routes.mcp.attests]]`), which the shipped
declarations do for each that writes a bead but `bead_create`, whose
attestation goes with its bead. The setting that had `bead_create` make its
bead in rosary is withdrawn (ADR-0033, Amendment 3). In §11 two rows close and
three are added to group H, and §13.4 and §13.8.3 say the rest:

| Row | Change | Test |
|---|---|---|
| H.9 | **Closed**: a call of a tool that writes in another's store leaves a record before the tool can have written | `test/routes/attested-call.test.ts`, `test/manifest/attested-tools.test.ts`, `gen/test/emit-workerd-code.test.mjs` |
| H.10 | **Closed**: `bead_create` writes in the gateway's own store alone, so the digest recomputed from the row is the one attested, for every bead it writes | `test/routes/bead-create-orchestrator.test.ts`, `test/bead-store.test.ts`, `test/manifest/tool-schemas.test.ts` |
| H.11 | **Added**: what the gateway attests of a call is what its peer holds of it, and a third party checks both rows | `test/security/disclosure-attestation-smoke.test.ts`, `test/spec/interlace-disclosure.test.ts` |
| H.12 | **Added**: a write that waits is known by its request and its content | `test/storage/pending-attestations.test.ts`, `test/trust-store.test.ts`, `test/storage/trust-store-added-columns.test.ts`, `test/storage/bead-store-alarm.test.ts` |
| H.13 | **Added**: a declaration that would attest nothing is refused | `test/manifest/runtime.test.ts` |

## Status update 2026-12-26 — a tool's request for input is carried, and its state sealed

On MCP 2026-07-28 a tool asks its client for input inside a result, and the
client calls the tool again with its answers and the state the tool gave it. The
gateway carries both between a client and an upstream that speak that revision
(ADR-0015, amended 2026-12-26). An upstream is told nothing of the gateway's
peers, so it cannot say whose state it is given back. The gateway can, and
seals each state for the peer it gives it to and the tool that wrote it. §13.12
says what the seal holds and what it leaves to the upstream, and gains a table:

| Row | Change | Test |
|---|---|---|
| 13.12.1 | **Added**: a state reaches the tool that wrote it from the peer it was given to, and from no other | `test/routes/input-requests.test.ts` |
| 13.12.2 | **Added**: the key of the seal is TrustStore's own, made there and kept there | `test/storage/seal-key.test.ts` |
| 13.12.3 | **Added**: what an upstream is told of a client is what the client declares that takes a request for input | `test/routes/input-requests.test.ts` |
| 13.12.4 | **Added**: a result that asks reaches a client only for what the client declared on that call | `test/routes/input-requests.test.ts`, `test/backends.test.ts` |
| 13.12.5 | **Added**: a call that answers a tool that can have asked nothing runs nothing | `test/routes/input-requests.test.ts`, `test/manifest/mcp-proxy-dynamic.test.ts` |
| 13.12.6 | **Added**: the call that brings the answers is a request of its own | `test/routes/input-requests.test.ts`, `test/helpers/signed-request.test.ts` |

## Status update 2026-12-26 — a kept receipt is checked by a key its auditor names

The harness shim keeps each receipt it verifies, for a check at any later time
(R.17), and `cloister receipts verify` makes that check (RECEIPTS.md §2.2.2;
ADR-0040, amended four times 2026-12-26). A record carries the key the shim
checked its receipt against, and whoever writes a log writes that too, so the
command is told whose receipts these should be. What verifies, that gateway
signed, for that request and that answer. A line that is not there says
nothing. In §11 a row is added to group R, and one in each of groups L and R
says more:

| Row | Change | Test |
|---|---|---|
| R.24 | **Added**: a kept receipt is vouched for by a key its auditor names, and by none the log holds | `cli/test/harness/receipt-audit.test.mjs`, `lint/test/harness-shim-kept-receipt.test.mjs`, `gen/test/emit-workerd-code.test.mjs` |
| L.23 | **Changed**: each integer a commitment holds is at most 2^53 − 1, so every verifier reads one as the same number | `test/wire/receipts.test.ts` |
| R.9 | **Changed**: what a reader reads of a commitment's bytes is all they say, and the test is the reader's | `test/wire/receipts.test.ts` |

## Status update 2026-12-26 — a companion Worker listens on its host's loopback

A run starts each companion Worker on a config another repository keeps, and
`task cluster:dev` starts notme's so. Each is now told where it listens,
`127.0.0.1`, and its debugger with it, whatever address that config names
(ADR-0078 §5, amended again 2026-12-26). In §11 a row is added to group P:

| Row | Change | Test |
|---|---|---|
| P.7 | **Added**: a Worker whose config is another repository's listens on its host's loopback alone | `cli/test/harness/run-wrangler.test.mjs`, `cli/test/harness/run-ends.test.mjs`, `dev/test/cluster-dev.test.mjs`, `cli/test/dev/wrangler-listen.test.mjs` |

## Status update 2026-12-26 — a gateway answers to its names

A request says which host it is for, and whoever holds a name chooses what it
resolves to. The gateway now answers to its own names alone: an address,
`localhost`, the name its placement gives it, and the ones its operator does. A
host the declaration gives a tenant is that tenant's, at every path (ADR-0002,
amended 2026-12-26). §6.7 says why, and in §11 one row closes and another says
more:

| Row | Change | Test |
|---|---|---|
| L.41 | **Closed**: the gateway answers to its names, and a request for another host gets the one 404 before a route sees it | `test/routes/gateway-names.test.ts`, `gen/test/emit-workerd-code.test.mjs`, `cli/test/cluster/hosts.test.mjs`, `lint/test/server-addresses.test.mjs` |
| D.7 | **Changed**: a tenant's host is its tenant's at every path, so one whose binding is not wired answers everywhere as a host no row names does | `test/routes/gateway-names.test.ts`, `gen/test/emit-workerd-code.test.mjs` |

## Status update 2026-12-26 — an OCI client pushes through the harness shim

The shim forwards a request to the surfaces it is given, and the gateway's
registry is one its operator may give it (ADR-0040, amended three times
2026-12-26). There it signs the requests of a push, which the registry admits
by a lease, and relays each 2xx answer once its receipt verifies. It sends any
other request with no lease, since the registry answers it whoever asks. A
run's shim is given the two surfaces a harness uses. In §11 a row is added to
group R, and the rows beside it say which surfaces each covers:

| Row | Change | Test |
|---|---|---|
| R.13 | **Changed**: the shim forwards a request to the surfaces it is given, and to no other | `lint/test/harness-shim-surfaces.test.mjs`, `cli/test/harness/run-ends.test.mjs` |
| R.14, R.20 | **Changed**: each covers the registry. A redirect is relayed there too, and a client that leaves ends a read and not a push | `lint/test/harness-shim-surfaces.test.mjs`, `lint/test/harness-shim-registry.test.mjs` |
| R.15, R.17 | **Changed**: the answer to a push is held to its receipt, and the receipt kept, as on `/mcp` | `lint/test/harness-shim-registry.test.mjs` |
| R.19 | **Changed**: what a client sends as a lease, or as its own credential, goes on from no request, but the credential to the vault proxy in audit | `lint/test/harness-shim-registry.test.mjs`, `lint/test/harness-shim-relay.test.mjs`, `lint/test/harness-shim-surfaces.test.mjs` |
| R.22 | **Changed, open**: the program a shim is started for is a harness or an OCI client | `cloister-ca2582` |
| R.23 | **Added**: on the registry the shim signs the requests of a push, and no other | `lint/test/harness-shim-registry.test.mjs`, `test/routes/oci-registry-push.test.ts`, `gen/test/emit-workerd-code.test.mjs` |
| P.1 | **Changed**: the row names each setting a run gives its shim | `cli/test/harness/run-ends.test.mjs` |

## Status update 2026-12-26 — the key helper this repository starts signs nothing

`task helper:start` runs the signing helper for one caller, the vault, which
asks it for its key and for nothing else. The task gives the helper a signing
list that allows nothing, and has it refuse to start without one (ADR-0019,
amended 2026-12-26). In §11 a row is added to group V. In §17 the row on the
list says which helper is given one, and two rows that named a supervisor
template say what ships instead:

| Row | Change | Test, or where it is tracked |
|---|---|---|
| V.6 | **Added**: the key helper this repository starts gives the vault its key and signs nothing | `dev/test/helper-start.test.mjs`, which runs the helper built from the pinned commit |
| 17.2 | **Changed**: the helper holds a caller to a signing list where it is given one, and the helper this repository starts is given one that allows nothing | `ley-line-open:rs/ll-open/sign/tests/host_adversarial.rs` (`sign_must_reject_url_not_in_allow_list`, `sign_allow_is_per_caller_not_global`), `dev/test/helper-start.test.mjs` |
| 17.3, 17.13 | **Changed**: no supervisor template ships, so neither row rests on one: the helper's own log says whether a command-line tool is pinned, and GETTING-STARTED says how much of a URL an entry names | — |

## Status update 2026-12-26 — the signing helper's rows say what its pinned commit does

The signing helper is ley-line-open's crate, which cloister builds from the
commit it pins (ADR-0045). Three rows of §15 and one of §17 said what an
earlier state of it did. Each now says what holds at that commit, with the
status it was filed with, and §15's rows name their tests at the crate's path.
Those tests are ley-line-open's: cloister's gate builds the crate
(`rs:sign:host`) and runs none of them.

| Row | Change | Test, or where it is tracked |
|---|---|---|
| 15.4 | **Changed, open**: neither repository ships a supervisor unit, and nothing that starts the helper checks the binary it starts | `cloister-7bb456` |
| 15.5 | **Changed**: `/sign` takes `application/json` alone, from a caller it has authenticated | `ley-line-open:rs/ll-open/sign/tests/host_adversarial.rs` (`sign_must_reject_csrf_content_types`) |
| 15.7 | **Changed**: ley-line-open's manifest names the signing library, `rs/Cargo.lock` records its version, and ADR-0019, amended 2026-12-26, says what holds each thing its pin stood for | `ley-line-open:rs/ll-open/sign/src/cert_chain.rs` (`fixed_seed_produces_stable_key_bytes`) |
| 17.11 | **Changed**: `/healthz?deep=1` reads a key the operator names, and a helper that runs with tokens says nothing there of its platform | `ley-line-open:rs/ll-open/sign/tests/host_adversarial.rs` (`healthz_strips_platform_when_auth_required`, `healthz_deep_probe_returns_ok_for_seeded_url`) |

## Status update 2026-12-26 — the gateway serves a web page its operator names

A browser writes whose page asked for a request, and the gateway asks it in two
places: at `/mcp`, before it reads anything else of the request, and at a lease
gate that is off. Each serves a page whose origin `ALLOWED_ORIGINS` names, and
an empty setting names none (§6.7; ADR-0015 and ADR-0053, amended 2026-12-26).
In §11 three rows are added to group L:

| Row | Change | Test |
|---|---|---|
| L.39 | **Added**: `/mcp` serves a web page the operator names, and no other | `test/routes/web-page.test.ts` |
| L.40 | **Added**: a lease gate that is off admits a web page the operator names, and no other | `test/routes/lease-gate.test.ts`, `test/routes/web-page.test.ts` |
| L.41 | **Added, open**: what the gateway serves with no lease, it serves by the names its operator gives it | `cloister-ca2582` |

## Status update 2026-12-26 — the harness shim takes what a program on its machine sends it

The shim signs what it forwards. It takes a request that a program on its
machine sends it by a loopback name, and answers 403 itself, before it reads
what is asked, to one that names it otherwise and to one a browser says a web
page asked for (ADR-0040, amended twice 2026-12-26). In §11 two rows are added
to group R:

| Row | Change | Test |
|---|---|---|
| R.21 | **Added**: the shim takes a request that names it by a loopback name and that no web page asked for | `lint/test/harness-shim-callers.test.mjs` |
| R.22 | **Added, open**: the shim answers the harness it was started for alone | `cloister-ca2582` |

## Status update 2026-12-26 — a relay hands on no field of a connection, and no interim response

A request the gateway relays, to a tenant, to notme or to an `httpProxy`'s
upstream, goes on without the fields that belong to its client's connection,
and its answer returns without those of its peer's. A response below 200 is no
answer, so a peer whose first response is one gets its client the 502 of D.9.
One function reads every answer the gateway relays, an upstream's to the vault
among them (`returnedResponse`, `vault/src/inject.ts`; ADR-0002, amended
2026-12-26). In §11 a row is added to group D and one changes:

| Row | Change | Test |
|---|---|---|
| D.11 | **Added**: a relay hands on no field of a connection, either way, and no interim response | `test/routes/relay.test.ts`, `vault/src/__tests__/relayed-fields.test.ts`, `gen/test/emit-workerd-code.test.mjs` |
| W.9 | **Changed**: the fields of the upstream's connection stay on it, and an interim response is no answer | `vault/src/__tests__/vault-security.test.ts`, `test/routes/vault-proxy.test.ts` |

## Status update 2026-12-26 — the harness shim relays each message as it is

The shim hands on each line of a message but the ones that belong to the
connection it came on, which one function names for the shim and the vault
(`relayedFields`, `vault/src/relayed-fields.ts`), and a line it writes itself is
never the harness's. A harness that leaves ends the vault's request, an answer
that breaks off ends that answer alone, and an exchange on `/mcp` is carried to
its end, so its receipt is kept (ADR-0040, amended 2026-12-26). In §11 two rows
are added to group R and two change:

| Row | Change | Test |
|---|---|---|
| R.19 | **Added**: a line the shim writes is never the harness's, and a connection's fields stay on it | `lint/test/harness-shim-relay.test.mjs`, `vault/src/__tests__/relayed-fields.test.ts` |
| R.20 | **Added**: either end's leaving reaches the other and ends nothing else, and on `/mcp` the receipt is kept | `lint/test/harness-shim-relay.test.mjs` |
| R.14 | **Changed**: the shim asks with Node's own client, which follows no redirect | `lint/test/harness-shim-surfaces.test.mjs` |
| W.3 | **Changed**: names the function that says which fields are a connection's | `vault/src/__tests__/relayed-fields.test.ts` |

## Status update 2026-12-26 — what an origin set is, and what it supports, is specified

interlace-spec 0.2.0-draft
[`ORIGINS.md`](../../interlace-spec/0.2.0-draft/ORIGINS.md) defines an origin
set's one text, its digest and what a reader derives from it, with vectors that
cloister's module reproduces. A text in any other form makes no claim
(ADR-0065, amended twice 2026-12-26). In §21 two rows change:

| Row | Change | Test |
|---|---|---|
| 21.6 | **Closed**: what a label means is a published rule, with vectors | `test/spec/interlace-origins.test.ts` |
| 21.3 | **Changed**: says that a digest does not hide a set that can be guessed. **Open**: keeping a guess from being checked, which comes before a receipt commits to sources that were read | `cloister-16f81c` |

## Status update 2026-12-26 — the row `bead_create` writes is the bead its attestation names

An attestation names a bead by the digest of its canonical bytes, so whoever
recomputes that digest from the row the bead was written as has to find the
same one. A repository's store writes the bead it is handed, field by field,
and keeps text as UTF-8. A call whose arguments hold text no UTF-8 encodes is
refused, by every tool the gateway serves itself (ADR-0003, amended
2026-12-26). In §11 a row is added to group H:

| Row | Change | Test |
|---|---|---|
| H.10 | **Added**: the digest recomputed from the row `bead_create` writes is the one attested. **Open** for a bead rosary writes | `test/routes/bead-create-orchestrator.test.ts`, `test/bead-store.test.ts`, `test/manifest/tool-schemas.test.ts`; `cloister-f34f7b` |

## Status update 2026-12-26 — an origin set says when its sources are not all named

What an upstream answers may come from places the upstream does not name. The
set the gateway writes of it holds the endpoint, which cloister vouches for,
and an origin nobody vouches for, which says so (ADR-0065, amended
2026-12-26). So no such set, and no union with one, derives `origin-attested`,
whichever authorities its reader trusts. A peer says the same of the sources it
declares by naming that origin among them. In §21 one row closes, one is added
and one changes:

| Row | Change | Test |
|---|---|---|
| 21.1 | **Closed**: the set of an upstream's answer says that its sources are not all named | `test/wire/origin.test.ts`, `test/manifest/mcp-proxy-dynamic.test.ts`, `test/spec/interlace-receipts.test.ts`, `task lint:origin-derivation` |
| 21.7 | **Added, open**: the stages that state no origin yet | `cloister-16f81c` |
| 21.3 | **Changed**: names the test of the receipt for a proxied call | `test/spec/interlace-receipts.test.ts` |

## Status update 2026-12-26 — a bead is shown once the trust store has its attestation

`bead_create` writes a bead in its repository's store and an attestation of it
in the trust store, and no transaction spans the two (§8). The bead's store now
holds the bead, and the write it is owed, where no tool reads them until the
trust store has the write, and takes a bead left so up again until it is shown
(ADR-0012, amended twice 2026-12-26). So wherever a gateway ends in the
handoff, no tool of its store shows a bead the record lacks. A bead rosary
writes is rosary's to show, and that half stays open. In §11 two rows are added
to group H and two change, and §13.4's table names the tests of each hop:

| Row | Change | Test |
|---|---|---|
| H.8 | **Added**: a bead is shown once the trust store has its attestation | `test/storage/bead-store-alarm.test.ts`, `test/security/cross-do-recovery.test.ts`, `gen/test/emit-workerd-code.test.mjs` |
| H.9 | **Added, open**: the same of a bead rosary writes, where the gateway ends before the trust store has its attestation | `cloister-f34f7b` |
| H.2 | **Changed**: the trust store keeps a write its chain does not take, in the call that hands it over | `test/trust-store.test.ts`, `test/storage/pending-attestations.test.ts` |
| H.5 | **Changed**: the bead's store carries the handoff from its own step on | `test/security/cross-do-recovery.test.ts` |

## Status update 2026-12-26 — a pending attestation is retried until it lands

The trust store's alarm tries a pending row until its write lands. After five
retries the next comes ten minutes after the one before it, for as long as it
takes, and a start makes a row an earlier version had given up on due again
(ADR-0012, amended 2026-12-26). A run of the alarm that fails sets the next
one itself, in the blob store as in the trust store, so the sweep of the nonce
ledger and the removal of an abandoned upload go on after it too. In §11 one
row closes and four change:

| Row | Change | Test |
|---|---|---|
| H.6 | **Closed**: a pending attestation is retried until it lands | `test/storage/trust-store-alarm.test.ts`, `test/storage/pending-attestations.test.ts` |
| H.2 | **Changed**: a row that fails to land is tried until it does | `test/storage/trust-store-alarm.test.ts` |
| H.4 | **Changed**: a pending record says how many times its write has been tried and when it is next, however many have failed | `test/routes/disclosure.test.ts` |
| L.35, M.3 | **Changed**: name the test of a removal, and of a sweep, that fails | `test/storage/blob-store-alarm.test.ts`, `test/storage/trust-store-alarm.test.ts` |

## Status update 2026-12-26 — a request is admitted once per signing key

The replay ledger names a request by what the request's signature binds: the
key it verified under and the nonce it covers (ADR-0007, amended 2026-12-26;
interlace-spec 0.2.0-draft
[`REPLAY.md`](../../interlace-spec/0.2.0-draft/REPLAY.md)). A key may have
more than one certificate, and a request sent again is refused whichever it
comes with. A lease's certificate is admitted as its authority wrote it, byte
for byte, so the digest a record names a certificate by (`cert_fp`) names one
certificate. In §11 a row is added to group M, and four rows change:

| Row | Change | Test |
|---|---|---|
| M.5 | **Added**: a request is admitted once per key and nonce, whatever certificate it comes with | `test/routes/lease-middleware.test.ts`, `test/storage/seen-nonces.test.ts`, `test/trust-store.test.ts`, `test/spec/interlace-replay.test.ts` |
| C.11 | **Closed**: a certificate is admitted in the encoding its authority signed, and in no other | `test/wire/certificate.test.ts`, `test/wire/signet-verify.test.ts`, `test/spec/interlace-replay.test.ts` |
| C.9 | **Changed**: names the test of the algorithm's bytes | `test/wire/certificate.test.ts` |
| M.2, M.3 | **Changed**: a nonce belongs to the key that signed with it | `test/storage/seen-nonces.test.ts` |

## Status update 2026-12-26 — two tenants' gateways run behind one

The entries on tenants (§13.7) name the tests that hold them, by file and by
title, and say **OPEN** where none does. The gate runs this repository's
gateway as two tenants, each with a store and an authority of its own, behind
the gateway the multi-tenant recipe renders:

| Entry | What the tests show | Test |
|---|---|---|
| §13.7.1 | A tenant's gateway discloses the peers of its own store, and answers for a peer of another tenant's as for one no gateway knows | `gen/test/emit-workerd-code.test.mjs` |
| §13.7.2 | A tenant's gateway killed while it writes, and started again on its store, discloses every write it answered, each linked to the one before it | `gen/test/emit-workerd-code.test.mjs` |
| §13.7.4 | While it is gone, the other tenant's gateway answers as it did, and takes a write | `gen/test/emit-workerd-code.test.mjs` |
| §13.7.5 | A gateway is given the same config, declaration and start under each label a binding's connection may carry, and refuses a call with no lease, and one under another tenant's authority | `cli/test/cluster/gateway-config.test.mjs`, `gen/test/emit-workerd-code.test.mjs` |
| §13.7.6 | A lookup reads every row of the tenant table once, whichever row matches, and a request is looked up once | `test/routes/tenant-dispatch.test.ts` |

## Status update 2026-12-25 — an upload is asked after, and ended, by its own push

A client can say where in an upload a request's body goes, ask how much of the
upload has arrived, and end it (ADR-0029, amended 2026-12-25). Each is a request
of the push: it needs the lease the push's writes need, and through another
repository it finds no such upload. A body that says it goes anywhere but where
the upload ends is refused, and nothing is written. In §11 a row is added to
group L. L.18 gains the bound on the two requests that bring no content, which
is no bytes, and L.21 the receipts of their answers:

| Row | Change | Test |
|---|---|---|
| L.38 | **Added**: how much of an upload has arrived is told, and an upload is ended, by a request the gate admits as a push to its repository, and by no other | `test/routes/oci-registry-push.test.ts`, `test/storage/blob-uploads.test.ts` |
| L.18 | **Changed**: a request that asks after an upload or ends it is read up to no bytes | `test/routes/oci-registry-push.test.ts` |
| L.21 | **Changed**: each of their 2xx answers carries its receipt | `test/routes/oci-registry-push.test.ts` |

## Status update 2026-12-25 — a manifest names what its repository holds

The registry takes a manifest once its repository holds each content the
manifest names, and refuses one with an error for each content it does not
(ADR-0029, amended 2026-12-25). It asks the repository's own rows, and only
for a push the gate admits. So a push learns what the repository it may write
to holds, and nothing of another's: a content another repository holds is
answered as one no repository does. Naming a content does not make it the
repository's. In §11 a row is added to group L:

| Row | Change | Test |
|---|---|---|
| L.37 | **Added**: a manifest's push is answered from its own repository's rows, and writes no row for what the manifest names | `test/routes/oci-registry-push.test.ts`, `test/routes/oci-cross-tenant-isolation.test.ts` |

## Status update 2026-12-25 — a relayed request goes to its peer alone

A request the gateway relays, to a tenant, to notme or to an `httpProxy`'s
upstream, is made at the URL its route gives that peer, with the client's path
and query beneath it (ADR-0002, amended 2026-12-25). So a client names a path
of the peer's and nothing else of where its request goes: neither the peer
nor, for an `httpProxy`, a path above the one its upstream's URL names. No
redirect is followed: the peer's is the answer (`relayed`,
`src/routes/relay.ts`). In §11 a row is added to group D:

| Row | Change | Test |
|---|---|---|
| D.10 | **Added**: a relayed request goes to the peer its route declares, whatever its path, and follows no redirect | `test/routes/relay.test.ts`, `test/routes/http-proxy.test.ts`, `gen/test/emit-workerd-code.test.mjs` |

## Status update 2026-12-25 — a relayed request whose peer gives no answer

A request the gateway relays, to a tenant, to notme or to an `httpProxy`'s
upstream, is answered 502 when its peer gives no answer (`relayed`,
`src/routes/relay.ts`; ADR-0002, amended 2026-12-25). Its client's connection
had been closed with none. The 502 is the same for every peer and names none.
What it tells a caller of a tenant is what the closed connection told: that
one is there (§13.7.1). Each such request is logged with its binding and the
error's type, and with nothing the request carried (§13.7.6). In §11 a row is
added to group D:

| Row | Change | Test |
|---|---|---|
| D.9 | **Added**: a relayed request whose peer gives no answer gets one 502, whoever the peer is, and its log line holds nothing of the request | `test/routes/relay.test.ts`, `gen/test/emit-workerd-code.test.mjs` |

## Status update 2026-12-25 — a path asked by a method it does not take

A path the gateway serves, asked by a method none of its routes takes there,
is answered 405, naming the methods the path does take (`methodNotAllowed`,
`src/routes/method-not-allowed.ts`; ADR-0002, amended 2026-12-25). It had been
answered 404, as a path nothing serves is. The Router writes the answer from
the declaration, having handed the request to no route, so it is the same for
every fingerprint a disclosure's path may name and no store is asked: it tells
a caller nothing of a peer (§9.2). It does say which paths a gateway serves,
as their other answers to anyone do, and so that a tenant whose gateway gives
it is there (§13.7.1). In §11 a row is added to group D:

| Row | Change | Test |
|---|---|---|
| D.8 | **Added**: a disclosure's path asked by another method is answered from the declaration alone | `test/routes/method-not-allowed.test.ts`, `test/router.test.ts` |

## Status update 2026-12-25 — one 404 for a request the gateway has nothing for

A disclosure that is refused, or whose peer has no row, is answered with the
404 interlace-spec 0.1.0 §5.3 writes, so that the answer does not say which
(§9.2). A request no route takes gets that answer too, and so does one for a
tenant whose binding is not wired: one function writes all of them
(`notFound`, `src/routes/not-found.ts`; ADR-0002, amended 2026-12-25). So a
disclosure asked of a tenant that is not there, which the Router in front of
the tenants answers, reads as one that a tenant refuses. What still shows that
a tenant is there is what it answers anyone, the time an answer takes, and a
request that fails because the tenant cannot be reached (§13.7.1). In §11 a
row is added to group D:

| Row | Change | Test |
|---|---|---|
| D.7 | **Added**: a request that reaches no route and no tenant is answered as a refused disclosure is | `test/routes/not-found.test.ts`, `gen/test/emit-workerd-code.test.mjs` |

## Status update 2026-12-25 — an upload is held in the store until it is a blob

One call to a Durable Object carries at most 32 MiB, so a blob crosses
between the registry and its store in parts of at most 8 MiB. What has
arrived of an upload is held in the store, apart from the blobs. A push's
next request finds it whichever isolate serves it, and an isolate holds no
more of a push than the request it is answering. An upload is one
repository's. A request's bytes count once all of them are in, so one that
fails partway leaves the upload as it was, and can be sent again. A commit
checks the upload's bytes against the digest and writes the blob in one step.
The upload ends once its repository is recorded to hold the blob, or a day
after its last write (ADR-0003 and ADR-0029, amended 2026-12-25). A manifest
is read up to 16 MiB (ADR-0053, amended 2026-12-25). §13.4 names a push's
writes, and the tests that have each one fail. In §11 rows are added to group
L, and L.18 gains the manifest's bound:

| Row | Change | Test |
|---|---|---|
| L.18 | **Changed**: a manifest is read up to a bound of its own, 16 MiB | `test/routes/oci-registry-push.test.ts` |
| L.34 | **Added**: an upload is one repository's, one request writes it at a time, and it becomes a blob whole or not at all | `test/storage/blob-uploads.test.ts`, `test/blob-store.test.ts` |
| L.35 | **Added**: an upload nothing writes to for a day is removed | `test/storage/blob-store-alarm.test.ts` |
| L.36 | **Added, open**: how much a peer that may push keeps in the blob store is bounded | `cloister-ca2582` |

## Status update 2026-12-24 — a gateway that cannot read its epochs says so

A peer finds the key a receipt's epoch names in what the gateway publishes,
and an auditor a retired epoch's (RECEIPTS.md §2.2.1 steps 7-8, §2.2.2, §2.3).
The gateway reads its epochs from TrustStore as it answers. When it cannot,
the discovery index and the epochs' own pages answer 503, not to be cached,
and the log holds why. A page that lists no epoch, and a 404 for one, are what
the store records (ADR-0007, amended 2026-12-24). In §11 a row is added to
group L:

| Row | Change | Test |
|---|---|---|
| L.33 | **Added**: a gateway whose epochs cannot be read answers so, and publishes no index or list without them | `test/routes/well-known.test.ts`, `test/routes/ca-bundle.test.ts` |

## Status update 2026-12-24 — a page the gateway publishes is named by its digest

The discovery index, the identity bridge's documents, the epochs of the
gateway's receipt keys and the MCP registry's listing are pages any cache may
keep. A cache asks whether its copy is current by the page's `ETag`, and a 304
tells it to go on serving the copy. The tag is the SHA-256 of the page's
bytes, so a reader whose copy lacks anything the page holds, an epoch's
compromise notice among it, is sent the page (ADR-0007, amended 2026-12-24;
RECEIPTS.md §2.7). In §11 a row is added to group L:

| Row | Change | Test |
|---|---|---|
| L.32 | **Added**: a page the gateway publishes is named by its digest, and a 304 answers that digest alone | `test/routes/published-page.test.ts`, `test/routes/well-known.test.ts`, `lint/test/cached-answers.test.mjs` |

## Status update 2026-12-24 — the receipts a gateway signs name the actor it publishes

A receipt names its actor by fingerprint, and a verifier compares it with the
one it pinned for the gateway. The gateway's receipts take it from where its
discovery index and its identity bridge do: the fingerprint the declaration
gives, or `INTERLACE_ACTOR_FP` where it gives none. `RECEIPT_ACTOR_FP`, which
named the actor of its receipts alone, is retired. The receipts of a gateway
that names no actor name the key that signs them. A signer the gateway asks
states the actor it signs for, and one that states another than the gateway
publishes signs nothing, and no other key signs in its place. When a signer's
epoch moves as it signs, the gateway makes the receipt once more, and holds
what the signer states as it did the first time: to the actor it publishes, or
in a run to the run's authority (ADR-0007, amended 2026-12-24; RECEIPTS.md
§2.1). §2 names the settings. In §11 a row is added to group L:

| Row | Change | Test |
|---|---|---|
| L.31 | **Added**: a receipt names the actor the gateway publishes, and a signer that states another signs nothing | `test/routes/receipt-emitter.test.ts`, `test/routes/published-receipts.test.ts`, `test/spec/interlace-receipts.test.ts` |

## Status update 2026-12-24 — the gateway publishes its actor's key as the key its fingerprint names

An actor is its master public key, and its fingerprint is that key's SHA-256,
which a receipt names and a verifier pins. The gateway reads both in one
place, for its discovery index and its identity bridge alike: the fingerprint
the declaration gives, or `INTERLACE_ACTOR_FP` where it gives none, and the 32
bytes the declared binding writes, whose SHA-256 is that fingerprint. Each
page writes those bytes in its own form. Settings that name no one actor
publish nothing: each page answers 503, and the log names the setting and
holds no key's text. A declaration whose fingerprint or algorithm the gateway
cannot publish is refused when it is rendered and when the gateway starts. A
JWKS that asks the delegated signer for its key serves it only when it is an
Ed25519 key (ADR-0007, amended 2026-12-24). §2 names the settings. In §11 a
row is added to group L:

| Row | Change | Test |
|---|---|---|
| L.30 | **Added**: the key the gateway publishes for its actor is the one its fingerprint names, and settings that name no one actor publish nothing | `test/routes/published-actor.test.ts`, `test/routes/well-known.test.ts`, `test/routes/well-known-identity.test.ts`, `test/manifest/declaration.test.ts` |

## Status update 2026-12-24 — a CA bundle's active key is the root the gateway pins

A CA bundle names its active key, the one certificates verify under. The
gateway takes a bundle, fetched or held, when that key is the root it pins,
compared as 32 bytes, and the bundle's signature verifies under it. So one key
signs the bundle, verifies the certificates it admits, and is named in a
disclosure header, and a bundle whose active key is another is refused,
whoever signed it: after the authority rotates its master key, until the
operator pins the new one. An empty previous key id is an absent one, which
the signed form writes alike, and opens no rotation window. The pinned root is
read once, as the 32 bytes it writes (ADR-0007, amended 2026-12-24;
interlace-spec 0.1.0 §1.3, erratum 8). §2 names the root and §5 records the
rule. In §11 three rows are added to group C:

| Row | Change | Test |
|---|---|---|
| C.14 | **Added**: a bundle's active key is the root the gateway pins, and its signature verifies under that key | `test/storage/bundle-canonical.test.ts` ("bundleRootProblem"), `test/storage/ca-bundle-cache.test.ts` ("getCABundle — the pinned root's bundle") |
| C.15 | **Added**: an empty previous key id opens no rotation window | `test/storage/ca-bundle-cache.test.ts` ("isCertEpochCurrent"), `test/routes/lease-middleware.test.ts` |
| C.16 | **Added**: a pinned root that writes no key is refused, by the setting's name, before a bundle is fetched, and a disclosure header writes the root in base64 | `test/storage/ca-bundle-source.test.ts`, `test/routes/disclosure.test.ts` |

## Status update 2026-12-24 — the last step of the attestation handoff

`bead_create`'s last step (§8) is one step of the trust store's: the store
reads the peer's last row and writes the next one after it, so a caller names
no previous row, and the calls a peer has in flight together land one after
another. The table holds the rule whatever writes to it. A row that does not
follow its peer's last one is refused, and so is a change to a row. A write
that fails waits in `pending_attestations`, whole, and the store's alarm
lands it as the row it would have made (ADR-0012, amended twice 2026-12-24).
In §11 one row of group H changes and two are added:

| Row | Change | Test |
|---|---|---|
| H.2 | the store's alarm lands a pending row, in one transaction, and once | `test/storage/trust-store-alarm.test.ts`, `test/storage/pending-attestations.test.ts`, `test/trust-store.test.ts` |
| H.6 | **Added, open**: a pending row whose retries are spent is redriven | `cloister-ca2582` |
| H.7 | **Added**: a peer's attestation rows are one chain, whatever writes one | `test/storage/peer-attestations.test.ts`, `test/storage/peer-attestation-parity.test.ts`, `test/storage/trust-store-added-columns.test.ts`, `test/trust-store.test.ts` |

## Status update 2026-12-24 — a disclosed row carries the request its peer signed

The disclosure endpoint serves each attestation row with the request its
peer's lease signed: the canonical request bytes the gate verified, which
the gateway keeps in BlobStore by their SHA-256, the digest a receipt for
that request commits to. A verifier checks the row's signature over them
under the key the row's certificate binds, and the certificate under a
master key it holds: the header's key is compared with that one and is no
evidence of it. A row written before keeps no request, and its record says
so. A page carries the peer's lease-counter
row in a record of its own, which the page's receipt signs, and the endpoint
answers a peer that has any row, a counter row included; a peer with none
gets the constant-time 404 (ADR-0007, amended 2026-12-24; interlace-spec
0.2.0-draft `DISCLOSURE.md`). The callouts of §7 and §9 change in place, and
row 9.3 names what holds it. In §11 two rows close:

| Row | Change | Test |
|---|---|---|
| D.1 | **Closed**: a page carries the peer's lease-counter row, and the endpoint answers a peer whose only row it is | `test/routes/disclosure.test.ts` |
| D.6 | **Closed**: each row carries the request its signature covers, and a verifier that holds the master key checks the signature under the row's certificate; a row written before carries none | `test/routes/disclosure.test.ts`, `test/security/disclosure-attestation-smoke.test.ts`, `test/spec/interlace-disclosure.test.ts` |

## Status update 2026-12-24 — the config each wrangler reads

Named no config, wrangler reads one it finds from the directory it runs in,
looking in each directory above it up to the root, a `wrangler.json` in any
of them before a `wrangler.toml` beside it, and follows a redirect file a
build writes there. Every wrangler cloister starts is now named its config:
the gateway's, wherever it runs, the checkout's `wrangler.toml`, and a
companion's in a run, the config its directory holds. A run starts no
companion whose directory holds none, or whose config it cannot read, and
reports it (ADR-0042, amended 2026-12-24). §19 records the seam. In §11 a
row is added to group P:

| Row | Change | Test |
|---|---|---|
| P.6 | **Added**: each wrangler cloister starts is named its config, and a companion directory with none is reported and not started | `cli/test/dev/wrangler-config.test.mjs`, `cli/test/harness/run-ends.test.mjs`, `cli/test/runtime/cli-runtime-boundary.test.mjs` |

## Status update 2026-12-24 — a run's gateway publishes the run's authority

A peer checks a receipt against the actor the gateway's discovery index names
and the key its CA bundle gives the receipt's epoch (RECEIPTS.md §2.2.1 steps
6-8). In a run the run's authority signs every receipt (§19), and the gateway
now publishes it there, read from the run's variables: its master's
fingerprint and key, and one epoch, issued when the run made it and never
retired. A run reads and writes none of TrustStore's epochs, which outlive it
in the checkout. A run's signer whose facts name another actor or epoch signs
nothing, and a run whose variables name no authority publishes nothing, each
publishing route answering 503 (ADR-0042, amended 2026-12-24). The disclosure
page's header names the key the gate verifies a lease's certificate chain
under: the dev master in dev mode, the pinned root otherwise. In §11 a row is
added to group R:

| Row | Change | Test |
|---|---|---|
| R.18 | **Added**: a run's gateway publishes the run's authority and its one epoch, and signs as no other | `test/routes/well-known.test.ts`, `test/routes/ca-bundle.test.ts`, `test/routes/receipt-emitter.test.ts` |

## Status update 2026-12-24 — the gateway records each receipt key at its epoch

A peer takes the key a receipt's epoch names from the actor's CA bundle
(RECEIPTS.md §2.2.1 step 8), and an auditor from the archival bundle, which
keeps every retired epoch (§2.2.2, §2.3). The gateway serves both from
TrustStore's `actor_ca_bundle` table. It now records the key it signs with
there, at the receipt's epoch, before it signs. An epoch is recorded once,
with one key: another key at a recorded epoch, an epoch whose row carries a
compromise notice, and an epoch older than the newest recorded are refused,
the table left as it was, and a key refused signs nothing (ADR-0007, amended
2026-12-24). A new epoch retires the one before it. A gateway that delegates
its signing records nothing: its signer's facts carry no key. In §11 a row is
added to group L:

| Row | Change | Test |
|---|---|---|
| L.29 | **Added**: the gateway signs with its own key only at an epoch where that key is recorded, once, and served | `test/storage/actor-ca-bundle.test.ts`, `test/routes/receipt-emitter.test.ts`, `test/routes/ca-bundle.test.ts`, `test/routes/well-known.test.ts` |

## Status update 2026-12-24 — the shim keeps each receipt it verifies

A receipt is kept by the peer it is sent to (RECEIPTS.md §2.5). A shim named a
file now keeps each receipt on `/mcp` that verifies there, with the canonical
bytes its lease signed and the answer's status, committed headers and body as
they arrived, which V-archival audit takes (§2.2.2), and relays the answer
once the record is on the disk. A record it cannot write fails the request,
500 with no byte of the answer, and every later one. A run names its shim a
file of its own beneath cloister's state directory, which outlives the run
and which no grant of a confined run reaches (ADR-0040, amended 2026-12-24).
In §11 a row is added to group R:

| Row | Change | Test, or where it is tracked |
|---|---|---|
| R.17 | **Added**: the shim relays a verified answer on `/mcp` once its receipt is kept, and a run keeps the file where no grant of its agent reaches | `lint/test/harness-shim-receipt-log.test.mjs`, `cli/test/harness/receipt-wire.test.mjs`, `cli/test/harness/run-ends.test.mjs`, `cli/test/harness/run-variables.test.mjs`, `cli/test/harness/checkout-roots.test.mjs` |

## Status update 2026-12-23 — the shim holds each answer on `/mcp` to its receipt

The harness shim signs a harness's requests with its certificate, so the
receipt of each answer the gateway gives it commits to a request it made. It
now verifies the receipt of each 2xx answer on `/mcp` as a peer of the gateway
does (RECEIPTS.md §2.2.1): against the key, epoch and fingerprint it is given,
over the canonical bytes its lease signed and the answer as it arrived, which
it asks for in the identity coding. A 2xx with no receipt, or one that fails,
is answered 502 with no byte of it, as if the gateway had failed (§2.6, §8.3),
and a shim given no key answers `/mcp` itself. A run gives its shim the key of
the run's authority, which signs the receipts of the run's gateway (ADR-0040,
amended 2026-12-23). The vault proxy's answers carry no receipt (W.15), and
the shim relays them unchecked. In §11 two rows are added to group R:

| Row | Change | Test, or where it is tracked |
|---|---|---|
| R.15 | **Added**: the shim relays a 2xx answer on `/mcp` once its receipt verifies, and no byte of one that does not | `lint/test/harness-shim-receipts.test.mjs`, `cli/test/harness/receipt-wire.test.mjs`, `cli/test/harness/run-ends.test.mjs` |
| R.16 | **Added, open**: the shim relays the vault proxy's answers unchecked | `lint/test/harness-shim-receipts.test.mjs`, `cloister-ca2582` |

## Status update 2026-12-23 — the shim follows no redirect

The harness shim follows no redirect: a 3xx the gateway answers with, an
upstream's that the vault relays among them (ADR-0082, amended 2026-12-21),
is the answer the shim relays to the harness, whose client may follow it
itself (ADR-0040, amended 2026-12-23). So what the shim sends, the lease's
headers and in audit mode the harness's own credential among it, goes to the
gateway alone, whatever the gateway answers. In §11 a row is added to
group R:

| Row | Change | Test |
|---|---|---|
| R.14 | **Added**: the shim follows no redirect, and relays a 3xx as the gateway wrote it | `lint/test/harness-shim-surfaces.test.mjs` |

## Status update 2026-12-23 — a receipt commits to the length its answer is sent with

A receipt commits to the allowlisted headers of the answer it signs
(RECEIPTS.md §2.1), `content-length` among them, and the server that sends the
answer writes the length of a body it knows where the answer holds none. The
gateway now writes that length itself, as the count of the bytes it signs, and
none on a 204, so the headers it commits to are the ones a peer receives
(ADR-0007, amended 2026-12-23). A content coding applied after the gateway
signs changes those headers, so a peer that verifies a receipt asks for the
identity coding (§2.2.1, amended). In §11 a row is added to group L:

| Row | Change | Test |
|---|---|---|
| L.28 | **Added**: a receipt commits to the length its answer is sent with, and verifies over the answer a peer receives with the identity coding | `test/routes/receipt-emitter.test.ts`, `cli/test/harness/receipt-wire.test.mjs` |

## Status update 2026-12-23 — what the shim forwards

The harness shim forwards a request to two of the gateway's surfaces alone:
its MCP edge, `/mcp`, and its vault proxy, `/vault/proxy/<service>/…`, the
paths `src/manifest/route-paths.ts` writes and the gateway's routes read
(ADR-0040, amended 2026-12-23). It reads a request's target onto the
gateway's origin with the URL parser, and the surface from the path the parser
leaves, which is the one the gateway reads. A path on neither surface, and a
target that is not a path, it answers itself before it asks for a
certificate, so it signs nothing and sends nothing. It signs the URL it
sends, as Node's fetch writes it on the request line, and reads
`CLOISTER_BASE_URL` as an origin. In §11 a row is added to group R:

| Row | Change | Test |
|---|---|---|
| R.13 | **Added**: the shim forwards a request to the gateway's MCP edge and vault proxy alone, signed over the URL it sends | `lint/test/harness-shim-surfaces.test.mjs` |

## Status update 2026-12-23 — a run's receipts

A run's gateway trusts the run's authority, so its receipts are signed with
that authority's master (ADR-0042, amended 2026-12-23), as a deployed
gateway's are with notme's. The run serves a signer on the host's loopback
address that answers the run's gateway alone, by a token made for the run,
and signs a commitment as RECEIPTS.md §2.1 writes one and nothing else,
refusing one it does not admit by notme's codes. A gateway given that
signer in dev mode asks no other, so an answer it does not sign carries no
receipt.
§19 records the seam. In §11 rows are added to group R:

| Row | Change | Test |
|---|---|---|
| R.9 | **Added**: a run's authority signs a commitment and nothing else, and refuses one by notme's code | `cli/test/harness/dev-authority.test.mjs` |
| R.10 | **Added**: the run's signer answers the run's token alone, on the host's loopback address, within its bounds | `cli/test/harness/receipt-signer.test.mjs` |
| R.11 | **Added**: in dev mode the gateway signs through the run's signer, and through no other | `test/routes/receipt-emitter.test.ts`, `test/wire/receipt-delegated-signer.test.ts` |
| R.12 | **Added**: a run serves its signer for the authority it made, and stops it however the run ends | `cli/test/harness/run-variables.test.mjs`, `cli/test/harness/run-ends.test.mjs`, `cli/test/harness/run-wrangler.test.mjs` |

## Status update 2026-12-23 — the token endpoint signs its answers

The identity bridge's token endpoint, `POST /oauth/token`, admits a request
by the caller's lease (ADR-0086), and signs the 200 that carries a token as
every lease-gated route signs a 2xx answer, through `receiptedAnswer`
(ADR-0007, amended 2026-12-23). The receipt commits to the body's hash, so
it holds no token. A refusal carries none, and neither does a 503 for want
of a token signer. In §11 a row changes in place:

| Row | Change | Test |
|---|---|---|
| L.21 | **Changed**: the token endpoint's 200 carries its receipt too | "WellKnownIdentityBridgeRoute — a token answer carries its receipt (RECEIPTS.md §2.6)" (`test/routes/well-known-identity.test.ts`) |

## Status update 2026-12-23 — a run's host processes

Each process a run starts on the host is given the environment the run states
for it, and no other variable of the operator's environment (ADR-0042, amended
2026-12-23): the shim its settings alone; `cloister-harness` the variables its
policy keeps, as the operator's environment holds them; and each
`wrangler dev`, the gateway's and each companion's, what every harness keeps,
wrangler's configuration directory, `SSL_CERT_FILE` and `SSL_CERT_DIR` when
set, a temporary directory and a dev registry of the run's own, and settings
for no usage metrics, no error report, no `cf` fetch, no banner and no log
file. The gateway's is also given the settings that it bind the files the run
names. Miniflare starts workerd with wrangler's environment, so the gateway's
workerd holds what the run states and the files it names. Each `wrangler dev`
is the one installed for its directory, run by its bin with the Node that runs
cloister. §19 records the seam. In §11 a group is added:

| Row | Change | Test, or where it is tracked |
|---|---|---|
| P.1 | **Added**: the shim a run starts is given its settings alone | `cli/test/harness/run-ends.test.mjs` |
| P.2 | **Added**: `cloister-harness` is given the variables its policy keeps, as the operator's environment holds them, and no other | `cli/test/harness/run-ends.test.mjs`, `cli/test/harness/environment.test.mjs` |
| P.3 | **Added**: each `wrangler dev` a run starts is given the environment the run states for it, and no other variable of the operator's | `cli/test/harness/environment.test.mjs`, `cli/test/harness/run-ends.test.mjs`, `cli/test/runtime/cli-runtime-boundary.test.mjs` |
| P.4 | **Added**: a `wrangler dev` started so keeps its files in the run's directories, and each workerd it starts holds no other variable of the operator's | `cli/test/harness/run-wrangler.test.mjs` |
| P.5 | **Added**: each `wrangler dev` is the one installed for its directory, and one with none is not started | `cli/test/dev/wrangler-bin.test.mjs`, `cli/test/harness/run-ends.test.mjs`, `cli/test/runtime/cli-runtime-boundary.test.mjs` |

## Status update 2026-12-23 — the declared certificate lifetime

The lease check holds a certificate to the gateway's declared maximum,
`[gateway.policy].maxCertLifetimeSeconds` (300 s unless declared): one whose
validity window, `not_after − not_before`, spans more is refused as
unauthenticated (`-32001`), as signet and notme hold a certificate to a
declared maximum. Every lease-gated route is built with the declared policy.
A token from `/oauth/token` lives for the declared maximum and ends no later
than the certificate that asked for it. The gateway refuses a declaration
whose policy its lease check cannot apply: a `minAlgorithm` other than
`"ed25519"`, and `requireInterlock = true` (ADR-0007, amended 2026-12-23). §3
shows the step, and §4 row 4.5's bound is the declared maximum. In §11:

| Row | Change | Test, or where it is tracked |
|---|---|---|
| L.25 | **Added**: a certificate whose window spans more than the declared maximum is refused, on every lease-gated route | `test/routes/lease-middleware.test.ts`, `test/routes/lease-policy.test.ts` |
| L.26 | **Added**: a token from `/oauth/token` ends no later than the declared maximum allows, nor after the certificate that asked for it | `test/routes/well-known-identity.test.ts` |
| L.27 | **Added**: a declaration whose policy the lease check cannot apply is refused, and not written | `test/manifest/declaration.test.ts`, `cli/test/cluster/emit-gateway.test.mjs` |

## Status update 2026-12-23 — a run's certificates

A dev run's certificates come from an authority of the run's own: an Ed25519
master that Web Crypto makes for the run with a private key it cannot export,
held in the run's process, whose public key the run gives its gateway as the
dev CA (ADR-0042, amended 2026-12-23). It issues a certificate each time the
shim asks, over the IPC channel the run starts the shim with: each names a
key pair made then, has a serial of its own, and is valid from that second for
the gateway's declared maximum, `[gateway.policy].maxCertLifetimeSeconds`. The
shim signs only with a certificate valid now and for the `MAX_CLOCK_SKEW_MS` a
signed request may take to reach the gateway; a shim no run started runs the
program `HARNESS_SHIM_CERTIFICATE_COMMAND` names (ADR-0040, amended
2026-12-23). §2 lists the run's master as a trust root, and §19 records the
seam. In §11 a group is added:

| Row | Change | Test, or where it is tracked |
|---|---|---|
| R.1 | **Added**: a run's authority holds its master to itself | `cli/test/harness/dev-authority.test.mjs` |
| R.2 | **Added**: each certificate names a key pair of its own, has a serial of its own, and is valid from its issue for the declared maximum | `cli/test/harness/dev-authority.test.mjs` |
| R.3 | **Added**: the gateway's verifier reads a run's certificate with the claims it was issued with, and refuses it under another master | `test/wire/run-certificate.test.ts` |
| R.4 | **Added**: a request signed with a run's certificate passes the gateway's lease pipeline in dev mode | `test/routes/vault-proxy-dev-mode.test.ts` |
| R.5 | **Added**: the shim signs only with a certificate it can use, and asks for the next one | `lint/test/harness-shim-cert-source.test.mjs` |
| R.6 | **Added**: the shim refuses an identity whose parts do not belong together, and repeats none of it | `lint/test/harness-shim-cert-source.test.mjs` |
| R.7 | **Added**: a shim a run started asks that run alone, and ends with it | `lint/test/harness-shim-lifeline.test.mjs`, `lint/test/harness-shim-cert-source.test.mjs` |
| R.8 | **Added**: a declared maximum the shim cannot sign within refuses a run before anything is made | `cli/test/harness/describe-run.test.mjs` |

## Status update 2026-12-23 — a CA bundle older than one accepted

The gateway keeps the newest CA bundle it has accepted from each root, in the
TrustStore, and serves none older: a fetched bundle with a lower seqno is read
as the newer while that one is current, and the request fails closed once it
is not (ADR-0007, amended 2026-12-23). §5's callout records the change to row
5.2. In §11 a row is added:

| Row | Change | Test, or where it is tracked |
|---|---|---|
| C.13 | **Added**: a bundle with a lower seqno than the newest accepted from its root is not served; the newer is, while it is current, and the request fails closed once it is not. The TrustStore keeps the newest under the root's SPKI digest, and is offered only a bundle that verifies, is current and has a whole seqno | `test/storage/accepted-ca-bundles.test.ts`, `test/storage/ca-bundle-cache.test.ts` ("getCABundle — a bundle older than one accepted"), `test/routes/lease-gate.test.ts` |

## Status update 2026-12-23 — a commitment's optional keys

RECEIPTS.md §2.1 names a commitment's optional keys, `origins_hash` and
`delegation`, and a verifier admits each in the form it gives and refuses
any other key (ADR-0007, amended 2026-12-23). In §11 two rows are added:

| Row | Change | Test, or where it is tracked |
|---|---|---|
| L.23 | **Added**: a commitment holds the eight keys §2.1 requires and its optional keys alone: an `origins_hash` of 32 bytes, and a `delegation` of UTF-8 text that is not empty | `test/wire/receipts.test.ts`, `test/wire/receipt-verify.test.ts`, `test/wire/receipt-canonical-bytes.test.ts` |
| L.24 | **Added, open**: a gateway notme signs for gets a receipt for an answer whose content has origins once notme's signer admits `origins_hash` | asked of notme, `cloister-ca2582` |

## Status update 2026-12-23 — a nonce's retention is held to twice the skew bound

The ledger's retention, `SEEN_NONCES_RETENTION_MS`, is declared beside the
ledger (`src/storage/seen-nonces.ts`), and `lint:timing` holds it to at
least twice the skew bound: on one clock a replay passes step 1b no later
than that after its nonce was admitted. §6.2's callout says so. Row M.3 as
first written ties the deletion to a certificate's lifetime, which bounds a
replay too where it is shorter; the skew bound holds whatever lifetime a
certificate is issued with. The same rail holds the gateway's maximum bundle
age to notme's (row C.12). In §11 a row is added:

| Row | Change | Test, or where it is tracked |
|---|---|---|
| M.4 | **Added**: a nonce is kept at least twice the skew bound after a gateway admitted it | `lint/test/timing-invariants.test.mjs` |

## Status update 2026-12-23 — a CA bundle's age is read by its issue time

The gateway reads a CA bundle's age by its `issuedAt`, as notme's verifier
does, whether it fetched the bundle or holds it (ADR-0007, amended
2026-12-23). §5's callout records the change: row 5.1's bound is read from
the bundle, not from the gateway's fetch. In §11 a row is added:

| Row | Change | Test, or where it is tracked |
|---|---|---|
| C.12 | **Added**: a bundle issued more than 5 min before the gateway's clock, or more than 60 s after it, is refused; a cached bundle that ages out is fetched again, and a fetched one that is not current fails closed | `test/storage/ca-bundle-cache.test.ts` ("getCABundle — a bundle's age") |

## Status update 2026-12-23 — a receipt's time is when it is signed

A receipt's `timestamp_ms` is the time the gateway signs it, and a verifier
holds it to the request's `ts` and to its own clock by the lease's skew bound
(ADR-0007, amended 2026-12-23; RECEIPTS.md §2.1 and §2.2, amended). In §11 a
row is added:

| Row | Change | Test, or where it is tracked |
|---|---|---|
| L.22 | **Added**: a receipt's time is when it is signed, held no earlier than the request's `ts` less 60 s and, by a peer, no later than its clock as the answer arrives plus 60 s; the auditor's check makes steps 4 and 12 from the claimed request | `test/wire/receipt-verify.test.ts`, `test/routes/receipt-emitter.test.ts`, `test/spec/interlace-receipts.test.ts` |

## Status update 2026-12-23 — every lease-gated route signs its answers

The disclosure endpoint and the registry's writes sign each 2xx answer a
lease admitted, as `/mcp` does, through one function (ADR-0007, amended
2026-12-23). §9's callout changes in place: the endpoint signs a page the
gate admitted, with the page's receipt, and no 404. Row 9.3 stays as it is
written: a signed page whose rows' signatures it cannot check, and which
holds no counter row, is not yet what that row asks for (§11 rows D.1, D.6).
In §11 two rows are added, and L.19 and L.20, which the status updates below
added, are written into the table:

| Row | Change | Test, or where it is tracked |
|---|---|---|
| L.21 | **Added**: a 2xx answer a lease admitted carries its receipt, over its status, its bytes and the request the lease signed, on `/mcp`, the disclosure endpoint and the registry's writes; no other answer of theirs carries one | `test/routes/receipt-emitter.test.ts`, `test/routes/disclosure.test.ts`, `test/routes/oci-registry-push.test.ts`, `test/spec/interlace-receipts.test.ts` |
| W.15 | **Added, open**: the vault's answers carry no receipt, though the route verifies a lease | `test/routes/vault-proxy-reserved-headers.test.ts`, `cloister-ca2582` |

## Status update 2026-12-23 — the vault's caller token to the key helper

The vault sends the key helper a caller token, and asks it nothing without
one (ADR-0019, amended 2026-12-23). In §11 a row is added. In §15 three rows
change in place: each said OPEN after §15.A had verified it closed, and each
now says what holds. §2's paragraph on the helper changes with them.
The tests named for 15.1 to 15.3 are ley-line-open's: cloister's gate
builds the helper's crate at the pinned revision (`rs:sign:host`) and runs
none of them.

| Row | Change | Test |
|---|---|---|
| V.5 | **Added**: the vault asks the key helper only with its caller token, a bearer token as RFC 6750 writes one | `vault/src/__tests__/kek-source.test.ts`, `test/vault-store.test.ts`, `cli/test/cluster/gateway-config.test.mjs`, `dev/test/helper-start.test.mjs`, `lint/test/bundle-isolation.test.mjs` |
| 15.1 | **Changed**: `/resolve` answers only what its allow-list names, and the list is the helper's, not a caller's | `ley-line-open:rs/ll-open/sign/tests/host_adversarial.rs` (`resolve_must_reject_signing_key_urls`) |
| 15.2 | **Changed**: the helper authenticates a caller by its token, and the vault sends its own; the listener still carries no peer UID | `ley-line-open:rs/ll-open/sign/tests/host_adversarial.rs` (`sign_must_require_authentication`); V.5's |
| 15.3 | **Changed**: the limiter is the authenticated caller's, so it is one caller's only when the helper runs with tokens | `ley-line-open:rs/ll-open/sign/tests/host_adversarial.rs` (`rate_limit_must_be_per_caller`) |

## Status update 2026-12-23 — the vault's key

The vault takes its key as the bytes its source gives, refuses a key that
does not unseal every credential it holds, and pins the source of a key it
takes and of no other (ADR-0014, amended 2026-12-23). In §11 three rows are
added, and §13.9.2 and §13.7.3 change:

| Row | Change | Test |
|---|---|---|
| V.2 | **Added**: the vault's key is the bytes its source gives, as given | `vault/src/__tests__/kek-source.test.ts`, `vault/src/__tests__/encryption.test.ts` |
| V.3 | **Added**: the vault takes a key only when it unseals every credential the vault holds | `test/vault-store.test.ts`, `vault/src/__tests__/encryption.test.ts` |
| V.4 | **Added**: the vault pins the source of a key it takes, and of no other | `test/vault-store.test.ts` |
| 13.9.2 | **Changed**: while the vault holds a credential, a re-pin to another key is refused, and the pin is left cleared | `test/vault-store.test.ts` |
| 13.7.3 | **Changed**: each tenant's key is pinned by known answers, and the test references name the file that holds them | `vault/src/__tests__/kek-scope.test.ts` |

## Status update 2026-12-23 — a caller that goes away

A caller that goes away stops the vault's request to the upstream: the
gateway hands the vault's Durable Object a lifeline with each call, which
workerd breaks when the gateway's request ends, and the vault aborts its
request when the lifeline breaks (ADR-0082, amended again 2026-12-23). In
§11 one row is added:

| Row | Change | Test |
|---|---|---|
| W.14 | **Added**: a call whose caller went away stops the vault's request to the upstream | `lint/test/workerd-caller-departure.test.mjs`, `test/vault-caller-departure.test.ts` |

## Status update 2026-12-23 — the vault's one path

Every call that needs a credential goes to the vault's Durable Object: the
route's second path, which only tests reached, is gone, and the vault applies
each service's declared rate (ADR-0082, amended 2026-12-23). In §11 three
rows change and one is added:

| Row | Change | Test |
|---|---|---|
| W.1 | **Changed**: the vault's Durable Object is the one path that injects a credential | `test/routes/credential-isolation-conformance.test.ts` |
| W.8 | **Changed**: held through the two paths there are, the Durable Object and the passthrough | `test/routes/vault-upstream-hop.test.ts` |
| W.11 | **Changed**: likewise | `test/routes/vault-proxy-dev-mode.test.ts` |
| W.13 | **Added**: a caller of a service is held to the rate the service declares, by the vault | `test/vault-store.test.ts`, `test/routes/vault-proxy-route.test.ts` |

## Status update 2026-12-23 — one scope grammar

A certificate's scope, and each scope a token carries, is read by one
grammar, and each route states what a request needs of a lease: a valid
lease alone, or a scope (interlace-spec 0.2.0-draft SCOPES.md; ADR-0007,
amended 2026-12-23). §3's pipeline names the steps as they run, and §6.3
opens with a callout saying what ships. In §11 four rows change and two are
added, and §20's row 20.4 and its note on the scope grammar say how a bundle
token's scopes are read:

| Row | Change | Test |
|---|---|---|
| L.5 | **Changed**: a request that acts on nothing a scope names needs a valid lease alone | `test/routes/lease-scope.test.ts`, the `needs` vectors |
| L.6 | **Changed**: `*` covers every scope, and only `*` covers `*` | `test/routes/lease-scope.test.ts`, the `covers` vectors |
| L.7 | **Changed**: a `*` component covers every value at its place, and no prefix of a scope's text is compared | `test/routes/lease-scope.test.ts`, the `covers` vectors |
| L.15 | **Closed**: a name that holds `:` is one component | `test/routes/lease-scope.test.ts` ("tool:a:* does not cover tool:a%3Ab:x") |
| L.19 | **Added**: a certificate whose scope the grammar does not read is refused as unauthenticated | `test/routes/lease-middleware.test.ts`, `test/routes/lease-scope.test.ts` |
| L.20 | **Added**: a call through the vault needs `vault:proxy:<service>` | `test/routes/vault-proxy-lease-gate.test.ts` |

## Status update 2026-12-22 — the lease and disclosure seams as they ship

§3's pipeline is the one the gateway runs, and §6.2, §7, §9 and §13.7.6
each open with a callout saying what ships; their rows below are as first
written. In §11 three rows change and two are added, and M.1 and M.3 cite
their tests by the titles they have:

| Row | Change | Test, or where it is tracked |
|---|---|---|
| T.2 | **Closed**: `TrustStore.fetch` answers 405 to every method | `test/trust-store.test.ts` ("answers 405 to every method: its state is reached through the binding's methods alone") |
| D.1 | **Reopened**: the endpoint returns the peer's `peer_attestations` and `pending_attestations` rows, not its `peer_lease_counters` row | `cloister-ca2582` |
| D.6 | **Added, open**: the invariant that a row's signature can be checked from the response | `cloister-ca2582` |
| L.18 | **Added**: the MCP edge, the token endpoint and the registry read a body up to a bound before its lease is checked | `test/wire/bounded-body.test.ts`, and each route's tests (the row names them) |
| L.19 | A certificate whose scope the grammar does not read is refused as unauthenticated, naming the rule it breaks, whatever the request needs | "refuses a cert whose scope the grammar does not read as ERR_UNAUTHENTICATED, naming the rule it breaks" (`test/routes/lease-middleware.test.ts`) + "refuses a certificate whose scope the grammar does not read as unauthenticated, naming the rule it breaks" (`test/routes/lease-scope.test.ts`) |
| L.20 | A call through the vault needs `vault:proxy:<service>`: a lease for another service is refused, and the upstream is not called | "a lease for another service is refused 401, and the upstream is not called" (`test/routes/vault-proxy-lease-gate.test.ts`) |
| W.12 | **Added, open**: the vault route reads a body before its lease is checked with no bound | `cloister-ca2582` |

## Status update 2026-05-10 — most GAPs closed

When this model was drafted (2026-05-09), §11's test contract listed
**14 GAPs** alongside the named tests. **12 of those have since shipped**
as closed beads with backing tests. The remaining 2 are parked
low-priority edge cases (L.15, C.11). The body text below preserves the
original analysis for the audit trail; **§11 is the authoritative
current state**.

| Original GAP | Resolution | Bead | Test file |
|---|---|---|---|
| M.1, M.2, M.3 (replay defense) | INSERT … ON CONFLICT `seen_nonces` ledger | `cloister-c5c846` (closed) | `test/storage/seen-nonces.test.ts`, `test/routes/lease-middleware.test.ts` |
| T.10 (counter-race) | `blockConcurrencyWhile` across read-then-write | `cloister-c66fea` (closed) | `test/storage/peer-lease-counters.test.ts`, `test/trust-store.test.ts` |
| C.5 (bundle signature verify) | the signature is verified in `getCABundle`, under the pinned root (`bundleRootProblem`) | `cloister-c614ae` (closed) | `test/storage/bundle-canonical.test.ts`, `test/storage/ca-bundle-cache.test.ts` |
| C.6 (critical unknown ext rejected) | `cert_chain.rs` rejects per RFC 5280 §4.2 | `cloister-c71977` (closed) | LLO `leyline-sign` `cert_chain.rs` (SHA-pinned dep; the cloister fork was deleted in #119 per ADR-0035/0045), `test/wire/signet-verify.test.ts` |
| T.1 (clock-skew bound) | `MAX_CLOCK_SKEW_MS = 60s` check in `verifyAndUpsertLease` | `cloister-c7e3e3` (closed) | `test/routes/lease-middleware.test.ts` |
| T.3, T.4 (counter monotonicity + chain integrity) | `assertChainStep()` defense in `computeNextLeaseStep` | `cloister-c75da6` (closed) | `test/storage/peer-lease-counters.test.ts` |
| H.2, H.3, H.4 (cross-DO handoff retry) | `pending_attestations` table, which the trust store's alarm drains (ADR-0012, amended 2026-12-24) | `cloister-c6d378` (closed) | `test/storage/pending-attestations.test.ts`, `test/storage/trust-store-alarm.test.ts`, `test/trust-store.test.ts` |
| D.3 (constant-time error path) | `notFound` (`src/routes/not-found.ts`), one answer with a fixed-length body | `cloister-c7a184` (closed) | `test/routes/not-found.test.ts`, `test/routes/disclosure.test.ts` |
| D.1, D.2, D.4, D.5 (disclosure endpoint) | `DisclosureRoute` registered + HMAC cursor + auth gate | `cloister-bdef0c` (closed) | `test/routes/disclosure.test.ts` (24 tests) |

**Still GAP** (low-priority, parked):

- **L.15** — Tool name with embedded colon (scope-grammar edge case). No bead filed; would be a single regression test in `test/routes/lease-middleware.test.ts`.
- **C.11** — TBS re-encoding round-trip test (defensive coverage for an x509-cert parser bug that has not surfaced). No bead filed; would be a single test against a hand-minted cert with non-canonical TBS.

The body sections below (§4-§10) preserve their original "GAP" /
"POTENTIAL GAP" labels for the audit trail — **read §11 for the current
truth**. Future material updates: edit §11 first, then add a new
status-update callout above describing the change.

## 1. Scope

This model covers the path a request travels from a remote peer through
cloister's `POST /mcp` to a state-changing tool call and back, including
the trust-state machinery that enforces §13.2 of the Interlace spec
("silence is evidence"). It does NOT cover:

- Tool implementations themselves (e.g. the SQL inside `bead_create`).
- Internal IPC (cloister ↔ companion) — ADR-0005 amendment puts that
  hop inside the trust boundary.
- The companion ↔ backend wire (covered by ADR-0005, leyline-net AEAD).
- workerd / Cloudflare platform compromise (out of scope; threat model
  assumes the substrate is honest).

## 2. Trust roots

| Root | What it grants | Where pinned |
|---|---|---|
| Master Ed25519 keypair | Mints any ephemeral cert with any scope | `notme` `SigningAuthority` DO; private half "born and dies in CF" |
| A dev run's master (ADR-0042, amended 2026-12-23) | Mints that run's certificates, which only that run's gateway, in dev mode, trusts | The run's process, made by Web Crypto with a private half it cannot export, and gone when the run ends; its public half is the run's `DEV_CA_MASTER` (§19) |
| `INTERLACE_ROOT_PUBKEY` env binding | The authority's master public key, the one root whose CA bundle the lease gate takes (§5, §11 row C.14). `INTERLACE_MASTER_PUBKEY` is the actor's public key, which the identity routes publish as the key the actor's fingerprint names (§11 row L.30) and no check of a lease reads | `wrangler.toml`'s `[vars]` or a deploy's `--var`, or an env row of the gateway's host in `cluster.toml` |
| Notme CA bundle | Identifies the live `(epoch, keyId)` pair plus rotation prevKey | `env.NOTME` service binding (intra-platform, unforgeable) |
| Cloister actor fingerprint in `gateway/gateway.json` (declared in `cluster.toml`'s `[gateway.actor]`) | What we publish in `.well-known/interlace/index.json`, or `INTERLACE_ACTOR_FP` where the declaration names none (`resolveActorFingerprint`), beside the key it names (§11 row L.30), and what our receipts name (§11 row L.31); a run's gateway publishes its run's authority, which its receipts name, instead (§19) | The build-pinned declaration |
| **leyline-sign-helper binary** (ADR-0019, post-cloister-99165e) | Signs payloads using OS-keystore-resident keys and returns no key bytes from `POST /sign`; returns from `GET /resolve` the bytes of a key its allow-list names, which is how the vault reads its key (row 15.1) | Host filesystem at operator-owned path; run in the foreground by `task helper:start`, since no supervisor unit ships (ADR-0019 asks for one); loopback-bound at `127.0.0.1:8786` |

A compromise of the master key, a compromise of the notme worker, or a
compromise of the build pipeline (modifying `cluster.toml`, the
`gateway/gateway.json` it generates, or the env bindings before deploy)
all defeat the model. None are addressed here.

**leyline-sign-helper trust boundary (per ADR-0019):** anyone with
access to UID:port on the host is in the trust base. Mitigations:
loopback-only bind; `POST /sign` returns signatures only, and
`GET /resolve` returns key bytes only for the URLs its allow-list names
(row 15.1); each request names its caller by a bearer token, and
`--require-auth` makes the helper refuse to start without them (row 15.2;
the vault reads its key there, with the token `KEK_HELPER_TOKEN` binds,
and asks the helper nothing without one: row V.5); rate-limit default 1000
sigs/sec; per-call keystore re-read with parsed-key cache invalidated
by byte-hash mismatch (automatic rotation propagation); `/healthz` does not expose per-entry presence
(no oracle); constant-time error shape for 404/500 (`not_found` and
`internal` byte-identical). Compromise of the helper binary defeats
the heap-isolation property ADR-0018 leans on; mitigation is
supervisor-unit hardening (sandbox-exec on macOS, systemd `ProtectHome=
ProtectSystem= NoNewPrivileges= PrivateNetwork=...` on Linux), which
waits on a supervisor unit no repository ships yet.

## 3. Pipeline (current and planned)

```
client → POST /mcp                     ← cert + sig + ts + nonce in headers
  │
  ├─[ GATE ]   gateAndVerify: the gate's posture (resolveLeaseGate, ADR-0053),
  │            then the CA bundle (resolveCABundle)
  │
  ├─[ MIDDLEWARE ]  verifyAndUpsertLease  (src/routes/lease-middleware.ts)
  │   1.   parseAuthHeaders             (header decode)
  │   1b.  |server clock − ts| ≤ 60 s   (MAX_CLOCK_SKEW_MS)
  │   2.   verifyCertChain              (the master's signature over the cert as sent, then wasm)
  │   3.   require {epoch, peer_fp, scope} on the cert; readScope
  │   4.   isCertEpochCurrent           (CA bundle freshness)
  │   5.   server clock ∈ [not_before, not_after]
  │   5b.  not_after − not_before ≤ policy.maxCertLifetimeSeconds
  │   6.   boundedBody                  (the body, up to the route's bound)
  │   7.   verifyRequestSignature       (Web Crypto Ed25519 over canonical bytes)
  │   8.   meets                        (cert.scope covers the request's need)
  │   9.   trustStore.verifyLeaseAndAdvanceChain
  │                                     (seen_nonces ledger + counter chain, one transaction)
  │
  ├─[ DISPATCH ]   McpEdgeRoute → backend.invoke(...)
  │
  └─[ BACKEND ]    the tool's backend; bead_create runs
                   BlobStore.put → BeadStore.writeBead → TrustStore.applyAttestation (§8)
```

The pipeline as a whole has the property that **steps 1-8 ask nothing of
another object**: step 6 waits on the caller, for its body, and the rest is
the isolate's own CPU. Only step 9 reaches a cluster-singleton DO
over the cloudflare fabric. Any compromise of the inbound pipeline must
break either the pinned master key, the bundle-freshness guarantee, or one
of the in-process crypto primitives.

## 4. Seam: cert mint (notme `SigningAuthority`)

> **Status 2026-12-29.** Rows 4.6 and 4.7 are closed. A request is admitted
> once per signing key, whatever certificate it comes with, so a captured one
> is not admitted again (§11 rows M.1–M.5). A certificate with a critical
> extension the verifier does not know is refused (row C.6). The rows and the
> disposition below are as first written.

| # | Adversary capability | Defensive invariant | Status |
|---|---|---|---|
| 4.1 | Master key theft from the SigningAuthority DO | Key is "born and dies in CF" — unwrappable; private half never leaves the DO | Out of scope (notme repo) |
| 4.2 | Compromised mint endpoint mints over-broad scope | Each cert pins `scope` in custom-OID extension `1.3.6.1.4.1.99999.1.6`; verifier rejects scope mismatch | §11 row L.7 |
| 4.3 | Compromised mint endpoint mints with wrong `peer_fp` claim | `peer_fp` is in custom-OID extension `1.3.6.1.4.1.99999.1.5` and the actor presenting the cert can't change it without re-signing | §11 row L.3 |
| 4.4 | Compromised mint endpoint issues a cert with a future epoch claim (oracle for upcoming rotation) | `isCertEpochCurrent` REJECTS `cert.epoch > bundle.epoch` (cloister can never accept a cert from the future) | §11 row C.2 |
| 4.5 | Ephemeral private key theft from the actor's process | Cert validity is bounded by `not_before/not_after`, whose span the lease check holds to the declared maximum (`maxCertLifetimeSeconds`, 300 s unless declared); attacker can act for ≤ that span until cert expires | §11 rows L.10, L.25 |
| 4.6 | Replay of a stolen cert during its TTL | **GAP — see §6.2** | §11 row M.1 (proposed) |
| 4.7 | Master signs a cert with a critical X.509 extension cloister doesn't recognize | Today: cloister silently accepts. Standard says reject. | §11 row C.6 (proposed) |

**Honest disposition.** §4.6 is the load-bearing gap. The current pipeline
treats nonce as an input to the chain hash but does not enforce nonce
*uniqueness*. A captured cert+sig+nonce envelope replays cleanly until
`not_after`. See `cloister-rt-replay` (filed) for the fix.

## 5. Seam: bundle distribution (notme → cloister CA bundle cache)

> **Status 2026-12-24.** Row 5.3: a bundle's active key is the root the
> gateway pins, compared as bytes, and the bundle is signed by it. One whose
> active key is another is refused, whoever signed it, so after the authority
> rotates its master key the gateway takes its bundle once the new key is
> pinned (§11 row C.14). An empty previous key id is an absent one, and opens
> no rotation window (row C.15).

> **Status 2026-12-23.** Row 5.1's bound is read from the bundle. The cache
> served a bundle for 4 min after each fetch and did not read when it was
> issued, so the bound held only while notme served a bundle it had just
> issued. It now reads the bundle's `issuedAt` as notme's verifier does: a
> bundle issued more than `BUNDLE_MAX_AGE_MS` (5 min) before the gateway's
> clock, or more than the skew bound (60 s) after it, is refused, fetched or
> held (§11 row C.12). A revoked certificate's epoch is honoured for no
> longer than 5 min after the authority issued the last bundle that named it
> current. Rows 5.2 and 5.3: the signature is verified (§11 row C.5, closed),
> and a replayed bundle is held to the same age. A bundle older than one the
> gateway has accepted from its root is not served at all: the TrustStore
> keeps the newest, which is served in the older one's place while it is
> current (§11 row C.13). The rows and the disposition below are as first
> written.

| # | Adversary capability | Defensive invariant | Status |
|---|---|---|---|
| 5.1 | Stale bundle accepted (revoked cert still verifies) | Cache TTL = 4 min, fail-closed beyond. Bound on revocation propagation = bundle_max_age. | §11 row C.1 |
| 5.2 | Bundle replay (older bundle re-served by an attacker between cloister and notme) | Bundle is signed; `signature` field is over `bundleCanonical(bundle)` | **GAP — see §11 row C.5** — `cabundle.signature` is NOT verified inside `getCABundle`. The current implementation trusts whatever `BundleFetcher` returns. |
| 5.3 | Bundle tampered (epoch/keyId swapped) | Same as 5.2 — depends on the missing signature check | §11 row C.5 |
| 5.4 | notme down for ≤ 4 min | Cache serves stale-but-known bundle within TTL | §11 row C.3 |
| 5.5 | notme down for > 4 min | Fail-closed, `CaUnavailableError`, 503 to clients | §11 row C.4 |

**Honest disposition.** The 4-minute cache window is the fundamental
revocation-propagation bound — any reader claiming "notme is not on the
hot path" must qualify with "for ≤4 min after a revocation, a revoked
cert is still accepted." The audit amendment to ADR-0007 is explicit about
this; the threat model preserves it.

The signature-not-checked gap (§5.2/5.3) is real. Today the
service-binding hop to notme is an unforgeable intra-platform RPC, so a
network adversary can't substitute bundles. But the moment the fetcher
reaches over plain HTTP, this becomes critical. Filed as
`cloister-tm-bundle-sig-verify`.

## 6. Seam: lease verify pipeline

The pipeline is a sequence of conjunctive checks; failure at any step
short-circuits to a typed JSON-RPC error. Each step is independently
testable.

### 6.1 Cert chain verification (step 2)

> **Status 2026-12-26.** The gateway checks the master's signature over the
> part of the certificate it signed, as sent, before the wasm parses the
> certificate, and refuses one whose other bytes are not the ones DER gives
> it (`certificateParts`, `src/wire/certificate.ts`; ADR-0007, amended
> 2026-12-26). So the certificates of rows 6.1.1, 6.1.2, 6.1.3 and 6.1.5 are
> refused before they are parsed, and the wasm refuses one of row 6.1.6
> (`cloister-c71977`). The rows below are as first written; §11 rows C.6 to
> C.11 hold the current state.

| # | Adversary capability | Defensive invariant | Status |
|---|---|---|---|
| 6.1.1 | Garbage / non-DER bytes in Authorization | `Certificate::from_der` returns `BadDer` | §11 row L.1, C.7 |
| 6.1.2 | Cert minted by a different master | Ed25519 verify fails; `BadSignature` | §11 row L.2, C.8, S.4 |
| 6.1.3 | Cert with non-Ed25519 signature algorithm | OID mismatch returns `NotEd25519` | §11 row C.9 |
| 6.1.4 | Cert with non-Ed25519 SPKI | `BadSpki` | §11 row C.10 |
| 6.1.5 | Cert TBS re-encoding round-trip mismatch | The verifier re-encodes `tbs_certificate` to derive what the master signed; if the parser is non-canonical, signature verification fails (closed) | §11 row C.11 (proposed) |
| 6.1.6 | Cert with a critical unknown extension | Ignored (silent accept) | **§11 row C.6 (proposed) — known gap** |

### 6.2 Replay defense (steps 7 + 9)

> **Status 2026-12-26.** The ledger names a request by the key that signed
> it and its nonce, whatever certificate it comes with (§11 row M.5;
> ADR-0007, amended 2026-12-26).

> **Status 2026-12-23.** `lint:timing` holds the ledger's retention to at
> least twice the skew bound (§11 row M.4): on one clock a replay passes step
> 1b no later than that after its nonce was admitted. The retention is an
> hour; what it keeps beyond twice the bound covers the disagreement between
> the clocks involved (the gateway that admitted an envelope, the one a
> replay reaches, and the TrustStore's, which deletes), which nothing bounds.

> **Status 2026-12-22.** Rows 6.2.3 and 6.2.7 are closed. The ledger
> refuses a replayed envelope (`cloister-c5c846`) and keeps each nonce for
> at least an hour (`SEEN_NONCES_RETENTION_MS`, pruned by the Durable
> Object's alarm, which runs at least once an hour), well past the skew
> bound, which refuses an envelope whose `ts` is more than 60 s from the
> server clock before its cert is verified (step 1b, `cloister-c7e3e3`).
> The rows and the disposition below are as first written; §11 rows T.1
> and M.1-M.3 hold the current state.

The current shape:

- Request signature is Ed25519 over canonical-bytes (method | url | ts | nonce | body), the body as the bytes the request carried (spec §3.2, erratum 5).
- The nonce is recorded under the key that signed the request in the `seen_nonces` ledger, and one that key has signed with before is refused (`ERR_REPLAY`) in the transaction that would advance the counter chain, which folds the nonce (`TrustStore.verifyLeaseAndAdvanceChain`).
- The server clock is compared against the cert's validity window, and against `ts`: a skew beyond `MAX_CLOCK_SKEW_MS` (60 s) is refused (`ERR_CLOCK_SKEW`).

| # | Adversary capability | Defensive invariant | Status |
|---|---|---|---|
| 6.2.1 | Bit-flip in the body | Canonical bytes change → sig fails | §11 row L.13 |
| 6.2.2 | Bit-flip in the timestamp header | Canonical bytes change → sig fails | §11 row L.14 |
| 6.2.3 | Replay the entire signed envelope before cert expiry | **GAP** — nonce is folded into the counter chain hash but no uniqueness check rejects a duplicate (cert_fp, nonce) | **`cloister-rt-replay`** (filed) |
| 6.2.4 | Partial replay: same envelope, different body | Caught by canonical-bytes mismatch | §11 row L.13 |
| 6.2.5 | Partial replay: same body, different timestamp | The signature was over the *original* ts; a new ts would not match canonical bytes → sig fails | §11 row L.14 |
| 6.2.6 | Server clock skew exceeds cert TTL | Cert is rejected as outside validity window | §11 row L.10, L.11 |
| 6.2.7 | Server clock skew is between 0 and cert TTL (small skew) | Currently accepted — the implementation does not bound `nowSec - ts` | §11 row T.1 (proposed) |
| 6.2.8 | Crash between seen_nonces INSERT and peer_lease_counters UPSERT leaves nonce consumed but chain un-advanced — §13.2 off-by-one (disclosure endpoint reads the missing counter advance as a malicious-cloister signal even though the cluster did nothing wrong) | The two writes are now wrapped in ONE `ctx.storage.transactionSync` inside `TrustStore.verifyLeaseAndAdvanceChain`. Either both land or neither does. Replay rejection throws to roll back the txn so the counter UPSERT never commits when the nonce was a duplicate. | **CLOSED 2026-05-10** — `cloister-ee51b8`. See ADR-0007 + `docs/perf/2026-05-10-lease-pipeline.md` "After batching." |
| 6.2.9 | Send body bytes other than the signed ones that decode to the same text (a byte UTF-8 does not read in place of another, or of EF BF BD, the bytes of U+FFFD; a byte order mark added or dropped, where the decoder drops one) | The signature covers the body's bytes as they arrived, never a decoding of them, and the route acts on those bytes: the MCP edge dispatches their text, the vault forwards a request made from them and counts them, the OCI registry stores them (ADR-0007, second amendment of 2026-12-22) | §11 rows L.17, W.11 |

**Honest disposition.** §6.2.3 is the most important gap in this model.
The middleware comment (`src/routes/lease-middleware.ts:4`) advertises
"replay defense via nonce window" but no such window is implemented.
Until `cloister-rt-replay` lands, an attacker who captures any
authenticated envelope can replay it for the remaining cert TTL (~5 min
worst case) against the same scope.

### 6.3 Scope enforcement (step 8)

> **Status 2026-12-23.** Every scope is read by one grammar
> (interlace-spec 0.2.0-draft SCOPES.md), and step 8 is `meets`: a request
> needs a valid lease alone, or a scope, which the certificate's covers when
> it is `*`, or of the need's kind with each component `*` or the need's. No
> prefix of a scope's text is compared, and a value's `:` is written `%3A`,
> so a name that holds one is one component and row 6.3.4 is closed. A
> request that acts on nothing a scope names, `tools/list` among them, needs
> a valid lease alone (row 6.3.6), and a certificate whose scope does not
> read is refused `-32001` at step 3, whatever the request needs. The rows
> below are as first written; §11 rows L.4-L.7, L.15 and L.19 hold the
> current state.

| # | Adversary capability | Defensive invariant | Status |
|---|---|---|---|
| 6.3.1 | Cert with `scope=*` (admin) | Allowed by `scopeAllows`. Note: ADR-0007 says `*` should never be minted in production. | §11 row L.6 |
| 6.3.2 | Cert with `scope=tool:*`, request to a different tool | Rejected by trailing-glob match | §11 row L.7 |
| 6.3.3 | Cert with `scope=tool:repoA`, request to `repoB` | Rejected | §11 row L.4 |
| 6.3.4 | Tool name with embedded colon | The grammar is `<name>:<repo>` literal-only; a name like `bead_create:foo` would be interpreted as scope `bead_create:foo:something` and `scopeAllows` matches by prefix. Edge case worth a regression test. | **GAP** — §11 row L.15 (proposed) |
| 6.3.5 | Multi-component wildcard like `tool:repo/*` | Not supported; only trailing `:*`. | Documented in `scopeAllows` JSDoc |
| 6.3.6 | `tools/list` with no scope on cert | `tools/list` always derives `tools:list` and is acceptable for any cert; this is by design | §11 row L.5 |

### 6.4 Timing oracles

The pipeline short-circuits step-by-step. The cost of each step is
order-of-magnitude different (wasm Ed25519 ≈ 1ms; string compare ≈ ns;
DO RPC ≈ ms). An attacker can distinguish "auth header missing" from
"cert chain failed" from "scope denied" timing-wise even before reading
the JSON-RPC error code.

This is acceptable because the JSON-RPC error code already discloses the
failure category. Timing matches code disclosure; nothing extra leaks.
The hardening that *would* matter — masking which-master-key-used
between active and prev — is a non-issue because both are public.

### 6.5 Refusals are recorded (ADR-0085)

`gateAndVerify`, the one door every lease-gated route uses (ADR-0053),
records each refusal once, as a structured `lease_gate` event. The event
carries the code, the reason, the route's path, the method and the scope
asked for. A refusal for want of a CA bundle also carries the error that made
the bundle unavailable, as `err`, and one of a web page the page's origin
(ADR-0085, amended 2026-12-21 and 2026-12-26). Where the body says what a
request asks, a refusal before the body's signature verifies carries no method
and no scope (amended 2026-12-28).

| # | Adversary capability | Defensive invariant | Status |
|---|---|---|---|
| 6.5.1 | Probe the gate unseen (expired certs, scope misses, replays) | Every refusal is one recorded event; the operator sees each | Shipped; `test/routes/lease-gate.test.ts` |
| 6.5.2 | Read authority material out of the record | The event carries no certificate, signature, nonce, timestamp header, body or credential; the reasons name what was checked, not the bytes | Shipped; the same test sends header bytes and finds none in the event |
| 6.5.3 | Learn more from the response because refusals are recorded | The verdict, and so the constant-shape response, is unchanged | By construction: the record is a side effect of the reject |
| 6.5.4 | Flood the log with refused requests | One event per refusal. How many requests arrive is for what stands in front of the gateway (§13.7.6), and the platform's log pipeline samples volume | **Residual** |

### 6.6 A token is minted only for a lease holder (ADR-0086)

`POST /oauth/token` issues a JWT that notme signs on cloister's delegated key
(notme ADR-015). That key confines the token to cloister's trust domain; who
inside it receives a token is cloister's to decide. Until ADR-0086 this seam was
not in this model, and the endpoint checked no client, although its tenant doc
said it required a lease.

| # | Adversary capability | Defensive invariant | Status |
|---|---|---|---|
| 6.6.1 | Mint a token with no credential | The lease gate runs with `denyWhenOff`: a caller without a lease is refused, dev mode included, and nothing is signed | Shipped; `test/routes/well-known-identity.test.ts` |
| 6.6.2 | Mint a token in someone else's name, or the cluster's | `sub` is the verified lease's peer fingerprint; the cluster's fingerprint is only the key id | Shipped; same test |
| 6.6.3 | Widen authority through the token | One scope per request, and the gate checks the lease covers it; the token carries that scope only | Shipped; same test |
| 6.6.4 | Replay a token request | The gate's nonce and counter checks (§6.2) apply as on every lease-gated route | By construction |
| 6.6.5 | Use a stolen token | The token is a bearer token for 300 s: notme's delegated signer refuses `cnf`, so cloister cannot bind it to the lease's key | **Residual**: binding needs notme to accept a key binding the delegated issuer verified |

### 6.7 Whose page asks, and by what name (ADR-0002, ADR-0015 and ADR-0053, amended 2026-12-26)

A browser is one of the programs that reach a gateway, and it sends what the
pages it shows ask for. It writes whose page asked in `Origin`, on every request
but a `GET` or a `HEAD`, and on one of those when a page of another origin is
to read the answer. Where a lease is asked for, the lease decides, and a page
has none unless one was given to it. Where none is, `Origin` is what tells a
page's request from a program's. One function reads it, and the operator's
`ALLOWED_ORIGINS` (`unnamedPage`, `src/routes/web-page.ts`).

A request says which host it is for, too, and a browser writes there the name
its page asked by. Whoever holds a name chooses what it resolves to, so a
request that reached the gateway under a name does not say that the gateway goes
by it. The gateway answers to its own names alone, and asks in one place, before
it looks for a route (`unnamedHost`, `src/routes/gateway-names.ts`). workerd
writes a request's URL from the text of its `Host` and reads none of it, so that
text is held to a host and a port first (`requestedHost`).

| # | Adversary capability | Defensive invariant | Status |
|---|---|---|---|
| 6.7.1 | A page an operator visits asks for a tool at `/mcp` | The edge asks whose page it is before it reads the request, whatever the gate's posture | §11 row L.39 |
| 6.7.2 | A page asks a gateway whose gate is off for something a lease is asked for elsewhere: a push, a disclosure, a route added later | The gate refuses it as a caller with no lease, in the one door each such route uses | §11 row L.40 |
| 6.7.3 | A page of an origin near one the operator names: another scheme, port or subdomain | An entry names one origin, or each port of one scheme and host, compared as a URL parser reads them | §11 row L.39 |
| 6.7.4 | A request names the gateway by a name nobody gave it | The gateway answers to its names alone: a request for another host gets the one 404 before a route sees it, whatever the gate's posture | §11 row L.41 |

## 7. Seam: counter writes (TrustStore.applyLeaseCounter)

This is where §13.2 lives. Every authenticated request mutates the chain.

> **Status 2026-12-22.** The counter has one writer,
> `TrustStore.verifyLeaseAndAdvanceChain`; `applyLeaseCounter` is retired.
> It holds the Durable Object's input gate (`blockConcurrencyWhile`)
> across the previous row's read, the digest and the write, so concurrent
> calls for one peer advance one chain (row 7.3, `cloister-c66fea`). No
> caller passes a step: the writer computes it from the previous row
> (`computeNextLeaseStep`) and checks it (`assertChainStep`) before it
> writes it (rows 7.4 and 7.5, `cloister-c75da6`), in the transaction that
> records the nonce (row 6.2.8). The Durable Object answers 405 to every
> HTTP request (row 7.1). Disclosure (§9) returns the counter's row, so
> the evidence row 7.6 names is the peer's to read (§11 row D.1). The rows
> and the disposition below are as first written; §11's T rows hold the
> current state.

| # | Adversary capability | Defensive invariant | Status |
|---|---|---|---|
| 7.1 | Forge a counter row from outside the cluster | Service-binding-as-capability — the DO has no public HTTP entry point (`fetch` returns 405); only `env.TRUST_STORE` holders can call methods | §11 row T.2 (covered by `trust-store.ts:fetch` test) |
| 7.2 | Compromised middleware writes a row without verifying the cert | Trust boundary is the lease middleware itself; if it's compromised the model fails. Mitigation: middleware is hypervisor-layer, single deploy unit, all checks are conjunctive. | n/a (architectural) |
| 7.3 | Race: concurrent requests for the same peer over-write each other's counter row | **POTENTIAL GAP** — `applyLeaseCounter` does an async read-then-write spanning `await crypto.subtle.digest(...)`. Workerd DO input gates serialize RPC entries, but if the input gate releases across the await (default behavior unless `blockConcurrencyWhile` is held), two RPC handlers may interleave. Both compute `nextChainHash(prevHash=..., ...)` from the same prevHash. The ON CONFLICT UPSERT then races: seq becomes `prevSeq+1` in BOTH branches, hash chain forks silently, and a peer-side replay diverges from cloister-side. | **`cloister-tm-counter-race`** (filed) |
| 7.4 | Backwards seq write (counter rewinds) | The UPSERT writes `excluded.seq` unconditionally; nothing enforces monotonicity. A buggy caller could pass a smaller seq. Today the only caller is `applyLeaseCounter`, which always increments. | §11 row T.3 (proposed) |
| 7.5 | Hash-chain skip (write a row whose `last_chain_hash ≠ nextChainHash(prev)`) | Same as 7.4 — no validation. Mitigation: the only writer is the helper. | §11 row T.4 (proposed) |
| 7.6 | "Missing row" (peer never writes counter for a request) | This IS the §13.2 evidence — silence on the counter chain proves a request was admitted off-record. | §11 row D.1 (proposed; needs disclosure endpoint) |

**Honest disposition.** §7.3 is the operationally most likely failure
mode under load. The DO's storage SQL is synchronous (`sql.exec` does
not return a promise), but the helper interleaves an async hash-digest
between the read and the write. Workerd's input gate on a DO does serialize
inbound RPC delivery, but does *not* by default hold across awaits inside
a handler — that requires `ctx.storage.transactionSync()` or
`ctx.blockConcurrencyWhile(...)`. We need to verify behavior under
contention and either tighten the helper or document the assumption.

### 7.7 Cross-implementation chain-hash gotcha (load-bearing for spec)

The chain-step formula is

```
next_chain_hash = sha256_hex(UTF8(prev_chain_hash || cert_fp || nonce_b64 || ts_str))
```

with the inputs **byte-concatenated, no separators, no length prefixes**.
This is documented in
[`interlace-spec/0.1.0/README.md`](../../interlace-spec/0.1.0/README.md)
§4.1 and pinned by the worked-example digests in
[`test-vectors/lease-counter.json`](../../interlace-spec/0.1.0/test-vectors/lease-counter.json).

| # | Adversary / implementation hazard | Defensive invariant | Status |
|---|---|---|---|
| 7.7.a | A second implementor adds a separator (e.g. `\|\|`, `:`, or a length prefix) between concatenated fields | Their chain digests diverge from cloister's, the disclosure cross-check fails, and §13.2 ("silence is evidence") generates false positives — both parties' chains "should" match but don't. The fix is the byte-exact concat described above. | `interlace-spec/0.1.0` ratifies the exact bytes; test vectors are the load-bearing assertion |
| 7.7.b | An implementor changes the **encoding** of any field (hex case, base64 padding, ts representation) | `prev_chain_hash` MUST be 64 *lowercase* hex; `cert_fp` MUST be 64 *lowercase* hex; `nonce_b64` MUST be base64url *no padding* (RFC 4648 §5); `ts_str` MUST be decimal Unix-ms with no padding. Each invariant is pinned by a test-vector row. | Spec §4.1 + test vectors |
| 7.7.c | An implementor uses sha256 *raw bytes* rather than sha256_hex for the next-iteration input | The cloister implementation chains over the **hex string** of the previous digest, not the 32-byte raw output. Using raw bytes would silently produce different digests. The recursion is over UTF-8 of the hex string. | Spec §4.1 spells this out; cloister-side reference at `src/storage/peer-lease-counters.ts:computeNextLeaseStep` |
| 7.7.d | An implementor's `peer_attestations` chain diverges from the spec on row layout (per-peer seq, prev_self_ref invariant, content_hash preservation, null-genesis) | Cloister's `appendAttestation` is parity-tested against `interlace-spec/0.1.0/test-vectors/peer-attestation.json` at `test/storage/peer-attestation-parity.test.ts` (cloister-fff647): it replays the vector's three writes (genesis → middle → late), and the rows it makes are the vector's, the `seq` and the `prev_self_ref` it computes included. The table takes the vector's own rows, and refuses the one its rejection case `wrong_prev_self_ref` writes (§11 row H.7). | Spec test vectors; cloister-side reference at `src/storage/peer-attestations.ts:appendAttestation` |
| 7.7.e | An implementor's `CertClaims` canonical-JSON serialization differs from cloister's (key order, whitespace, trailing newline, number formatting) | Several spec test vectors carry a `claims_canonical_json` field — that's not a wire format, it's a *canonical input* the spec's identity payload uses. `cert_fp` itself is `sha256_hex(cert_der)` (the cert DER bytes, NOT the canonical JSON — see spec §3.4 step 9 + threat-model §7.7.b); `claims_canonical_json` is a separate canonical encoding used inside the cert payload. The exact serialization rules: **declaration order** (`epk, nb, na, ep, pf, sc` per spec §2.1, NOT alphabetical), NO whitespace, NO trailing newline, integer fields rendered as bare decimal (no `+`, no leading `0`, no `.0`), string fields wrapped in double quotes with minimal JSON escaping (RFC 8259). A second implementor whose JSON serializer emits `{"a":1, "b":2}` (with the space) or sorts keys alphabetically gets a different canonical payload and §13.2 false-positives across the cluster boundary. | Spec §2.1 + test vectors; cloister-side reference at `src/wire/cert-canonical.ts` (or wherever canonical-claims live) |
| 7.7.f | An implementor folds its own clock as `ts_str`, in place of the timestamp the caller signed | The requester derives its chain from the `X-Signet-Ts` values it signed (§3.1), as it derives the nonces; a server clock in their place makes no step reconcile, which reads as §13.2 evidence against an actor that did nothing wrong. `ts_str` is the header's value as sent; `updated_at` and the replay ledger keep the server's clock, which the ±60 s skew bound (T.1) holds near it. | Spec §4.1 + erratum 4; `test/routes/lease-middleware.test.ts` ("the counter chain folds the X-Signet-Ts the caller signed: the spec's envelope request leaves the spec's genesis hash") |

**The JSON files in `test-vectors/` are NOT the spec wire format.** They
carry the spec's byte-level claims — canonical-bytes-as-hex,
expected-digest-as-hex, and human-readable descriptions of what each
field represents. A second implementor reads the JSON, hex-decodes the
canonical bytes, and asserts they reach the same digest. JSON was
chosen for the carrier because universal parsers in every target
language (Python, Rust, Go, JS) consume it with zero tooling burden;
the actual canonical encoding is CBOR (CA bundle), DER (cert), or
UTF-8-byte-concat (chain hash). See
[`interlace-spec/0.1.0/README.md`](../../interlace-spec/0.1.0/README.md)
§intro for the carrier-vs-wire distinction; this section catalogs the
ways a misread of that distinction breaks the security claim.

**Why this is in §7 of the threat model and not just the spec.** A
chain-hash divergence between two implementations is **operationally
indistinguishable from §13.2 evidence of misbehavior**: a peer's
disclosure endpoint would show a counter chain that doesn't reconcile
with the requester's own derived chain. Without this section, a benign
implementation bug looks identical to a malicious cloister rewriting
history. The spec is the protocol; this section is the *security
consequence of getting the spec subtly wrong*.

## 8. Seam: cross-DO handoff BlobStore → BeadStore → TrustStore

This is the centerpiece. ADR-0007:154 stated attestation rows are written
*"inside the same SQL transaction as the underlying state change."*
After ADR-0012's split, that literal claim is FALSE — bead state lives
in the per-repo `BeadStore` DO, attestation state lives in the singleton
`TrustStore` DO, and workerd's ACID is per-DO.

ADR-0012 substitutes a **content-addressed, idempotent, recoverable**
handoff:

```
1. bead_create writes canonical bytes to BlobStore     (CAS; idempotent)
2. BlobStore returns digest                            (deterministic)
3. BeadStore writes row referencing digest              (per-repo DO; ACID)
4. TrustStore writes peer_attestations referencing digest (singleton; ACID)
```

Since 2026-12-26 step 3 stages the bead, with the attestation it is owed,
where no tool reads it, and a fifth step shows the bead once step 4 is done
(ADR-0012, amended twice that day):

```
3. BeadStore stages the bead and the attestation it is owed (per-repo DO; ACID)
4. TrustStore takes the attestation: a row, or a pending one (singleton; ACID)
5. BeadStore shows the bead                                 (per-repo DO; ACID)
```

### Status update 2026-05-10 (cloister-492c08): **load-bearing in production**

The four-step pipeline above is now the production code path for
`bead_create` whenever the lease gate enforces
([ADR-0053](../adr/0053-lease-gate-authority-resolution.md)). Source of truth: [`src/routes/bead-create-orchestrator.ts`](../../src/routes/bead-create-orchestrator.ts).
Wiring: `src/routes/mcp.ts` `McpEdgeRoute.callTool` intercepts
`tools/call bead_create` and delegates to `runBeadCreateOrchestrator`,
which pays every step before returning a JSON-RPC success body.

Prior to cloister-492c08, the four-step shape existed only in a
TEST-ONLY orchestrator inside `test/security/cross-do-recovery.test.ts`;
production `bead_create` was a single intra-DO INSERT. The §13.2
"silence is evidence" invariant was defended at the design level
(ADR-0012) and the test level (cloister-3dd355) but not in production.
This is now closed: every authenticated `bead_create` writes a row to
all three DOs (a pending one in TrustStore when the chain does not take the
attestation).

End-to-end smoke test: `test/security/disclosure-attestation-smoke.test.ts`
drives `POST /mcp tools/call bead_create` through the production
McpEdgeRoute pipeline and then reads `GET /interlace/peers/<actor_fp>`
to assert that:

  - the disclosure chain contains a row whose `content_hash` matches the
    BlobStore digest returned by the orchestrator
  - hex-decoding the digest + fetching from BlobStore yields the
    canonical bead bytes (which re-hash to the same digest)
  - the bead row in BeadStore carries the same `content_hash`

Three rows, one digest, end-to-end visible from the public face.

Since 2026-12-24 the page is read by a third party, under a lease of its
own whose scope is that peer's disclosure, and checked with the two keys
it holds, the authority's master and the gateway's receipt key: the
page's receipt signs its bytes; the row passes interlace-spec 0.2.0-draft
`DISCLOSURE.md` §5, so the request its signature covers is the call the
peer sent, and the one the peer's own receipt commits to; and the
`lease_counter` record is that request's step of the chain.

Dev-mode exception: with the gate off, which it is only in dev mode with
no authority (`CLOISTER_MODE=dev`, and neither `DEV_CA_MASTER` nor
`INTERLACE_ROOT_PUBKEY`; ADR-0053), there is no verified cert to write an
attestation against, so `bead_create` falls back to the generic
backend's intra-DO INSERT path (no BlobStore put, no peer_attestations
row, no `content_hash` on the bead row). The gate's posture is a property
of the deployment's bindings — it is NOT a per-request bypass. Outside dev
mode an unset `INTERLACE_ROOT_PUBKEY` does not turn the gate off: it
refuses every call. Production deployments MUST set
`INTERLACE_ROOT_PUBKEY` per ADR-0007.

Below is the failure tree with audit-signal disposition for each leaf.
The signal column says: from the disclosure endpoint, what evidence is
left, and is it distinguishable from misbehavior vs. a benign blip?

| Failure between | State of BlobStore | State of BeadStore | State of TrustStore | Counter chain | Audit signal |
|---|---|---|---|---|---|
| Step 1 fails | empty | empty | empty | counter advanced | "Auth was attempted, no state followed." Distinguishable from misbehavior — a network blip would also produce this. **Ambiguous.** |
| 1→2 | digest written | empty | empty | counter advanced | Same as above. The blob is orphan-recoverable but invisible to the chain. Looks identical to "step 1 fails." |
| 2→3 | digest written | empty | empty | counter advanced | Indistinguishable from previous. |
| 3 fails | digest written | empty | empty | counter advanced | Recoverable on retry: BlobStore.put is idempotent. Same audit signal as previous. |
| 3 succeeds, 4 fails | digest written | bead staged, and shown by no tool | NO attestation | counter advanced | **This was the dangerous case** while step 3 wrote the bead where every reader of BeadStore sees it: a bead, and an attestation chain with no row. §13.2 reading: "missing row = misbehavior." But there the missing row is a network blip — the actor and the cluster did NOT collude to skip attestation; the cluster's own write to its own TrustStore failed mid-pipeline. From the disclosure endpoint, that is INDISTINGUISHABLE from a malicious actor that wrote a bead and refused to record an attestation. Since 2026-12-26 no reader sees the bead, so the signal is the one of the rows above, until the store's alarm hands the attestation over again. |
| 4 succeeds, 5 fails | digest written | bead staged, and shown by no tool | attestation row exists | counter advanced | The record is whole, and names a bead no tool shows yet. The store's alarm shows it. |
| 5 succeeds | digest written | bead row exists | attestation row exists | counter advanced | Happy path. |

**Honest disposition.** The §13.2 invariant is preserved cleanly for the
**counter chain** — every authenticated call writes to TrustStore *before*
dispatch. A missing counter row IS dispositive evidence that a request
either never arrived or was admitted off-record. That's strong.

The **per-attestation chain** loses this property. A missing
`peer_attestations` row could be benign (TrustStore write failed in step 4)
or evidence (the cluster admitted a state-change without recording it).
ADR-0012 says "recoverable on retry" but does not specify:

- Who retries?
- What's the retry budget?
- Where is the retry-pending state?
- What does the disclosure endpoint show during the retry window?

These are **gaps in the substitute invariant**. They're not flaws in the
design — they're missing detail that needs to land before ADR-0007's §13.2
mapping can be re-asserted as a cryptographic claim for state-writes (as
opposed to lease-only auth).

`cloister-tm-handoff-retry-policy` (filed) tracks this.

**Status 2026-12-26.** ADR-0012 (amended 2026-12-24 and twice 2026-12-26)
answers each:

- *Who retries.* The trust store's alarm. A write the chain does not take
  brings it forward to the row's first retry, and each run lands the rows that
  are due. A run that fails is followed by another.
- *The budget.* None: a write is tried until it lands (§11 row H.6), 30 s
  after it failed, then 1 m, 2 m, 5 m and 10 m after each retry that fails,
  and every 10 m from there.
- *Where the pending state is.* `pending_attestations`, in the trust store,
  beside the chain it feeds. A row holds its write whole. The link to the
  peer's last row is no part of a write: the store computes it as it writes
  the row, the first time as on a retry.
- *What the page shows meanwhile.* A `pending` record for the row, with how
  many times its write has been tried and when it is next.

One call hands a write over (`TrustStore.applyAttestation`): the store writes
the chain's row, or keeps the write pending, and throws only where it can do
neither. A caller whose call failed makes it once more, through a stub it
gets after the failure, since one whose object was reset under a call fails
every later call.

A write lands in one transaction, its first try's or a retry's: it appends the
row to the peer's head and deletes the pending row, if one waited. A write
that had landed, whose answer never reached its caller, is found by its peer,
its content and its signature, and nothing more is written, so a write makes
one row however often it is handed over (§11 row H.2). A write that waits is
told apart by the same three, so none takes another's place (§11 row H.12).

**A bead is shown once the trust store has its attestation** (§11 row H.8).
From before the trust store hears of the write until it has it, the bead's
store holds the bead and the write where no tool reads them. So a gateway that
ends anywhere in the handoff, or a trust store that takes neither row, leaves
at most a staged bead. The store's alarm hands the write over again, by the
schedule above, until the bead is shown. A call whose hand-over fails is
refused (-32603), and the message names the staged bead. A caller that leaves
changes none of it: the runtime holds the run to its end.

**A call that writes in another's store is recorded around the call** (§11 row
H.9; ADR-0012, amended 2026-12-27). Rosary shows a bead as it writes it, so
nothing can be held back there. For each tool the `/mcp` route names, the
trust store has what was asked, in the peer's chain or pending, before the
tool is asked, and what was answered before the client is. Where it takes the
first neither way the call is refused and the tool is not asked. Where it
takes the second neither way the call is refused with a message that says the
tool was asked and names the bead. A gateway that ends between the two leaves
the first row alone. Whoever reads it knows that the call was made and that
the record holds no answer, and asks the tool's server what came of it.

What the rows say of the tool is what the gateway saw: what it asked, and what
it was answered. The bead a row names is the tool's word for it, and the
answer that gave it is the row's own content.

A second, sharper observation: ADR-0012 §"Cross-DO consistency" puts
TrustStore write LAST. Reversing the order — counter UPSERT, then BlobStore.put,
then TrustStore attestation INSERT, then BeadStore write — would put the
state-write at the end so that "BeadStore has a row but TrustStore doesn't"
becomes impossible. This is worth considering. Filed as
`cloister-tm-handoff-order` for design discussion.

**Answered 2026-12-26** (ADR-0012, amended twice that day). What a reader sees
of the bead is written last, after the attestation. The bead is staged before
it, because the attestation alone, written first, would stand in a chain that
takes no row back when the bead's store then refused the bead.

## 9. Seam: disclosure endpoint (`GET /interlace/peers/{fp}`)

> **STATUS UPDATE 2026-05-17**: shipped. `cloister-bdef0c` + its
> prerequisites `cloister-bdcbe7` + `cloister-bd7770` all closed.
> Implementation at [`src/routes/disclosure.ts`](../../src/routes/disclosure.ts).
> The "Not yet implemented … blocked on" paragraph below is preserved
> for audit trail of how the seam was originally specified; the
> table that follows is the live contract (verified by
> `test/routes/disclosure.test.ts`).

> **Status 2026-12-24.** The table below is what ships. The endpoint
> returns the peer's `peer_lease_counters` row, in a `lease_counter`
> record, with its `peer_attestations` and `pending_attestations` rows,
> and answers a peer that has any of the three (§11 row D.1, closed
> 2026-12-24). It signs a page the gate admitted with a lease, with that
> page's receipt (RECEIPTS.md §2.6), and no 404 (§11 row L.21, added
> 2026-12-23); a page it serves with the gate off is unsigned. The header
> carries the master key the gateway verifies certificates under (§11 row
> D.4), which a verifier compares with the one it holds, and each
> row carries the request its `sig_b64` signs, the canonical request bytes
> the lease check verified, so a verifier checks the signature under the
> key the row's cert binds; a row written before 2026-12-24 carries none
> (§11 row D.6, closed 2026-12-24; interlace-spec 0.2.0-draft
> `DISCLOSURE.md`).

Not yet implemented (cloister-bdef0c, blocked on bdcbe7 and bd7770). The
threat model requires the endpoint expose:

| Required behavior | Why |
|---|---|
| Return both `peer_lease_counters[fp]` and `peer_attestations[fp,*]` for the requested fingerprint | A peer-side verifier needs both chains to detect §13.2 silence |
| Return 404 for an unknown peer (no rows in either table) | Distinguishable from "we know nothing" vs "we deny knowing" |
| Sign the response with the cluster's master key OR include enough material that a third-party auditor can verify the chain offline | Spec §11 third-party verification |
| Stream the tail when the row count is high, with a cursor that's tamper-evident (signed) | Avoid paginated-tail oracles |

The threat surface this opens:

| # | Adversary capability | Defensive invariant | Status |
|---|---|---|---|
| 9.1 | Read another peer's chain by enumerating fingerprints | The endpoint MUST scope strictly by fp; ADR-0007 amendment 3 specifically renames `prev_self_hash → prev_self_ref` to make per-peer scoping safe. | Held: §11 row D.2 |
| 9.2 | Selective oracle — request multiple fingerprints, learn the existence of a third-party relationship | Return shapes must be identical for "absent" and "present-but-rejected" responses (constant-time error path) | Held: §11 row D.3 |
| 9.3 | Divergence-detection bypass — peer claims a different chain head; cloister can lie | The disclosure response is signed; a third-party auditor with both peers' versions plus the cluster master pubkey can independently verify which is canonical | Held: each page carries its receipt (§11 row L.21), the peer's counter row (D.1) and each row's signed request (D.6) |
| 9.4 | Paginated-tail oracle — attacker requests `?from_seq=N` and learns whether the chain has reached N | A cursor is the `seq` a page starts at, sealed for the peer whose page gave it; cloister refuses any other | Held: §11 row D.5 |
| 9.4.b | **Cross-peer timing oracle** — attacker times multiple 404 responses (auth-fail / bad-cursor / unknown-peer) and distinguishes them by the wall-clock cost of the DO read. Originally the no-peer path early-returned (~0.03 ms), the peer-exists-but-rejected path returned only after fetching the full chain (~0.53 ms) — a 17× signal. | **CLOSED 2026-05-10** — `cloister-1c42ae`. Every 404 path runs the same constant-cost existence probe (`TrustStore.peerHasChain`, `SELECT 1 ... LIMIT 1` on both `peer_attestations` and `pending_attestations`), and rows themselves are fetched ONLY on the happy path. Post-fix bench (`docs/perf/2026-05-10-disclosure-endpoint.md`): no-peer-404 = 0.345 ms, bad-cursor-404 = 0.285 ms, delta = 0.060 ms (~17% of mean, well inside workerd's 1ms `performance.now()` quantization floor). The pre-fix path (`listAttestationsForPeer` returning row-count-proportional bytes) is the row-count-marshaling oracle this fix retires; using the existence probe makes the DO RPC return a single boolean of constant marshaling cost regardless of chain length. | **CLOSED** — `cloister-1c42ae`; held by `test/trust-store.test.ts` (`returns the same boolean shape regardless of chain length (constant-cost contract)`), and measured by a bench no gate runs, `bench:disclosure` (`dev/Taskfile.yml`; `docs/perf/2026-05-10-disclosure-endpoint.md`). |

**Honest disposition.** The endpoint is the load-bearing seam for §13.2's
third-party verifiability. A verifier that holds the master key checks each
record apart from the gateway, and refuses one altered at any step it reads:
`test/spec/interlace-disclosure.test.ts` (`checking a page's attestation record with a key the verifier holds (DISCLOSURE.md §5)`), and
`test/security/disclosure-attestation-smoke.test.ts` (`a third party checks the row bead_create wrote from the peer's page: the page is the gateway's, the row's request is the call the peer signed, and content_hash links BlobStore ↔ BeadStore ↔ disclosure`).
**OPEN**: no test has a gateway leave a row out of its page, which no check of
one record can see (§13.2).

## 10. Seam: compute substrate (workerd today; Firecracker / WASI per ADR-0009)

The verifier crate (`leyline-sign`) compiles to wasm32 and is intended to
run in any host. What changes per substrate:

| Property | workerd | Firecracker | Native (WASI) |
|---|---|---|---|
| Master pubkey storage | env binding | guest-kernel ENV | host-injected env or vault read |
| CA bundle fetcher | service binding to notme (unforgeable) | HTTP (must verify bundle signature) | HTTP or shared FS |
| Web Crypto Ed25519 (request sig step) | provided | needs ring/dalek shim | needs ring/dalek shim |
| DO-style ACID for counter | provided | needs SQLite or equivalent | needs SQLite or equivalent |
| DO singleton-per-cluster guarantee | platform-provided | guest-must-enforce (single VM) | guest-must-enforce |
| Time source | `Date.now()` | guest clock; vulnerable to drift if no NTP | host clock |

**Honest disposition.** ADR-0009 says "the same crypto bytes" port; this
is true for the verifier kernel. But the *trust assumptions* around it
(unforgeable service binding to notme; one-DO-per-cluster; tamper-resistant
env bindings) are workerd-specific. A naive port to Firecracker that
HTTP-fetches the bundle and runs N replicas of the counter store would
break the model in ways the math wouldn't catch. The bundle's signature was
the example: while the gateway did not check it (§5.2), a port that fetched the
bundle over HTTP would have trusted whoever answered. The gateway checks it now,
with the bundle's age and its order (§11 rows C.5, C.12 and C.13), so a port
keeps that much. No check stands in for the one store: each of N replicas would
keep a replay ledger of its own, and a request would be admitted once by each.

This is the least-tested axis of the design and should be revisited
before any non-workerd substrate ships.

## 11. Test contract

Each row maps a defensive invariant to what catches its violation, which its
**Test** cell cites by name:

- a test, by its file's path and, in parentheses, its title as the file writes
  it, or the title of a group of tests: the gate runs it to its end;
- a rail, by the task `task lint` runs;
- a CI job that runs on every pull request, by its name and the task it runs;
- **OPEN**: nothing in the gate tests the invariant, or the part of it the cell
  names. What follows names the work that closes it, or the decision to leave
  it so.

The tables of §13 and §20–§22 cite the same way. `task lint:test-contract`
holds every citation to the tree. It checks that what a row cites runs, not
that it is the right test.

### L. The lease gate, what it admits, and what the gateway publishes

| ID | Invariant | Test |
|---|---|---|
| L.1 | Garbage cert bytes rejected | `test/routes/lease-middleware.test.ts` (`` refuses a certificate not written `Signet <base64url>` ``), `test/wire/signet-verify.test.ts` (`rejects garbage cert bytes`) |
| L.2 | Wrong-master cert rejected | `test/routes/lease-middleware.test.ts` (`rejects cert minted by a different master → ERR_UNAUTHENTICATED`) |
| L.3 | Missing Interlace claims rejected | `test/routes/lease-middleware.test.ts` (`rejects cert missing required Interlace claims (peer_fp/scope/epoch)`) |
| L.4 | Scope mismatch on repo arg rejected | `test/routes/lease-middleware.test.ts` (`rejects scope mismatch — cert grants tool:bead_create:/repos/foo but request hits a different repo → ERR_SCOPE_DENIED (403)`) |
| L.5 | A request that acts on nothing a scope names needs a valid lease alone (SCOPES.md §4.1) | `test/routes/lease-scope.test.ts` (`what the edge admits (SCOPES.md §4)`): each `needs` vector through the edge, a `tools/list` among them |
| L.6 | `*` covers every scope, and only `*` covers `*` | `test/routes/lease-scope.test.ts` (`the scope grammar's vectors (SCOPES.md §7)`): `*` covers `tool:a:b`, and `tool:*:*` does not cover `*` |
| L.7 | A `*` component covers every value at its place, and no prefix of a scope's text is compared | `test/routes/lease-scope.test.ts` (`the scope grammar's vectors (SCOPES.md §7)`): `tool:a:*` covers `tool:a:b` and not `tool:b:x`, and `tool:*:/repos` does not cover `tool:a:/repos/r` |
| L.8 | Epoch mismatch (cert ahead of bundle) | `test/routes/lease-middleware.test.ts` (`rejects cert with epoch ahead of bundle → ERR_EPOCH_MISMATCH (503)`) |
| L.9 | Epoch mismatch (cert too far behind) | `test/routes/lease-middleware.test.ts` (`rejects cert revoked (bundle.epoch > cert.epoch by more than rotation window)`) |
| L.10 | Cert pre-validity rejected | `test/routes/lease-middleware.test.ts` (`rejects request before cert.not_before → ERR_UNAUTHENTICATED`) |
| L.11 | Cert post-validity rejected | `test/routes/lease-middleware.test.ts` (`rejects request after cert.not_after → ERR_UNAUTHENTICATED`) |
| L.12 | Bundle missing active key rejected | `test/routes/lease-middleware.test.ts` (`rejects when bundle has empty active key → ERR_CA_UNAVAILABLE (503)`) |
| L.13 | Body tamper rejected via canonical bytes | `test/routes/lease-middleware.test.ts` (`rejects when canonical bytes don't match (different body) → ERR_BAD_REQUEST_SIG`) |
| L.14 | Timestamp tamper rejected via canonical bytes | `test/routes/lease-middleware.test.ts` (`rejects when timestamp header doesn't match the signed canonical → ERR_BAD_REQUEST_SIG`) |
| L.15 | A name that holds `:` is one component: its `:` is written `%3A` | `test/routes/lease-scope.test.ts` (`the scope grammar's vectors (SCOPES.md §7)`): `tool:a:*` does not cover `tool:a%3Ab:x`, and `a:b` is spelled `a%3Ab` |
| L.16 | Counter row written on happy path | `test/routes/lease-middleware.test.ts` (`happy path writes a lease counter row to TrustStore`) |
| L.17 | Body verified as the bytes sent | `test/routes/lease-middleware.test.ts` (`verifies a body that is not UTF-8 over its bytes as they arrived`, `refuses the byte 0xFF under a signature over EF BF BD, the bytes its decoded text writes`, `refuses a body that starts with a byte order mark under a signature over the body without it`) |
| L.18 | A body is held once the gate admits its certificate, and no more of it than its route's bound: the MCP edge's 4 MiB, the token endpoint's 100 KiB, the registry's `maxBlobBytes`, 16 MiB for a manifest, and nothing of a request that ends an upload. What a refused caller still sends is read past and not held, so that it reads why (ADR-0053, amended 2026-12-22, 2026-12-25 and 2026-12-28; ADR-0029, amended 2026-12-25) | `test/routes/lease-middleware.test.ts` (`refuses a certificate before it reads any of the body`, `refuses a body one byte past the route's bound, and hands on one of the bound`), `test/routes/lease-gate.test.ts` (`gateAndVerify reads past what a refused request still sends`), `test/wire/bounded-body.test.ts` (`refuses a Content-Length that declares more than the bound before reading a byte`, `counts the bytes that arrive, whatever a Content-Length declares`, `stops reading a body that never ends once more than the bound has arrived, and leaves the rest unread`, `reads what a bound left of one`), `test/mcp-auth.test.ts` (`refuses a body one byte past the bound as the MCP TypeScript SDK does, and reads one of the bound`), `test/routes/well-known-identity.test.ts` (`refuses a form one byte past the bound as invalid_request, and reads one of the bound`), `test/routes/oci-registry-push.test.ts` (`refuses a push over the cap from a caller whose certificate it admits, on every push verb`, `a manifest holds at most 16 MiB, whatever a blob may`), `gen/test/emit-workerd-code.test.mjs` (`a request's body is held once the gate admits its certificate, up to its route's bound, and a caller refused before that reads why, however much it sends (ADR-0053, amended 2026-12-28)`) |
| L.19 | A certificate whose scope the grammar does not read is refused as unauthenticated, naming the rule it breaks, whatever the request needs | `test/routes/lease-middleware.test.ts` (`refuses a cert whose scope the grammar does not read as ERR_UNAUTHENTICATED, naming the rule it breaks`), `test/routes/lease-scope.test.ts` (`refuses a certificate whose scope the grammar does not read as unauthenticated, naming the rule it breaks`) |
| L.20 | A call through the vault needs `vault:proxy:<service>`: a lease for another service is refused, and the upstream is not called | `test/routes/vault-proxy-lease-gate.test.ts` (`a lease for another service is refused 401, and the upstream is not called`) |
| L.21 | A 2xx answer a lease admitted carries its receipt, over its status, its bytes and the request the lease signed (RECEIPTS.md §2.1, §2.6), on `/mcp`, the disclosure endpoint, each request of a push to the registry and the token endpoint; a refusal, a 404, and an answer the gate let through with no lease carry none (`receiptedAnswer`, ADR-0007, amended 2026-12-23) | `test/routes/receipt-emitter.test.ts` (`receiptedAnswer — the receipt a lease-gated answer carries`), `test/routes/disclosure.test.ts` (`DisclosureRoute — receipts (RECEIPTS.md §2.6)`), `test/routes/oci-registry-push.test.ts` (`OciRegistryRoute — a lease-gated write's answer carries its receipt`), `test/routes/well-known-identity.test.ts` (`WellKnownIdentityBridgeRoute — a token answer carries its receipt (RECEIPTS.md §2.6)`), `test/spec/interlace-receipts.test.ts` (`integration: receipt emission on POST /mcp`) |
| L.22 | A receipt's `timestamp_ms` is when the gateway signs it, and a verifier holds it no earlier than the request's `ts` less `MAX_CLOCK_SKEW_MS` and, as a peer, no later than its clock as the answer arrives plus the bound; the auditor's check makes §2.2.2's steps 4 and 12 from the claimed request (RECEIPTS.md §2.1, §2.2, amended 2026-12-23) | `test/routes/receipt-emitter.test.ts` (`writes the clock as it signs into timestamp_ms: the time A signs (RECEIPTS.md §2.1)`), `test/wire/receipt-verify.test.ts` (`verifyReceiptPLive step 12: when A signed`, `verifyReceiptVArchival (§2.2.2 audit)`), `test/spec/interlace-receipts.test.ts` (`a slow answer carries the time it was signed, which P verifies (RECEIPTS.md §2.1, §2.2.1 step 12)`) |
| L.23 | A commitment holds the eight keys RECEIPTS.md §2.1 requires and its optional keys alone: an `origins_hash` of 32 bytes, and a `delegation` of UTF-8 text that is not empty. A verifier refuses any other key, and either optional key in another form. Each of its integers is at most 2^53 − 1, and a verifier refuses a larger one, which a reader of binary64 numbers may round | `test/wire/receipts.test.ts` (`delegation is optional, read as §2.1 defines it`, `an integer past 2^53 - 1 is refused, whichever field holds it (RECEIPTS.md §2.1)`), `test/wire/receipt-verify.test.ts` (`verifies a receipt that names a delegation`) |
| L.24 | A gateway notme signs for gets a receipt for each answer the gate admitted, one whose content has origins included: notme's signer admits `origins_hash` | **OPEN**: asked of notme (`cloister-ca2582`) |
| L.25 | A certificate whose validity window, `not_after − not_before`, spans more than the gateway's declared maximum (`[gateway.policy].maxCertLifetimeSeconds`) is refused as unauthenticated, naming both numbers, on every lease-gated route the gateway builds (ADR-0007, amended 2026-12-23) | `test/routes/lease-middleware.test.ts` (`verifyAndUpsertLease — the declared maximum lifetime`), `test/routes/lease-policy.test.ts` (`every lease-gated route applies the declared maximum certificate lifetime`) |
| L.26 | A token from `/oauth/token` lives for the declared maximum and ends no later than the certificate that asked for it (`exp` the earlier of now plus the maximum and `not_after + 1`), read from the clock reading its lease was checked at | `test/routes/well-known-identity.test.ts` (`the token's life`) |
| L.27 | A declaration whose policy the lease check cannot apply is refused where every declaration is checked: a `minAlgorithm` other than `"ed25519"`, and `requireInterlock = true`; `cloister cluster generate` writes none | `test/manifest/declaration.test.ts` (`refuses a policy the lease check cannot apply`), `cli/test/cluster/emit-gateway.test.mjs` (`a policy the lease check cannot apply is refused, and nothing is written`) |
| L.28 | A receipt commits to the length its answer is sent with: the gateway writes `content-length` as the count of the bytes it signs, over any a route wrote, and none on a 204 (RFC 9110 §8.6), so a peer that asks for the identity coding verifies it over the status, headers and body it receives, and an answer coded after the gateway signs is refused (RECEIPTS.md §2.1, §2.2.1, amended 2026-12-23) | `test/routes/receipt-emitter.test.ts` (`the length the answer is sent with (RECEIPTS.md §2.1, amended 2026-12-23)`), `cli/test/harness/receipt-wire.test.mjs` (`a receipt the gateway makes verifies over the answer a peer of a run's wrangler dev receives, when the peer asks for the identity coding (RECEIPTS.md §2.1, §2.2.1, amended 2026-12-23)`) |
| L.29 | A receipt the gateway signs with `RECEIPT_SIGNING_KEY` names an epoch at which that key is recorded in TrustStore's `actor_ca_bundle` table, which the discovery index and `GET /interlace/ca-bundle[/<epoch>]` serve (RECEIPTS.md §2.2.1 steps 7-8, §2.3). The gateway records the key before it signs, and an epoch is recorded once, with one key: the writer refuses another key at a recorded epoch, an epoch whose row carries a compromise notice, and an epoch older than the newest recorded, leaving the table as it was, and a key refused, or one the trust store does not record, signs nothing. A new epoch is active from when it is recorded and retires the one before it (ADR-0007, amended 2026-12-24) | `test/storage/actor-ca-bundle.test.ts` (`recordEpochKey`, `TrustStore.recordReceiptKey`), `test/routes/receipt-emitter.test.ts` (`records the key it signs with at the receipt's epoch before it signs, so the CA bundle serves the key a verifier finds by that epoch (RECEIPTS.md §2.2.1 step 8)`, `signs nothing with a key at an epoch recorded with another key: the answer goes whole and unsigned, the refusal logged by the binding's name`, `signs nothing when its key cannot be recorded: the answer goes whole and unsigned, the failure logged under the route's name`), `test/routes/ca-bundle.test.ts` (`GET /interlace/ca-bundle lists every recorded epoch, newest first, the one before retired when the newer was recorded`, `GET /interlace/ca-bundle/<known-epoch> returns the key recorded at it`), `test/routes/well-known.test.ts` (`indexes the epochs the gateway records its receipt keys at: the newest as current_epoch, the one before retired (RECEIPTS.md §2.2.1 step 7, §2.3)`) |
| L.30 | The discovery index and the identity bridge publish one actor: its fingerprint, and the Ed25519 key whose SHA-256 that is, read from the declared binding as 32 bytes and written in each page's own form. Settings that name no one actor publish nothing: a fingerprint that is not `sha256:` and 64 lowercase hex digits, a text that is no Ed25519 key, or a key the fingerprint does not name gets a 503 on every page, logged by the setting's name with no key's text, and the token endpoint asks no gate and signs nothing. A declaration that gives such a fingerprint, or an algorithm other than `"ed25519"`, is refused where every declaration is checked. The JWKS serves the key of a signer bound as `NOTME_JWT` only when it is an Ed25519 key (ADR-0007, amended 2026-12-24) | `test/routes/published-actor.test.ts` (`declaredActor`), `test/routes/well-known.test.ts` (`WellKnownInterlaceRoute.handle with settings that name no actor`), `test/routes/well-known-identity.test.ts` (`WellKnownIdentityBridgeRoute — settings that name no actor`, `JWKS publishes the key that SIGNS, not a copy of it`), `test/manifest/declaration.test.ts` (`refuses an actor the gateway cannot publish`), `cli/test/cluster/emit-gateway.test.mjs` (`an actor the gateway cannot publish is refused, and nothing is written`) |
| L.31 | A receipt names the actor the gateway publishes, by the fingerprint the declaration gives, or `INTERLACE_ACTOR_FP` where it gives none, whichever key signs it, and the key that signs it where the gateway names no actor. A fingerprint set in another form signs nothing, and the log names the setting and not its value. A signer the gateway asks (`NOTME_RECEIPTS`) that states another actor signs nothing, and no other key signs in its place. A receipt a signer refuses because its epoch moved is made once more, and what the signer then states is held as it was the first time: to the actor the gateway publishes, or in a run to the run's authority (RECEIPTS.md §2.1, §2.2.1 step 6; ADR-0007, amended 2026-12-24) | `test/routes/published-receipts.test.ts` (`a peer verifies a route's receipt with the actor, epoch and key the gateway publishes`), `test/routes/receipt-emitter.test.ts` (`the actor a receipt names`, `a receipt refused because the signer's epoch moved`), `test/wire/receipt-delegated-signer.test.ts` (`epochMoved — the one refusal the signer's facts, read again, can answer`), `test/spec/interlace-receipts.test.ts` (`names the actor INTERLACE_ACTOR_FP names, and the key that signs it when it is unset, empty or null (ADR-0090 §5)`) |
| L.32 | Each page the gateway lets a cache keep (the discovery index, the identity bridge's documents, the epochs of its receipt keys, the MCP registry's listing) carries an `ETag` that is the SHA-256 of its bytes, and a 304 answers a request that names that tag alone. So a reader whose copy lacks an epoch's compromise notice (RECEIPTS.md §2.7) is sent the page, once its copy's age is past: five minutes, one for the epochs. No other answer the gateway writes tells a cache to keep it (ADR-0007, amended 2026-12-24) | `test/routes/published-page.test.ts` (`each answer the gateway lets a cache keep`), `test/routes/well-known.test.ts` (`answers a reader whose copy lacks a notice of an epoch's compromise with the page, not a 304 (RECEIPTS.md §2.7)`), `lint/test/cached-answers.test.mjs` (`the tree passes: each ETag the gateway writes is its content's digest, and what a cache may keep is a page`) |
| L.33 | The discovery index, the list of the gateway's epochs and an epoch's own entry are written from the epochs TrustStore records. A read of them that fails, whatever stops it, is answered 503, `epochs_unavailable`, not to be cached, with what the read threw in the log. So an index or a list that names no epoch, and a 404 for one, say what the store records (RECEIPTS.md §2.3; ADR-0007, amended 2026-12-24) | `test/routes/well-known.test.ts` (`answers 503, and no index without its epochs, when %s, and logs why`), `test/routes/ca-bundle.test.ts` (`answers 503 when the epochs cannot be read, the list and an epoch alike, and logs why: neither says there is none`), `test/routes/published-actor.test.ts` (`unpublished`) |
| L.34 | What has arrived of an upload is held in the blob store, under the name of the upload and of the repository it was opened for: a request the gate admits for another repository finds none of it. One request writes an upload at a time, and its bytes count once all of them are in: one that stops partway leaves the upload as it was, a request that begins while another is under way takes the upload from it, and one that would pass the cap is refused before any of it is stored. A commit makes the upload a blob whole, in one step, under a digest its bytes have, or stores nothing (ADR-0003, amended 2026-12-25) | `test/storage/blob-uploads.test.ts` (`is one repository's: another's request finds no such upload, and ends none`, `a request that stops partway leaves the upload as it was, and the same one made again completes it`, `a request that begins while another is under way takes the upload, and the other's rest is refused`, `a request that would pass the cap is refused by its first part, and none of it is stored`, `whose digest names other bytes stores nothing, and the upload can be committed under the right one`), `test/blob-store.test.ts` (`a commit whose chunk %i is refused fails and leaves none, and the same one again writes them all`) |
| L.35 | An upload ends with its bytes: once its push is recorded, or by the blob store's alarm once a day has passed since a request last wrote to it. A start of the store that finds an upload sets the alarm for it (ADR-0003, amended 2026-12-25) | `test/storage/blob-store-alarm.test.ts` (`removes an upload nothing has written to for a day, with its bytes, and says so`, `logs a removal that fails and runs again, however many have failed, until one ends the upload`, `is set by a start that finds an upload and no alarm, or one set for later, and by none that finds one set for sooner`), `test/security/cross-do-recovery.test.ts` (`a blob's push that fails at $write is completed by the same finalize, sent again`) |
| L.36 | How much a peer that may push keeps in the blob store is bounded. One upload is held to the registry's cap, and one left unfinished to a day; how many a peer opens and commits is held to nothing | **OPEN**: a bound on what one peer keeps, and the test of it (`cloister-ca2582`) |
| L.37 | The registry takes a manifest once its repository holds each content the manifest names, as the blob or the manifest that its field and its descriptor's media type say it is. It asks the repository's own rows, once the gate has admitted the push: the refusal of a content another repository holds is the refusal of one none does, byte for byte, and nothing is written for it. A manifest the registry takes gets its own row and none for what it mentions, so what a repository could not read it still cannot. The trust store, which answers every lease check too, is asked about at most 1,000 contents in a call (ADR-0029, amended 2026-12-25) | `test/routes/oci-registry-push.test.ts` (`refuses an image's manifest until the repository holds its config and each layer, naming each it lacks, and stores nothing`, `asks for an index's manifests as manifests: a blob of the same bytes is none, and a manifest is no layer`, `asks the trust store about ${NAMED_PER_CALL} at a time, and reads each part's answer`, `a manifest pushed without a lease is told nothing of what its repository holds`), `test/routes/oci-cross-tenant-isolation.test.ts` (`a manifest that names another repository's content is refused as one that names what no repository holds`, `a manifest the registry takes gives its repository none of the contents it mentions`) |
| L.38 | How much of an upload has arrived is told, and an upload is ended, by a request the gate admits as a push to the repository it was opened for, and by no other: with no lease each is refused before a store is asked, and through another repository each gets the answer an upload that never was gets. A body that says where in the upload it goes (`Content-Range`) goes there or nowhere: the store compares the two in the step that would write it, before the request has the upload, so a refused one takes it from no other. An upload that ends while a request is writing to it ends for that request too (ADR-0029, amended 2026-12-25) | `test/routes/oci-registry-push.test.ts` (`%s of an upload without auth headers -> 401 DENIED, and no store is asked`, `%s is refused with another repository's lease, and answered %i with its own`, `session is scoped to its repo (different repo on PUT -> 404)`, `a chunk that says which bytes of its upload it is follows the ones before it, or is refused and told where the next one begins`, `an upload its client ends while a request is sending its parts is no more: that request finds none, and leaves nothing`), `test/storage/blob-uploads.test.ts` (`one that says it begins anywhere else is refused, told where that is, and takes nothing`) |
| L.39 | `/mcp` serves a web page whose origin `ALLOWED_ORIGINS` names, and no other. A request that carries another `Origin` is answered 403 before its body is read, whatever its method and whether the lease gate is off or on, under no header by which a browser lets the page read the answer, and the log names the origin. An entry names the one origin it is, written as a browser writes one, or with `*` for its port each port of its scheme and host. `*` alone names every page, and an empty setting none. An entry that is none of these names nothing, and the refusal's log line lists it. A named page's answers are a program's with the headers its browser reads, which the receipt covers, and its preflight is answered (ADR-0015, amended 2026-12-26) | `test/routes/web-page.test.ts` (`$setting names the pages of its origins and no other`, `%j names none`, `%s is no origin as a browser writes one, so it names none, and the refusal says so`, `is refused by %s when the operator does not name the page, whether the lease gate is off or on`, `is refused before its message is read, whatever it holds`, `is refused with the entries of the setting that are no origin in the log`, `is answered as a program's is when the operator names the page, and its browser is told the page may read it: $what`, `carries a receipt over what its browser is told, which the page may read, when the operator names the page`, `which it may, with each header it asks to send, when the operator names the page`) |
| L.40 | A lease gate that is off, which it is in dev mode with no authority alone, admits a program, and a web page the operator names. Another page's request is refused as one with no lease, and the refusal's event names the page, so of a route of any kind the page gets what is served with no lease and nothing a lease is asked for. A gate that enforces reads no `Origin`: the lease decides (ADR-0053, amended 2026-12-26) | `test/routes/lease-gate.test.ts` (`dev opt-out (no authority): a web page passes where the operator names its origin, and is refused as a caller with no lease where not`, `an enforcing gate asks for a lease alone, whatever page asked`, `a refusal of a web page names the page`), `test/routes/web-page.test.ts` (`gets what is served with no lease, and nothing a lease is asked for, whatever the kind of route`, `gets what a program does when the operator names the page`) |
| L.41 | The gateway answers to its names: an IP address, `localhost`, the name its host has on its placement's network (`CLOISTER_NAMES`) and each host its operator names (`ALLOWED_HOSTS`). A request for another host, but for a tenant's (row D.7), or one whose URL cannot be read or whose `Host` says more than a host and a port (`requestedHost`), gets the gateway's one 404, at every path and by every method, whatever the lease gate's posture, before a route sees it or its body is read. The log names the host. An entry of either setting is one host, written as a URL parser writes it, with no port. An entry that is no such host names nothing, and the refusal's log line lists it. `*` alone in `ALLOWED_HOSTS` names every host. Each placement gives the gateway the name by which a connection declared into it is dialled, and no `wrangler.toml` here gives `wrangler dev` another host to write into a request (ADR-0002, amended 2026-12-26 and 2027-01-01) | `test/routes/gateway-names.test.ts` (`the names a gateway answers to`, `a request for a host that is none of the gateway's names`), `gen/test/emit-workerd-code.test.mjs` (`the gateway answers to its names alone, in every form of Host workerd hands on, and logs each it refuses (ADR-0002, amended 2026-12-26 and 2027-01-01)`), `cli/test/cluster/hosts.test.mjs` (`each placement that starts the gateway's host gives it the name a connection declared into it is dialled by (ADR-0075 §18)`), `lint/test/server-addresses.test.mjs` (`no tracked wrangler.toml gives wrangler dev a host to write into a request, so a Worker under it reads the host each request names (ADR-0002, amended 2026-12-26)`). `cloister-ca2582` |
| L.42 | What a request's body says is read once its sender's signature over it verifies. So a caller the gate refuses is told the same whatever its message holds, and a message its route does not take, or whose need the lease does not cover, spends no nonce and is counted as no call (ADR-0053, amended 2026-12-28) | `test/routes/lease-middleware.test.ts` (`asks the route what a body says once the caller's signature over it verifies`, `a request its route answers, or whose need its scope does not cover, spends no nonce and moves no counter`), `test/mcp-auth.test.ts` (`%s: refused by what it is to its sender, which is counted as no call, and as any other to a caller with no lease`), `test/contracts.test.ts` (`answers a method it does not serve as one it serves, and a client the gate refuses the same whatever it asks`), `test/routes/well-known-identity.test.ts` (`answers what a form asks only to a caller whose lease signs it`, `a request must name exactly one scope, and one that does not is counted as no call`) |
| L.43 | A secret the gateway's code reads by a name of its own (`SECRET_BINDINGS`, `src/core-env.ts`: the key it signs receipts with, and the caller token the vault sends the key helper) comes from a deployment's store of secrets, and is written in no configuration file. `cloister cluster generate` refuses an env row of the gateway's host that writes one as a literal. `wrangler.toml`'s `[vars]` has no entry of its name, which a deploy would put in the secret's place (ADR-0090 §5, amended 2026-12-29) | `cli/test/cluster/gateway-config.test.mjs` (`a secret the code reads by name is refused as a literal, and taken as a secret (§5, amended 2026-12-29)`), `lint/test/binding-parity.test.mjs` (`a secret is a text of the workerd path's, and no entry of wrangler.toml's: a deploy replaces the secret with the entry of its name`, `the shipped tree has binding parity`) |
| L.44 | A client that leaves ends nothing another client waits for. A backend's listing of its upstream's tools, and a session with that upstream, are asked for once for the requests that need them at the time, and the runtime is handed the ask to see through, so what ends with a client is what its request asked for it alone. No request waits for one longer than 30 seconds after it began: an upstream that does not answer is left out of a listing, and keeps no other's tools from it (ADR-0006, amended 2026-12-31) | On the workerd this repository pins, `gen/test/emit-workerd-code.test.mjs` (`a client that leaves while an MCP server is asked what every client needs keeps no other client waiting (ADR-0006, amended 2026-12-31)`); `test/manifest/shared-ask.test.ts` (`an ask several requests need`), `test/manifest/mcp-proxy-dynamic.test.ts` (`the runtime is to see through what a client's request asks for every client, a listing and a session, and not its call of a tool`, `an upstream that does not answer is given up on after 30 seconds: a listing goes out without its tools, and a call is told that it opened no session`), `test/contracts.test.ts` (`gives each backend the request's own waitUntil, for a listing and for a call, to see through what other clients wait for`), `lint/test/kept-promises.test.mjs` (`the tree passes: the gateway's Worker keeps a promise between requests in SharedAsk alone`) |
| L.45 | What an upstream lists is read to its last page, or not taken. Each page is asked for by the cursor the one before it gave, in the way the first was: on the same revision, in the session held, and for whoever the listing is made for. A page that cannot be had fails the listing, and so do pages that do not end: a cursor that comes twice, and pages still coming 30 seconds after the listing began, when nobody waits for it any more (L.44). The tools listed before then stay, and the log says why (ADR-0006, amended 2026-12-31) | `test/manifest/mcp-proxy-dynamic.test.ts` (`asks for each page by the cursor the one before it gave, on either revision, and lists the tools of all`, `a page whose nextCursor is absent, null or empty is the last`, `a page that cannot be had fails the listing: the tools listed before stay, and the next listing begins at the first page`, `a cursor the upstream gives twice in a listing ends it as one with no end`, `an upstream whose pages do not end is asked for none that nobody waits for`, `asks for each page on the revision the listing began on, whatever a call finds out meanwhile`, `asks for each page in the session held, and again in another where the upstream has let that one go`), `test/manifest/vaulted-upstream.test.ts` (`asks for each page of a listing for whom the listing is made`) |

### C. The certificate chain

| ID | Invariant | Test |
|---|---|---|
| C.1 | Bundle TTL = 4 min cache | `test/storage/ca-bundle-cache.test.ts` (`returns cached bundle inside refresh window without re-fetching`) |
| C.2 | Reject cert.epoch > bundle.epoch | `test/storage/ca-bundle-cache.test.ts` (`rejects cert.epoch > bundle.epoch (cert claims newer than reality)`) |
| C.3 | notme down ≤ TTL accepts cached | `test/storage/ca-bundle-cache.test.ts` (`returns cached bundle inside refresh window without re-fetching`, `respects custom refresh window`) |
| C.4 | notme down > TTL fails closed | `test/storage/ca-bundle-cache.test.ts` (`throws CaUnavailableError when fetcher returns null and cache is stale`) |
| C.5 | **CLOSED** — Bundle signature verified | `cloister-c614ae` (closed). `test/storage/bundle-canonical.test.ts` (`refuses a bundle whose signed fields changed after the root signed it`, `refuses a changed signature, and one that is not 64 bytes`), `test/storage/ca-bundle-cache.test.ts` (`refuses a bundle changed after it was signed`) |
| C.6 | **CLOSED** — Critical unknown extension rejected | `cloister-c71977` (closed). `test/wire/signet-verify.test.ts` (`rejects cert with critical unknown extension (RFC 5280 §4.2 / cloister-c71977)`, `accepts cert with non-critical unknown extension (RFC 5280 says MAY ignore)`), and ley-line-open's own tests of the verifier (`rejects_critical_unknown_extension`, `ley-line-open:rs/ll-open/sign/src/cert_chain.rs`) |
| C.7 | Truncated cert DER rejected | `test/wire/signet-verify.test.ts` (`rejects truncated cert (valid DER prefix, payload cut off)`, `refuses a certificate changed at any bit, cut short at any length, or with a byte after it`), and ley-line-open's own `truncated_cert_rejects` |
| C.8 | Wrong master pubkey rejects | `test/wire/signet-verify.test.ts` (`rejects cert when master pubkey doesn't match the issuer`, `rejects cert minted by a different master against the canonical master`), and ley-line-open's own `wrong_master_pubkey_rejects` |
| C.9 | Non-Ed25519 sig algorithm rejected: a certificate's outer algorithm is Ed25519's, with no parameters, in the bytes RFC 8410 gives it | `test/wire/certificate.test.ts` (`refuses a certificate with any bit changed outside its two parts, and reads one inside them as that part`) |
| C.10 | Non-Ed25519 SPKI rejected | `test/wire/signet-verify.test.ts` (`refuses a certificate its authority signed whose own key is said to be another kind than Ed25519`) |
| C.11 | **CLOSED** — A certificate is admitted in the encoding its authority signed, and in no other: the authority's signature is checked over the signed part as it stands, and every byte outside the signed part and the signature is the one DER gives it (ADR-0007, amended 2026-12-26) | Closed 2026-12-26. `test/wire/signet-verify.test.ts` (`takes a certificate only as its authority wrote it: no other encoding of LLO's golden certificate`, `refuses a certificate changed at any bit, cut short at any length, or with a byte after it`), `test/routes/lease-middleware.test.ts` (`refuses a request whose certificate is not written as its authority signed it, and counts none`), `test/spec/interlace-replay.test.ts` (`a certificate's bytes (REPLAY.md §3)`) |
| C.12 | A bundle issued more than `BUNDLE_MAX_AGE_MS` before the gateway's clock, or more than `MAX_CLOCK_SKEW_MS` after it, is refused, fetched or held (ADR-0007, amended 2026-12-23) | `test/storage/ca-bundle-cache.test.ts` (`getCABundle — a bundle's age`) |
| C.13 | A bundle with a lower seqno than the newest the gateway has accepted from its root is not served: the newer is, while it is current (ADR-0007, amended 2026-12-23) | `test/storage/accepted-ca-bundles.test.ts` (`TrustStore.admitAuthorityBundle`), `test/storage/ca-bundle-cache.test.ts` (`getCABundle — a bundle older than one accepted`), `test/routes/lease-gate.test.ts` (`serves the newer bundle the cluster accepted when notme serves an older one`) |
| C.14 | A bundle, fetched or held, is taken when its active key is the root the gateway pins, compared as 32 bytes, and its signature verifies under that key; one whose active key is another is refused, whoever signed it (ADR-0007, amended 2026-12-24) | `test/storage/bundle-canonical.test.ts` (`bundleRootProblem`), `test/storage/ca-bundle-cache.test.ts` (`getCABundle — the pinned root's bundle`) |
| C.15 | An empty `prevKeyId` is an absent one: the epoch before is not current, and no certificate verifies under a previous key (ADR-0007, amended 2026-12-24) | `test/storage/ca-bundle-cache.test.ts` (`isCertEpochCurrent`), `test/routes/lease-middleware.test.ts` (`takes no previous key and no previous epoch from a bundle whose prevKeyId is empty`) |
| C.16 | A pinned root that writes no Ed25519 public key is refused before a bundle is fetched, by the setting's name and not its value; one written in base64url is the same root, and a disclosure header writes it in base64 (ADR-0007, amended 2026-12-24) | `test/storage/ca-bundle-source.test.ts` (`resolveCABundle — the pinned root`), `test/routes/lease-gate.test.ts` (`a pinned root that is no Ed25519 public key fails closed for want of a CA bundle, recorded by the setting's name and not its value`), `test/routes/disclosure.test.ts` (`the page's header names the pinned root outside dev mode, in base64 however the setting writes it (interlace-spec 0.1.0 §5.1)`) |

### S. The verifier's wasm wrapper

| ID | Invariant | Test |
|---|---|---|
| S.1 | The wasm module the gateway imports loads, and reads a certificate | `test/wire/signet-verify.test.ts` (`happy path: minimal cert (no Interlace extensions) returns claims with undefined optionals`) |
| S.2 | What is copied into the wasm's memory and out of it is exact: LLO's check of the signature passes over the certificate's bytes, and each claim is the one it was minted with | `test/wire/signet-verify.test.ts` (`happy path: full cert with all Interlace extensions returns expected claims`) |
| S.3 | A call leaves the wasm's memory no larger than it found it, however many there are | `test/wire/signet-verify.test.ts` (`a call leaves the wasm's memory no larger than it found it, whether the certificate is taken or refused`) |
| S.4 | A certificate another key signed is refused | `test/wire/signet-verify.test.ts` (`rejects cert when master pubkey doesn't match the issuer`, `rejects cert minted by a different master against the canonical master`) |
| S.5 | Master pubkey wrong length rejected (TS-side guard) | `test/wire/signet-verify.test.ts` (`rejects master pubkey of wrong length (TS-side guard, never reaches wasm)`) |
| S.6 | A certificate whose claims are longer than the wasm is given room for is refused | `test/wire/signet-verify.test.ts` (`refuses a certificate whose claims are longer than the wasm is given room for, and takes the longest that fits`) |
| S.7 | Tampered cert (single byte flipped in sig region) rejected | `test/wire/signet-verify.test.ts` (`rejects tampered cert (single byte flipped in signature region)`) |
| S.8 | Garbage / truncated / empty cert DER rejected | `test/wire/signet-verify.test.ts` (`rejects garbage cert bytes`, `rejects truncated cert (valid DER prefix, payload cut off)`, `rejects empty cert`) |

### T. TrustStore

| ID | Invariant | Test |
|---|---|---|
| T.1 | **CLOSED** — Server clock skew bound | `cloister-c7e3e3` (closed). `test/routes/lease-middleware.test.ts` (`verifyAndUpsertLease — clock-skew bound`) |
| T.2 | **CLOSED** — TrustStore has no public HTTP entry | `test/trust-store.test.ts` (`answers 405 to every method: its state is reached through the binding's methods alone`) |
| T.3 | **CLOSED** — Counter monotonicity (seq must strictly increase) | `cloister-c75da6` (closed). `test/storage/peer-lease-counters.test.ts` (`assertChainStep — defensive chain-integrity check`) |
| T.4 | **CLOSED** — Hash-chain integrity (server-side validation) | `cloister-c75da6` (closed). `test/storage/peer-lease-counters.test.ts` (`rejects hash-chain skip (correct seq, wrong hash)`, `rejects when any input changes the expected hash (cert_fp tampering)`) |
| T.5 | nextChainHash deterministic | `test/storage/peer-lease-counters.test.ts` (`is deterministic for the same inputs`) |
| T.6 | nextChainHash collision-free under input perturbation | `test/storage/peer-lease-counters.test.ts` (`changes when any input changes`) |
| T.7 | Genesis from ZERO_HASH on first observation | `test/storage/peer-lease-counters.test.ts` (`creates a counter on first call (genesis from ZERO_HASH)`) |
| T.8 | seq increments on each call | `test/storage/peer-lease-counters.test.ts` (`increments seq on each call`) |
| T.9 | Per-peer isolation | `test/storage/peer-lease-counters.test.ts` (`isolates counter per peer`) |
| T.10 | **CLOSED** — Concurrent same-peer upserts don't fork the chain | `cloister-c66fea` (closed). `blockConcurrencyWhile` wraps the read-then-write in `TrustStore.verifyLeaseAndAdvanceChain`, the counter's one writer. `test/trust-store.test.ts` (`concurrent calls for one peer advance one chain: seq 1..N, each step folding the one before`). The attestation chain's rule is row H.7's |

### M. Replay defense

| ID | Invariant | Test |
|---|---|---|
| M.1 | **CLOSED** — Same envelope replayed within cert TTL is rejected | `cloister-c5c846` (closed). `test/routes/lease-middleware.test.ts` (`verifyAndUpsertLease — replay defense`) |
| M.2 | **CLOSED** — Nonce reuse with different ts is rejected: a key signs with a nonce once | `cloister-c5c846` (closed). `test/storage/seen-nonces.test.ts` (`a nonce its key has signed with before returns fresh: false`, `triple-replay: only the first is fresh`) |
| M.3 | **CLOSED** — The ledger forgets a nonce once its retention (M.4) has passed, and none before | `cloister-c5c846` (closed). `test/storage/seen-nonces.test.ts` (`pruneSeenNoncesBefore`), `test/storage/trust-store-alarm.test.ts` (`a run prunes the nonces past their retention and keeps the rest`, `a sweep that fails is logged, and the run lands what is due and sets the alarm`) |
| M.4 | A nonce is kept at least twice the skew bound after a gateway admitted it (`SEEN_NONCES_RETENTION_MS` ≥ 2 × `MAX_CLOCK_SKEW_MS`), whatever a certificate's lifetime | `task lint:timing`, and `lint/test/timing-invariants.test.mjs` (`the real tree holds: the retention is at least twice the skew bound, and the bundle age is notme's as recorded`, `a retention of exactly twice the skew bound holds, and a millisecond less is refused`) |
| M.5 | A request is admitted once per key and nonce, whatever certificate it comes with: a key's other certificates, a renewed one among them, bring it no second admission, and two keys that draw one nonce are two requests. A row recorded before the ledger held the signing key refuses its request by the certificate it names (ADR-0007, amended 2026-12-26) | `test/routes/lease-middleware.test.ts` (`a request sent again under another certificate for its key is ERR_REPLAY`, `the ledger names a request by the key its certificate carries and the nonce it sent, with that certificate's digest`), `test/storage/seen-nonces.test.ts` (`one key and one nonce are one request, whatever certificate it comes with`, `same nonce, different keys -> both fresh (the key is part of what a request is known by)`), `test/trust-store.test.ts` (`a request is known by its key and its nonce: another certificate for the key is a replay, and another key is not`), `test/storage/trust-store-added-columns.test.ts` (`seen_nonces as first made gains the signing key and its index, and a request recorded before them is refused by its certificate`), `test/spec/interlace-replay.test.ts` (`says of each request of the sequence what the vector says, and counts the ones it admits`) |

### D. The disclosure endpoint

| ID | Invariant | Test |
|---|---|---|
| D.1 | **CLOSED** — Missing counter row visible at the endpoint | Closed 2026-12-24. A page carries the peer's `peer_lease_counters` row in a `lease_counter` record after the header, with its attestation rows and its pending ones (COMPLETE / PENDING), and the endpoint answers a peer that has any of the three; a peer with none is answered 404 (§7.6, §9). `test/routes/disclosure.test.ts` (`DisclosureRoute — the peer's lease counter`). `cloister-ca2582` |
| D.2 | **CLOSED** — Per-fp scoping (cannot read another peer's chain) | `cloister-bdef0c` (closed). URLPattern `/interlace/peers/:fp` extracts the param; `test/routes/disclosure.test.ts` (`scopes strictly: PEER's data is not leaked through PEER2's URL`) |
| D.3 | **CLOSED** — Constant-time error path for "absent" vs "rejected" | `cloister-c7a184` (closed). Every error class is answered by `notFound`, which takes no reason: one status, one set of headers and one fixed-length body, interlace-spec 0.1.0 §5.3's, held to its vector by `test/routes/not-found.test.ts` (`is the answer interlace-spec 0.1.0 §5.3 writes, by its vector`). `test/routes/disclosure.test.ts` (`indistinguishability: gate-on auth-fail body == gate-off not-found body`) |
| D.4 | **CLOSED** — Response includes cluster master pubkey for offline verification | `cloister-bdef0c` (closed). JSONL header record carries `master_public_key` (base64-std). `test/routes/disclosure.test.ts` (`returns header + attestation rows for a known peer (JSONL)`, `the page's header names the pinned root outside dev mode, in base64 however the setting writes it (interlace-spec 0.1.0 §5.1)`). A verifier compares it with the master key it holds and takes no key from the page (interlace-spec 0.2.0-draft `DISCLOSURE.md` §5, 2026-12-24) |
| D.5 | **CLOSED** — A cursor is the gateway's own: one it did not give with a page of the same peer's is refused | `cloister-bdef0c` + `cloister-c7a184` (closed); sealed by TrustStore since 2026-12-27 (§13.12). An HMAC-SHA-256 over what the text is, the peer's fingerprint and the `seq` the next page starts at. `test/routes/disclosure.test.ts` (`the second page picks up where the first left off (no overlap, no gap)`, `refuses a cursor the gateway did not give with a page of this peer's`), `test/routes/sealed-text.test.ts` (`opens for no other client, as no other kind, and with nothing changed`, `opens at no other gateway: the key is its own trust store's`). `cloister-ca2582` |
| D.6 | **CLOSED** — A row's signature can be checked from the response | Closed 2026-12-24. Each row carries the request its `sig_b64` signs: the canonical request bytes the lease check verified (`request_b64`) and their SHA-256 (`request_hash`), which BlobStore holds; a row written before carries `null` for both. A verifier checks a record with a master key it holds and takes none from the page (interlace-spec 0.2.0-draft `DISCLOSURE.md` §5). `test/routes/disclosure.test.ts` (`DisclosureRoute — the request each row's signature covers`), `test/security/disclosure-attestation-smoke.test.ts` (`a third party checks the row bead_create wrote from the peer's page: the page is the gateway's, the row's request is the call the peer signed, and content_hash links BlobStore ↔ BeadStore ↔ disclosure`), and the vector, `test/spec/interlace-disclosure.test.ts` (`checking a page's attestation record with a key the verifier holds (DISCLOSURE.md §5)`). `cloister-ca2582` |
| D.7 | A request that reaches no route and no tenant is answered as a disclosure that is refused is, whole: a host or a path no tenant's row matches, a tenant whose binding is not wired, and a path a gateway serves nothing at. A host a tenant's row names is that tenant's at every path, one the gateway in front serves by its own names included, so none of that gateway's answers says which hosts are declared (§13.7.1; ADR-0002, amended 2026-12-25 and 2026-12-26) | `test/routes/not-found.test.ts` (`a request the gateway has nothing for`): by the gateway of every cluster directory here, and each way a tenant's request comes to nothing. `test/integration/multi-tenant-dispatch.test.ts` (`answers alike every request it does not dispatch: for a tenant whose binding is not wired, and for one that is not there (§13.7.1)`), `gen/test/emit-workerd-code.test.mjs` (`a request the gateway has nothing for is answered alike, byte for byte: where no tenant is, and by a tenant's own gateway (ADR-0002, amended 2026-12-25)`, `a tenant's host is its tenant's at every path, the ones the gateway in front serves by its own names among them (ADR-0002, amended 2026-12-26)`), `test/routes/gateway-names.test.ts` (`a request for the host of a tenant's row`). `cloister-ca2582` |
| D.8 | A peer's disclosure path, asked by any method but GET, is answered 405 by the Router, from the declaration alone: it hands the request to no route and reaches no store, so the answer is the same for every peer (§9.2; ADR-0002, amended 2026-12-25) | `test/routes/method-not-allowed.test.ts` (`at %s, is told it is served by %s`), `test/router.test.ts` (`hands no route a request it refuses, and a route each one it takes`). `cloister-ca2582` |
| D.9 | A request relayed to a peer that gives no answer is answered 502, the same for every tenant, for notme and for an `httpProxy`'s upstream, and is logged with its binding and the error's type alone: neither the tenant's name nor anything of the request (§13.7.1, §13.7.6; ADR-0002, amended 2026-12-25) | `test/routes/relay.test.ts` (`to %s is answered 502 when it fails, and the log names the binding and nothing of the request`), `gen/test/emit-workerd-code.test.mjs` (`a relayed request is answered as far as its peer goes, and 502 when the peer gives no answer (ADR-0002, amended 2026-12-25)`). `cloister-ca2582` |
| D.10 | A relayed request goes to the peer its route declares and to no other place: the client's path and query go beneath that peer's URL, for an `httpProxy` beneath the path of its upstream's own, and a redirect is the peer's answer, not followed (§13.7; ADR-0002, amended 2026-12-25) | `test/routes/relay.test.ts` (`to %s goes to that peer alone, whatever its path says`, `to %s follows no redirect: the peer's is the answer`), `test/routes/http-proxy.test.ts` (`of %s for %s is made at %s`), `gen/test/emit-workerd-code.test.mjs` (`a relayed request is answered as far as its peer goes, and 502 when the peer gives no answer (ADR-0002, amended 2026-12-25)`). `cloister-ca2582` |
| D.11 | A relay hands on no field of a connection, either way: `Connection` and each field it names, `Expect`, credentials for a proxy, and the others `connectionFields` lists (`vault/src/relayed-fields.ts`; RFC 9110 §7.6.1) stay on the connection they came on, and every other line goes on. An interim (1xx) response is no answer, and nothing of it returns: its client gets the answer that follows it, and the 502 of D.9 where none does. What a peer says after its answer answers nobody. The one response below 200 that returns opens the WebSocket the client asked for (`returnedResponse`, `vault/src/inject.ts`; ADR-0002, amended 2026-12-26 and 2027-01-01) | `test/routes/relay.test.ts` (`to %s carries every field but the client's connection's own`, `to %s is answered with every field but the peer's connection's own`, `to %s is answered 502 when all the peer gave is an interim response, and nothing of it returns`, `for a WebSocket, to %s, opens one from the client to the peer`, `is answered, whatever its kind of route, with nothing a peer says of its connection, and no interim response`), `vault/src/__tests__/relayed-fields.test.ts` (`connectionFields`), `gen/test/emit-workerd-code.test.mjs` (`a relay hands on no field of a connection, and no interim response (ADR-0002, amended 2026-12-26 and 2027-01-01)`). `cloister-ca2582` |

### H. The handoff between stores

| ID | Invariant | Test |
|---|---|---|
| H.1 | BlobStore.put idempotent under retry | `test/blob-store.test.ts` (`BlobStore DO — idempotency (ADR-0012 cross-DO recovery contract)`), `test/storage/workerd.test.ts` (`put is idempotent — same bytes → same digest, no duplicate rows`, `large-blob put is idempotent — no duplicate chunk rows`), and a call of `bead_create` made again, `test/security/cross-do-recovery.test.ts` (`fault-at-BeadStore.write: idempotent BlobStore landed; no TrustStore write; retry recovers`) |
| H.2 | **CLOSED** — BeadStore-success / TrustStore-fail recovery | `cloister-c6d378` (closed). `pending_attestations` table, which the trust store's alarm drains: a row lands in one transaction, as the row its write would have made, and once (ADR-0012, amended 2026-12-24), and is tried until it does (H.6). The store keeps a write its chain does not take in the call that hands it over, and one handed over again is the row it made (amended 2026-12-26): `test/trust-store.test.ts` (`TrustStore.applyAttestation (RPC)`, `a write the chain refused lands when the alarm runs, as the row it would have made` and `attest`); the alarm's part, `test/storage/trust-store-alarm.test.ts` (`the trust store's alarm: pending attestations`); the step's, `test/storage/pending-attestations.test.ts` (`landAttestation`) |
| H.3 | **CLOSED** — Retry-pending marker is explicit + visible | `cloister-c6d378` (closed). `pending_attestations` row IS the marker; `listPendingForPeer` exposes it. Surfaced in disclosure JSONL as `{ type: "pending" }`. `test/routes/disclosure.test.ts` (`includes pending rows after the attestation chain`) |
| H.4 | **CLOSED** — Disclosure distinguishes 3 chain states (COMPLETE / PENDING / GAP) | `cloister-bdef0c` + `cloister-c6d378` (closed). Records: `type: attestation` (COMPLETE), `type: pending` (PENDING), endpoint returns constant-time 404 (GAP). A pending row's record says how many times its write has been tried and when it is next, however many retries have failed (H.6). `test/routes/disclosure.test.ts` (`returns header + attestation rows for a known peer (JSONL)`, `includes pending rows after the attestation chain`, `counts each try of a pending write, the first and every retry, and names its next retry however many have failed`, `returns 404 with constant-time body for an unknown peer (no rows)`) |
| H.5 | **CLOSED** — §13.2 invariant is runtime-load-bearing for `bead_create` | `cloister-492c08` (closed). The ADR-0012 pipeline (BlobStore.put → BeadStore.writeBead → TrustStore.applyAttestation, called by the bead's store, which then shows the bead) is the production code path at `src/routes/bead-create-orchestrator.ts`, wired into `McpEdgeRoute.callTool`. Before this, the pipeline lived only in test scaffolding while production was a single intra-DO INSERT. End to end, BlobStore digest = BeadStore.content_hash = peer_attestations.content_hash visible via `GET /interlace/peers/<fp>`: `test/security/disclosure-attestation-smoke.test.ts` (`a third party checks the row bead_create wrote from the peer's page: the page is the gateway's, the row's request is the call the peer signed, and content_hash links BlobStore ↔ BeadStore ↔ disclosure`). A fault at each of the three hops, over the production orchestrator: `test/security/cross-do-recovery.test.ts` (`fault-at-BlobStore.put: no downstream writes; retry recovers full pipeline`, `fault-at-BeadStore.write: idempotent BlobStore landed; no TrustStore write; retry recovers`, `full pipeline: step-3 fault → pending row → alarm → attestation lands`) |
| H.6 | **CLOSED** — A pending attestation is retried until it lands, however many retries have failed and whatever fails a run of the alarm. A start makes a row an earlier version gave up on due again (ADR-0012, amended 2026-12-26) | `test/storage/trust-store-alarm.test.ts` (`a row is tried until it lands: past the schedule's end each run that is due tries it, at the last wait`, `a failure the run cannot count on its row is logged, and a run follows it, however many have failed`, `a row an earlier version gave up on is tried again once the store starts`), `test/storage/pending-attestations.test.ts` (`returns a row again after any number of retries that failed`), `test/storage/alarm.test.ts` (`logs work that fails under the object's name, and sets the alarm for another run`). `cloister-ca2582` |
| H.7 | **Added 2026-12-24** — a peer's attestation rows are one chain, whatever writes one: `seq` counts them from 1, and each `prev_self_ref` is the `content_hash` of the row before | The store computes both from the peer's last row in the synchronous step that inserts the row (`appendAttestation`), and `peer_attestations` refuses an INSERT that does not follow that row and any UPDATE, by two triggers a table made earlier gains as its store starts (ADR-0012, amended 2026-12-24). `test/trust-store.test.ts` (`writes of one peer in flight together each land, one after another, each linked to the row before it`), `test/storage/peer-attestations.test.ts` (`the peer_attestations table holds the chain's rule (ADR-0012, amended 2026-12-24)`), `test/storage/peer-attestation-parity.test.ts` (`peer-attestation parity vs interlace-spec/0.1.0/peer-attestation.json`), `test/storage/trust-store-added-columns.test.ts` (`peer_attestations as first made gains the chain's rule: its rows stay as they are, and the next follows them`). `cloister-ca2582` |
| H.8 | **Added 2026-12-26** — a bead `bead_create` writes under a lease is shown once the trust store has its attestation, in its peer's chain or pending, wherever in the handoff the gateway ends and though its caller has left. An attestation names a bead its store shows or has staged | The bead's store stages the bead and the write it is owed in one transaction, where no tool reads them, hands the write over, and shows the bead in another. Its alarm takes up what is still staged (ADR-0012, amended twice 2026-12-26). `test/storage/bead-store-alarm.test.ts` (`a bead is shown once TrustStore has its attestation`, `shows a bead that was left staged, in a store that has started again, with the row its write makes now` and `a bead it cannot hand over yet leaves the rest to be shown`), `test/routes/bead-create-orchestrator.test.ts` (`bead_create's run ends, whether its caller waits or not`), `test/mcp-auth.test.ts` (`hands a leased bead_create's run to the runtime to hold, so it goes on though its caller leaves`). The built gateway, killed while it writes, lists no bead it holds no record of: `gen/test/emit-workerd-code.test.mjs` (`a tenant's gateway killed while it writes, and started again, discloses each write it answered, and another tenant's answers throughout (ADR-0030)`). `cloister-ca2582` |
| H.9 | **CLOSED** (added open 2026-12-26) — a call of a tool that writes in another's store leaves a record before the tool can have written, wherever the gateway ends and though its caller has left: what was asked is in the peer's chain or pending before the tool is asked, and what was answered is before the client has it | Two rows written around the call (`src/routes/attested-call.ts`; ADR-0012, amended 2026-12-27): `test/routes/attested-call.test.ts` (`is a row that names the request before the tool is asked, and one that names the answer before the client has it`, `an attested call, a store that fails at each step (threat model §13.4)`, `an attested call's run ends, whether its caller waits or not`). The built gateway, killed while rosary works, leaves the first row alone, which says that the peer asked and nothing of what came of it: `gen/test/emit-workerd-code.test.mjs` (`a call of rosary's rsry_bead_create is attested whether its caller waits or leaves, and a gateway killed while rosary works leaves what it was asked (ADR-0012, amended 2026-12-27)`). The tools are the ones the `/mcp` route names, and the shipped declarations name each that a client asks to write a bead: `test/manifest/attested-tools.test.ts` (`are each tool of the gateway's own store that writes a bead, wherever the store is served`, `are each tool of rosary's whose caller asks it to write a bead, and no other of its tools`, `are the same of rosary's tools in every recipe that reaches it, each naming its bead by the same pointer`). `cloister-ca2582` |
| H.10 | **CLOSED** (added 2026-12-26, open for a bead rosary writes) — `bead_create` writes the bead its attestation names: the digest recomputed from the row it writes is the one attested, whatever text the bead holds | A repository's store writes the bead it is handed, its timestamps included (ADR-0003, amended 2026-12-22), and text no UTF-8 encodes, which it could not keep, is refused in the arguments of every tool the gateway serves itself (amended 2026-12-26). `content_hash` names the bead as created. `test/routes/bead-create-orchestrator.test.ts` (`writes the bead's own timestamps, so the digest recomputed from the row is the one attested` and `keeps each text as it was sent, whatever UTF-8 encodes, so the digest recomputed from the row is the one attested`), `test/bead-store.test.ts` (`are text the store keeps as it was sent: each tool refuses one that no UTF-8 encodes, whichever argument it is`), `test/manifest/tool-schemas.test.ts` (`refuse each text no UTF-8 encodes, by where it is`). It writes in that store alone (ADR-0033, Amendment 3). The rows of a call of another server's tool say what it was asked and what it answered (H.9), and claim nothing of what its store keeps. `cloister-ca2582` |
| H.11 | **Added 2026-12-27** — what the gateway attests of a call is what its peer holds of it: the contents of the two rows are the two its receipt commits to (`request_hash` and `body_hash`), and whoever holds the authority's master key checks both from the page, the first against the request the page carries | interlace-spec 0.2.0-draft DISCLOSURE.md §2.1 and §5 step 6. A third party on the shipped declaration, for each change of a bead: `test/security/disclosure-attestation-smoke.test.ts` (`a third party checks each change of a bead from the peer's page: one row's content is the call the peer signed, the other's is the answer its receipt commits to, and the bead's audit finds its creation and each change`). The spec's vectors, one row that says its content is the request and names other bytes among them: `test/spec/interlace-disclosure.test.ts` (`the rows of an attested call name the page's request and an answer to it (§2.1)`, `the vector refuses at every step, and sits on each side of step 5's bound at both ends`). `cloister-ca2582` |
| H.12 | **Added 2026-12-27** — a write that waits is known by its peer, its request and its content, so none takes another's place, and none is taken for another's row: two calls may be answered with the same bytes | The queue's key holds the signature, and a store whose table has the key it was first made with moves its rows as it starts, in one transaction (ADR-0012, amended 2026-12-27). `test/storage/pending-attestations.test.ts` (`keeps another request's write of a content it holds, and another peer's, each in a row of its own`), `test/trust-store.test.ts` (`another request's write of a content that waits waits beside it, and each lands as a row of its own`), `test/storage/trust-store-added-columns.test.ts` (`pending_attestations as first made gains the key that names a write's request, and takes a second request's write of one content`, `a start that cannot move every row to the new key leaves the queue as it was`), `test/storage/bead-store-alarm.test.ts` (`a queue that told a peer's writes apart by their content gains its key as the store starts, and the bead that waits is shown`). `cloister-ca2582` |
| H.13 | **Added 2026-12-27** — a declaration that would attest nothing is refused: each tool it names is one a backend of its route can list, named once, and a bead's id by a pointer that is one | `checkAttested` (`src/manifest/check.ts`), which the CLI runs before it writes a declaration and the gateway as it starts. `test/manifest/runtime.test.ts` (`are none a backend cannot list, which would attest nothing: a name misspelt, an upstream's own for one listed under a prefix`, `are not bead_create, whose attestation the gateway writes with the bead`, `are each named once, whatever each says of the bead`, `name a bead's id by a JSON Pointer and by nothing else`). `cloister-ca2582` |

### V. Vault cross-bundle isolation (cloister-26546a)

| ID | Invariant | Class | Mitigation | Test |
|---|---|---|---|---|
| V.1 | Intra-DO write-collision in a shared vault binding cannot let bundle A clobber bundle B's credential row | low-likelihood, high-impact (requires a manifest mistake to put two bundles on one vault DO; consequence is silent credential-grant overwrite) | **Layered**: (a) binding-layer — cluster.capnp grants each bundle a distinct `env.VAULT_STORE` namespace via `idFromName()` (ADR-0013 primary gate); (b) SQL-layer — composite PK `(subject_fp, service)` on the `credentials` table inside the DO, where `subject_fp = VerifiedLease.peerFp` is threaded from post-verify lease state and never accepted from caller input (cloister-26546a defense-in-depth). | Both layers, and a forged `subject_fp` held downstream of the row lookup, by the `allowedSubs` gate and by a refusal that is given nothing of the row: `test/vault/multi-tenant-isolation.test.ts` (`vault binding layer — distinct DO IDs per bundle`, `vault SQL row layer — subject_fp filter inside a shared DO`, `vault composite — subject_fp forge + manifest mistake`). The `subject_fp` filter directly: `test/vault-store.test.ts` (`CredentialVault DO — (subject_fp, service) isolation`) |
| V.2 | The vault's key is the bytes its source gives, as given | integrity: a key other than the one the source holds (before ADR-0014's amendment of 2026-12-23, the vault read the helper's answer as UTF-8 text, which writes U+FFFD for each sequence UTF-8 does not read, and trimmed its line ends, so keys that differ only there could derive one key) | `KekSource.resolve` returns bytes (`vault/src/kek-source.ts`): an `env://` text's UTF-8, and the helper's answer as it was sent, decoded and trimmed nowhere. `deriveKEK` takes them as they are (`vault/src/crypto.ts`), so a key that is UTF-8 derives the key it did. | `vault/src/__tests__/kek-source.test.ts` (`gives the bytes the helper sends, a trailing line end included`, `gives bytes that are not UTF-8 as the helper sends them, whatever its Content-Type`); `vault/src/__tests__/encryption.test.ts` (`a key given as text derives the key the vault derived when it took text`), which opens a credential Node sealed, and `vault/src/__tests__/encryption.test.ts` (`bytes that are not UTF-8 derive a key of their own, which their text's bytes do not`) |
| V.3 | The vault takes a key only when it unseals every credential the vault holds | integrity and availability: the pin is the spec's (`cloister-fbc6eb`), so a key changed under the same spec sealed new credentials beside the ones sealed under the key before, and the vault failed calls to those one at a time with the wire's 502 | Each derivation unwraps each stored data key under the derived key (`#heldKey`, `src/vault-store.ts`; `unseals`, `vault/src/crypto.ts`): AES-GCM's tag is the check, as a LUKS header's key digest is. A key that unseals fewer than all is refused, with a log of the counts (`derive_kek`, `key_does_not_unseal`): it seals and opens nothing, the refusal names neither spec nor key, and it is not kept. A vault that holds no credential takes the key its source gives. | `test/vault-store.test.ts` (`CredentialVault DO — a key that does not unseal what it holds (ADR-0014, amended 2026-12-23)`): a write and a call refused, nothing sealed, the counts logged; no refusal kept; a key that unseals every credential taken. `vault/src/__tests__/encryption.test.ts` (`unseals`) |
| V.4 | The vault pins the source of a key it takes, and of no other | integrity and availability: the vault pinned the spec it first derived a key from before it read the spec or the key, so a first call with no spec, a mistyped one or a source it could not read pinned that spec and locked out the spec set right, and a pin cleared to change the source was written by the next source given, whether or not the vault took its key | `#holdKeySource` (`src/vault-store.ts`) refuses a source other than the pinned one before its key is read, and pins the source once the vault takes its key, after V.3's check. The spec and `VAULT_KEK_TENANT_SCOPED` are each pinned under their own key, so a part whose pin was cleared is pinned again and the other kept. | `test/vault-store.test.ts` (`pins no source it reads no key from (%s), and pins the one it next takes a key from`), for no spec and for a spec whose variable is unset among them, and `test/vault-store.test.ts` (`pins no source whose key it refuses: a pin cleared and another source given leaves the pin cleared (threat model §13.9.2)`, `pins a part of its source whose pin was cleared again when it takes its key, and keeps the other`) |
| V.5 | The vault asks the key helper only with its caller token, a bearer token as RFC 6750 writes one | confidentiality: before ADR-0019's amendment of 2026-12-23 the vault sent the helper no `Authorization` header, so it could read its key only from a helper run with no tokens, which names every caller one and answers each (row 15.2) | `HelperKekSource.resolve` (`vault/src/kek-source.ts`) sends `Authorization: Bearer <token>`, the text `KEK_HELPER_TOKEN` binds as written (`kekHelperToken`, `src/vault-store.ts`), on every attempt, and with no token, the empty one, or one that is no RFC 6750 §2.1 `b64token` (`bearerTokenProblem`) refuses before it sends anything, repeating neither the token nor the spec. The helper's 401 is read as a token it was not given and its 403 as a URL its allow-list does not name, and neither is asked again. `cloister cluster generate` refuses the token declared as a literal, and a literal key source the helper reads with no token declared (`cli/lib/cluster/gateway-config.mjs`). The gateway's host lists the token in `holdsCredential` when it declares it, which lint Inv 2 requires, so no other bundle's Worker binds it. `task helper:start` runs the helper with that token alone and `--require-auth`, and refuses before it builds when the token is unset or one the vault would refuse. The token travels on loopback TCP in the clear, as the key does (row 15.2) | `vault/src/__tests__/kek-source.test.ts` (`the caller token the vault sends KEK_HELPER`): the header on every attempt; nothing sent with no token or one outside the grammar, which no refusal repeats; 401 and 403 read once each; every helper scheme asks for it, and `env://` for none. `test/vault-store.test.ts` (`pins no source it reads no key from (%s), and pins the one it next takes a key from`), for no caller token and a token the helper refuses, against the pool's helper, which answers its token alone; and `test/vault-store.test.ts` (`kekHelperToken: the one reading of KEK_HELPER_TOKEN (ADR-0019, amended 2026-12-23)`). `cli/test/cluster/gateway-config.test.mjs` (`the caller token the vault sends the key helper is bound from the host's environment, as the secret it declares, and is the empty text when it declares none (ADR-0019, amended 2026-12-23)`, `a secret the code reads by name is refused as a literal, and taken as a secret (§5, amended 2026-12-29)`, `a key source the helper reads is refused where the host declares no caller token (ADR-0019, amended 2026-12-23)`). Task's dry run: `dev/test/helper-start.test.mjs` (`with KEK_HELPER_TOKEN unset or empty, helper:start says so and builds nothing`, `with a token the vault would refuse, helper:start says why, repeats no token, and builds nothing`, `with the vault's token, helper:start builds the helper, then runs it answering that token alone and signing nothing, and prints no token`). `lint/test/bundle-isolation.test.mjs` (`Inv 2 — each secret the gateway's host declares is a credential binding, which the host lists`, `Inv 2 — once the gateway's host lists the caller token, another bundle's Worker that binds it is refused`) |
| V.6 | The key helper `task helper:start` runs gives the vault its key and signs nothing | integrity: `/sign` reads a list of its own, so what `/resolve` may give does not say what `/sign` may use (§17 Row 17.2) | The vault asks `GET /resolve` alone (`HelperKekSource`), so the task gives the helper a signing list that allows nothing, `LEYLINE_SIGN_SIGN_ALLOW="nobody=none:"`: a caller the helper is given no token of, and a scheme no keystore has. With `--require-sign-allow` a helper that reads no list ends before it answers. Both are the task's, whatever the shell holds (`dev/Taskfile.yml`; ADR-0019, amended 2026-12-26) | The helper the gate builds from the pinned commit, run by the command the task writes: `dev/test/helper-start.test.mjs` (`the helper, run as helper:start runs it, gives the vault its key, signs with no key, and answers no other caller`, `it is the signing list helper:start gives that refuses, and the helper does not start without one`, `the gate builds the helper these tests run before it runs them, from the commit it pins`) |

### W. Credential injection (ADR-0082)

| ID | Invariant | Class | Mitigation | Test |
|---|---|---|---|---|
| W.1 | The upstream request is the service's declared injection applied to the stored secret, computed in one place | integrity: a declaration that production ignores (before ADR-0082, the vault injected whatever headers were stored, and dropped the request's path) | `vault/src/inject.ts` is the only injection. The route passes the vault the declared strategy, base and parsed path, and the vault's Durable Object, the one path a credential takes (ADR-0082, amended 2026-12-23), applies them. | `test/routes/credential-isolation-conformance.test.ts` (`credential-isolation/v1 injection vectors, through the vault's Durable Object`): the request that reached the upstream is LLO's vector's, byte for byte |
| W.2 | A stored credential is only sent to the upstream it was stored for | exfiltration: a changed or forged declaration naming another base would otherwise carry every stored credential for that service to a new host | The vault compares the declared base with the upstream stored next to the credential. A mismatch is the constant-shape 404 every access failure gets, with a `credential_upstream_mismatch` audit entry. | `test/routes/vault-proxy-do-backed.test.ts` (`a credential is only sent to the upstream it was stored for`) |
| W.3 | The caller's hop to the gateway never reaches the upstream, and the caller's own credentials reach it only in an audit passthrough | disclosure to a third party: the caller's lease (`Authorization: Signet …`, `X-Signet-Sig`, `X-Signet-Ts`, `X-Signet-Nonce`), `x-interlace-*`, credentials for a proxy, the caller's address and client certificate, and hop-by-hop fields; and, beside the vault's credential, the caller's cookies, DPoP proofs and a harness's own credential (before ADR-0082, production forwarded the three `X-Signet-*` headers, and before its amendment of 2026-12-21 the audit passthrough stripped only the lease and `Host`) | One function says which of the caller's headers a request to an upstream carries (`forwardedHeaders`, `vault/src/inject.ts`), for the injection and for the passthrough: none of the hop, by name and by prefix, and no field of the caller's connection, each one its `Connection` names among them (`relayedFields`, `vault/src/relayed-fields.ts`; RFC 9110 §7.6.1); the caller's `Cookie`, `DPoP` and `X-Harness-Authorization` (as `Authorization`) in a passthrough alone. | `vault/src/__tests__/vault.test.ts` (`carries none of the caller's hop, whichever credential the request carries`, `carries the caller's own credential in an audit passthrough alone, as the Authorization it is`), `vault/src/__tests__/relayed-fields.test.ts` (`relayedFields`), `vault/src/__tests__/vault-security.test.ts` (`header stripping`), and what the upstream receives through the Durable Object and through the passthrough, `test/routes/vault-upstream-hop.test.ts` (`a request to an upstream carries none of the caller's hop`) |
| W.4 | A credential cannot end a header | header injection: a CR or LF in a secret would add headers the vault never declared | One rule says what secret the vault holds (`secretRefusal`, `vault/src/vault.ts`): a non-empty credential and a username within their bounds, neither holding CR, LF or NUL. A secret is stored by it (`validateCredentialPayload`), and the vault's Durable Object holds each secret it decrypts, and each it reads from a binding, to it before injecting one: one it would not store is the vault's own failure, a 502 in Shape U, and its log names the rule the secret broke, never the secret (ADR-0082, amended 2026-12-21). The injection checks again before setting a header, and one that reaches it there is a broken invariant, an `Error`, never a refusal whose reason a caller is told. | `vault/src/__tests__/vault-adversarial.test.ts` (`ATTACK: header injection via stored credential`), whose last case holds `secretRefusal` to `validateCredentialPayload`'s reason; each sealed into the store, then called, `test/vault-store.test.ts` (`CredentialVault DO — a stored secret it would refuse to store`); and one read from a binding, there too (`sends no secret it would refuse to store: the call gets the vault's 502, and the log names the binding and the rule`) |
| W.5 | A credential leaves over TLS, for an upstream written one way | disclosure in transit, and a second spelling of one upstream: before ADR-0082's amendment of 2026-12-20 the declaration admitted `http://` and a base that held a password, and the function that refused both was called by nothing | One rule says what an upstream base is (`upstreamBaseRefusal`, `vault/src/inject.ts`): an `https://` URL with no username or password, no query and no fragment, written as a URL parser writes it. The declaration's reader holds a declared base to it, where the declaration is written and when the gateway starts, and the vault holds the upstream a credential is stored for to it. Under workerd the server is held to a certificate the place trusts (ADR-0013, amended 2026-12-20, Inv 22). A refusal repeats neither a username nor a password, and names no scheme, which is what a username is read as when none is written. | `vault/src/__tests__/vault-security.test.ts` (`an upstream base`), `test/manifest/vault-proxy-services.test.ts` (`holds a declared base to what the vault says an upstream base is`), each part refused by `cloister cluster generate`, `cli/test/cluster/emit-gateway.test.mjs` (`${what} is refused`), `test/vault-store.test.ts` (`putCredential refuses an upstream the rule does not admit, and stores nothing`), `lint/test/workerd-outbound-tls.test.mjs` (`with the tlsOptions the gateway declares, an https:// URL is answered when an authority the place holds signed the certificate, and refused when none did`) |
| W.6 | A caller chooses a request's path and query beneath the declared base, never its host | request forgery: a path or query that names another host would carry the credential, or the caller's own in the audit passthrough, to it, and a path that climbs out of the base's own path would carry it to another part of the upstream | One function writes an upstream's URL (`upstreamUrl`, `vault/src/inject.ts`), for the injection and for the audit passthrough: the base, then a path that is empty or begins with `/`, then a query that is empty or begins with `?`. It then asks a URL parser where that URL is, and refuses one that is not at the base or beneath it, so a `..` segment is read by the parser that will make the request and no spelling of one is listed. Anything refused is answered 400 and nothing is requested. | `vault/src/__tests__/vault-adversarial.test.ts` (`a caller's path and query never change the host a request goes to, nor take it out of the declared base`, `` a path that climbs out of the declared base is refused, however its `..` is spelled ``), through the function and through the injection; `test/routes/vault-proxy-dev-mode.test.ts` (`vault proxy — audit passthrough (ADR-0040 amendment)`), the passthrough: the path and query as sent, at the declared origin |
| W.7 | Under workerd, a request to an upstream reaches a public address or nothing | request forgery to an internal address: a declared host that is, or resolves to, loopback, a private range or a cloud's metadata address | Held where the request is made, on the address, after any lookup: what the gateway requests with no binding goes to workerd's `internet`, which allows public addresses and no other, or, where its bundle does not declare that it calls hosts outside the cluster, to the no-network Worker (ADR-0078 §10). Inv 22 holds every rendered config to that. No check reads a host's spelling, which does not say what a name resolves to (ADR-0082, amended 2026-12-20). **Not held here: Cloudflare**, where the request is made on Cloudflare's network by its rules, and no test in this repository asks it. | `lint/test/workerd-outbound-addresses.test.mjs` (`sent the gateway's way out, a Worker reaches no address that is not public, however it is written: a Worker allowed local addresses reaches the listener at one of them`, `sent the gateway's way out, a Worker reaches no name that resolves to a local address: a Worker allowed local addresses reaches the listener by it`). The file's other two watch workerd under strace, which writes down no address it dials for any of them. They skip on a machine where strace cannot watch, and the `lint` CI job (`task lint`) fails there instead (`CLOISTER_STRACE_REQUIRED`) |
| W.8 | A request to an upstream follows no redirect | exfiltration: a redirect the upstream answers with would have the request made again at the address it names, with the vault's credential in its headers, and after a 307 or a 308 in its body, or with the caller's own in the audit passthrough | One function makes every request to an upstream (`outboundRequest`, `vault/src/inject.ts`), the passthrough's included, and sets `redirect: "manual"`: the caller receives the 3xx as the upstream answered it (ADR-0082, amended 2026-12-21). | An upstream that answers with a 307, through the Durable Object with each strategy and method, and through the passthrough: `test/routes/vault-upstream-hop.test.ts` (`a request to an upstream follows no redirect`). The request each credential makes: `vault/src/__tests__/vault.test.ts` (`follows no redirect, with the vault's credential or the caller's own`) |
| W.9 | The upstream's answer reaches the caller as the upstream wrote it, but for the fields of its connection, the session it opens for the vault's credential, and the headers the proxy alone writes | integrity, and a credential's reach beyond the vault: before ADR-0082's second amendment of 2026-12-21 the vault's Durable Object returned an answer through a list of eleven headers, so a redirect's `Location`, an upstream's `WWW-Authenticate` and `Link`, its request id, and each rate-limit header the list did not name did not reach the caller; and a session an upstream opens for the vault's credential is the vault's, which a caller holding its cookie would use outside the vault's gates and its audit; and a receipt says what the gateway answered, so one an upstream wrote says nothing of this answer | One function says what of an answer returns (`returnedResponse`, `vault/src/inject.ts`): every header but the upstream's connection's own (D.11) and, with the vault's credential, `Set-Cookie` and `Set-Cookie2`, which return in an audit passthrough, with the caller's own. `wireResponse` (`src/routes/vault-proxy.ts`) writes the answer with its status and body, leaves out what the upstream wrote under the two names credential-isolation/v1 keeps for the proxy (`Server`, `Interlace-Receipt`), and writes the proxy's own `Server`. An interim response is no answer: where none follows it, the caller gets Shape U's 502. | Each status an upstream answers with, against a test upstream that sets cookies and headers: `test/routes/vault-upstream-answer.test.ts` (`the vault's Durable Object returns the upstream's answer`, `an audit passthrough returns the upstream's answer`). `vault/src/__tests__/vault-security.test.ts` (`the upstream's response, as the caller receives it`). LLO's reserved-header vector, for each credential: `test/routes/vault-proxy-reserved-headers.test.ts` (`LLO reserved-response-headers vectors`). An interim response: `test/routes/vault-proxy.test.ts` (`requestUpstream — a request that gets no answer`) |
| W.10 | What the vault refused is told apart from what the upstream answered, on the wire and in the audit | an existence oracle, and an audit that records what did not happen: before the same amendment the route wrote an upstream's own 401, 403, 404 and 429 in the constant shape of the vault's refusals, and recorded a receipt for the vault's own 404 and 429, which credential-isolation/v1 records none for; and a secret the vault could not use was refused as the caller's 400 | One type says what happened to a call (`VaultOutcome`, `src/routes/vault-proxy.ts`): refused (nothing was sent), answered, unreached, or unknown (the vault failed). `wireResponse` writes each: a refusal in the constant shape of its class (Shape R for 401, 403, 404 and 429, a 429 keeping its `Retry-After`; Shape U for 502 and 503, its status alone), an answer as written but for an upstream's 502 and 503, which take Shape U, and an unreached or unknown call as a 502 in Shape U. A receipt records each call that reached for the upstream, and a refusal records none (receipt-commitment.md, "Emission ordering"). The route's own gates refuse through the same function. A backend that names a vault service (ADR-0092) tells its tool's client in words of the gateway's own that the vault sent nothing (`NotSent`, `src/manifest/backends/vaulted-upstream.ts`), asks nothing again for it, and takes nothing from it of its server's session or revision. A `bodyField` path the injection would refuse is refused where it is declared (`bodyFieldPathRefusal`, `vault/src/inject.ts`). | Each outcome, status, receipt and metric: `test/routes/vault-proxy.test.ts` (`wireResponse — the wire's response for what a call came to`, `proxiedResponse — the wire's response, and a receipt for each call that sent a request`). `test/routes/vault-proxy-route.test.ts` (`VaultProxyRoute.handle — the route's own refusals, as credential-isolation/v1 writes them`), `test/routes/vault-upstream-answer.test.ts` (`refuses a call for which it holds no credential in Shape R, asks no upstream, and records no receipt`), `test/manifest/vault-proxy-services.test.ts` (`rejects bodyField.path %j, which reaches an object's prototype`), `test/manifest/vaulted-upstream.test.ts` (`takes a refusal of the vault's for no answer of its server's: it asks once, and changes nothing`, `says of a request that got no answer what is known of it, and passes a refusal of its server's on as one`) |
| W.11 | The request the vault forwards carries the body the lease verified, and the receipt counts that body | integrity, and an audit that records another call: before ADR-0007's second amendment of 2026-12-22 the lease verified a decoded copy of the body while the vault forwarded the bytes it received, and a receipt's `requestSizeBytes` was the request's `Content-Length`, 0 for a body sent without one | The gate reads the body once and verifies the lease over its bytes, the request the vault forwards is made from them on every path (`carrying`, `src/routes/vault-proxy-route.ts`), and the receipt counts them, credential-isolation/v1's "body's serialized size". | `test/routes/vault-proxy-dev-mode.test.ts` (`vault proxy — the body's bytes`): a body that is not UTF-8, and one sent with no `Content-Length`, through the vault's Durable Object and the audit passthrough, compared at the upstream byte for byte |
| W.12 | The vault route reads a body up to a bound | availability: a call's body is held whole, however long, before the request the vault forwards is made from it | The body is read once the gate admits the caller's certificate, as every lease-gated route's is (L.18), so what is held is held for a caller the authority certified. credential-isolation/v1 says what the proxy answers for each of its own refusals and defines neither a bound nor an answer for a body over one, so the bound waits on the capability (ADR-0053, amended 2026-12-22; `cloister-ca2582`). The edge, the token endpoint and the registry hold theirs (L.18). | **OPEN**: the bound, and the test of it, wait on what credential-isolation/v1 says the proxy answers for a body over one (`cloister-ca2582`) |
| W.13 | A caller of a service is held to the rate the service declares, by the vault | availability, and a declaration the gateway ignored: before ADR-0082's amendment of 2026-12-23 a service's `rateLimitPerMinute` was applied only on a path no deployment ran, so a call through the vault's Durable Object was held to the caller's own budget alone | The route hands the vault the declared rate with the rest of the declaration, and the vault's Durable Object holds each caller of each service to it as a token bucket kept in its storage (`declaredRate`, `vault/src/rate-bucket.ts`), spent before the credential is looked up, so a refusal says nothing of what is stored. A call over it is the vault's 429, written in Shape R with its `Retry-After`, with no receipt and a `service_rate_limited` denial entry. A rate of 0 keeps no bucket. | `test/vault-store.test.ts` (`CredentialVault DO — a service's declared rate, for each caller`), `test/routes/vault-proxy-route.test.ts` (`VaultProxyRoute.handle — the service's declared rate, applied by the vault`), `vault/src/__tests__/rate-bucket.test.ts` (`declaredRate — a service's declared rate, as a bucket`) |
| W.14 | A call whose caller went away stops the vault's request to the upstream | availability: before ADR-0082's second amendment of 2026-12-23 the vault's request ran on when its caller went away, until the upstream answered and, once the answer was on its way back, until the upstream next sent a byte of its body, and until the upstream answered it held one of the caller's in-flight slots in the vault | The driver hands the vault's Durable Object a lifeline with each call, a stream it never writes, which workerd breaks when the gateway's request ends (`VaultDoCredentialStore`, `src/routes/vault-do-credential-store.ts`), and the object aborts its request to the upstream when the lifeline breaks (`lifelineSignal`, `src/vault-store.ts`). A call stopped before the upstream answers is `stopped`: the vault logs it and frees the caller's slot at once. One stopped while its answer is read stops the body. The vault's route keeps nothing under `waitUntil`, which would hold the lifeline until that work ended. Nor does the call of a tool whose backend names a vault service, while it waits for its answer: what such a request keeps so, a session it opens, has ended by then (L.44). credential-isolation/v1 says nothing of a receipt for such a call, so the vault's log is its record (ADR-0082, open). | On the pinned workerd: `lint/test/workerd-caller-departure.test.mjs` (`a lifeline passed over RPC breaks at the Durable Object when its caller goes away before the upstream answers, and the request the object stops then is stopped at the upstream`, `a lifeline passed over RPC breaks at the Durable Object when its caller goes away while the answer it returned is read, and the request the object stops then is stopped at the upstream`, `a lifeline passed over RPC holds while the request that passed it keeps work under waitUntil, though its caller has gone, and breaks once that work ends`). The vault's own part: `test/vault-caller-departure.test.ts` (`CredentialVault DO — a call's lifeline`, `the vault's route — the request keeps nothing under waitUntil`), `test/routes/vault-do-credential-store.test.ts` (`VaultDoCredentialStore.forward — the call's lifeline`). A tool's call: `test/manifest/mcp-proxy-dynamic.test.ts` (`the runtime is to see through what a client's request asks for every client, a listing and a session, and not its call of a tool`) |
| W.15 | A 2xx answer the vault route gives a call a lease admitted carries its receipt | audit: every other route that admits a request by a lease signs its 2xx answers (L.21), and the vault's carry no `Interlace-Receipt`, so a peer that holds the gateway to RECEIPTS.md §2.6 treats each as failed | The route streams the upstream's answer back as it arrives (credential-isolation/v1, `proxy-envelope.md`), and a receipt over the body (RECEIPTS.md §2.1) can be written only once the whole body is read; credential-isolation/v1 names the same header as the audit receipt of its own committed fields (`receipt-commitment.md`) and leaves its encoding and signature unspecified. The vault's audit sink records each call (`ProxyCallReceipt`). Which receipt the header carries waits on the capability (ADR-0007, amended 2026-12-23; `cloister-ca2582`). | **OPEN**: which receipt the header carries waits on credential-isolation/v1 (`cloister-ca2582`). `test/routes/vault-proxy-reserved-headers.test.ts` (`known gap — Interlace-Receipt`) holds that none is sent yet |
| W.16 | A service is declared, and a credential stored for it, under a name a request can give | a second spelling of one service, which would miss the service meant or be taken for it (credential-isolation/v1, `path-parsing.json`), and a declared service that no request reaches: the declaration's reader took `OpenAI`, and the route answers a path that names it with the one 404 | One rule says what a service may be named (`serviceNameRefusal`, `vault/src/vault.ts`): the spec's grammar, lower case alone. The route reads the service in a request's path by it. The declaration's reader holds a declared service to it, where the declaration is written and when the gateway starts, and the vault stores a credential for no other (ADR-0082, amended 2026-12-28). | `vault/src/__tests__/vault-security.test.ts` (`a service's name`), `vault/src/__tests__/vault-adversarial.test.ts` (`ATTACK: service name injection`), `test/routes/vault-proxy-path-vectors.test.ts` (`LLO path-parsing vectors`, `service-name grammar [a-z0-9][a-z0-9._-]{0,62}`), `test/manifest/vault-proxy-services.test.ts` (`holds a declared name to what a request's path may name a service by`), refused by `cloister cluster generate`, `cli/test/cluster/emit-gateway.test.mjs` (`${what} is refused`), `test/vault-store.test.ts` (`putCredential refuses a service no request can name, and stores nothing`) |
| W.17 | A credential the declaration names goes to the upstream its service declares, for the callers that service admits, and such a service has no other credential | exfiltration, and use of a credential by a caller its service does not admit | The row that names the binding declares the base, the injection and the callers too (`VaultProxyServiceConfig`, `src/routes/vault-service.ts`), and the route hands the vault that row whole. The vault holds the caller to the row's list before it reads the binding, and does not read a credential it stores for the caller, whether the binding holds one or not (`#declaredSecret`, `src/vault-store.ts`; ADR-0058, amended 2026-12-29). | `test/vault-store.test.ts` (`sends what the binding holds to the declared upstream, as the service declares, and derives no key`, `uses no credential the vault stores for the caller of a service that names one, given or not`, `refuses each caller it has no credential for in the same bytes, and its audit alone says why`), `test/routes/vault-proxy-route.test.ts` (`hands the vault the call and what the declaration says of its service`) |
| W.18 | A credential the declaration names is given as a secret, and is written in no file this repository renders or ships | disclosure: a key written in a declaration, in what is rendered from it, or in an image | The declaration holds the binding's name (`credentialBinding`). The name is typed as a secret's (`BindingName<"secret">`, `src/core-env.ts`), so each path is held to it as to the secrets the code names itself (L.43): the render refuses an env row that writes it as a literal, and `wrangler.toml` has no entry of it. | `cli/test/cluster/gateway-config.test.mjs` (`the binding a vault service names for its credential is bound from the environment when the host declares it, else as the empty text (ADR-0058)`, `a vault service's credential is a secret in a binding of its own: a literal, or a name something else has, is refused, naming why (ADR-0058)`), `lint/test/binding-parity.test.mjs` (`a secret the declaration names is held as one the code names is: a text of the workerd path's, and no entry of wrangler.toml's`) |
| W.19 | No secret the gateway reads for itself is a service's credential | exfiltration: the vault would send the key receipts are signed with, its token to the key helper, or its own key to an upstream | The declaration's reader refuses a service that names one of `SECRET_BINDINGS`. The render refuses a name another of the gateway's bindings has, and a key source that names a service's binding. The vault refuses, at each call, a binding its key source names, so a gateway with no rendered config is held too. | `test/manifest/vault-proxy-services.test.ts` (`rejects a credentialBinding that names a secret the gateway reads for itself, whose text no upstream is sent`), `cli/test/cluster/gateway-config.test.mjs` (`a vault service's credential is a secret in a binding of its own: a literal, or a name something else has, is refused, naming why (ADR-0058)`), `test/vault-store.test.ts` (`refuses each caller it has no credential for in the same bytes, and its audit alone says why`) |
| W.20 | A service whose credential is not given sends nothing, and only the audit says that it lacks one | an existence oracle, and a request sent with no credential | A binding that is not there, is empty or is no text is answered as a caller with no stored credential is, with the one 404. The audit entry names the binding. A command that renders a cluster or starts one names each service that admits callers and lacks a credential (`servicesWithNoCredential`, `cli/lib/cluster/vault-credentials.mjs`). | `test/vault-store.test.ts` (`refuses each caller it has no credential for in the same bytes, and its audit alone says why`), `cli/test/cluster/vault-credentials.test.mjs` (`a service that admits callers is said to have no credential until the gateway's host declares the binding it names`) |
| W.21 | A backend's requests go through the one vault service its declaration names, and naming it opens that service to no peer | exfiltration, and use of a credential by a peer its service does not admit: the caller of a tool chooses its arguments, and the credential is spent on its call | The gateway writes each request, one MCP message POSTed to the service's `upstreamBaseUrl` as declared, and no tool argument reaches the service's name, the method, the URL or a header. It hands the vault the service's own row with the backend (`backend:<name>`, which is no peer's fingerprint) as the one caller it admits (`vaultedWay`, `src/manifest/backends/vaulted-upstream.ts`), through the one method a credential's request takes (`CredentialStore.forward`, W.1). The vault's route hands it the row as declared, so a peer the row does not list is refused there. A declaration is refused where a backend names a service the gateway does not declare, one with no `credentialBinding`, or a binding beside it (ADR-0092). | `test/manifest/vaulted-upstream.test.ts` (`sends its server what a backend at the server's URL sends, with the credential the service names, ${title}`, `asks at the base as it is declared, its last slash too`, `uses the service for its tools and each of their callers, and gives no caller the service`, `asks the vault its vault route asks, and the default one where it has no such route`), `test/manifest/declaration.test.ts` (`how an mcpProxy backend's upstream is reached (ADR-0092)`), `test/manifest/runtime.test.ts` (`an mcpProxy backend that names a vault service`) |
| W.22 | A call through a backend's vault service is made for the peer its lease names, or not at all | use of a credential by a caller nobody named: with the lease gate open, a call names no peer | The edge gives a backend the fingerprint its gate verified, and a call that names no peer is refused before the vault is asked (`vaultedWay`). A receipt names that peer. What a backend asks for on no peer's account, the listing of its server's tools, has the backend's name in its metric and writes no receipt (ADR-0092 §4). | `test/manifest/vaulted-upstream.test.ts` (`makes no call for a caller no lease names, and lists its tools all the same`, `counts what a request causes for the peer its lease names: a call, a listing asked for again, and the notice of its roots`, `uses the service for its tools and each of their callers, and gives no caller the service`) |
| W.23 | What one peer's requests cause at a backend's server is spent from that peer's own budget and rate, and refuses no other peer | availability: with one budget for all the gateway asks a server, a peer could spend what every other's calls need, by calls the server refuses, each of which has a session opened, or by saying again and again that its roots changed | Each request says who it is made for, by what causes it (`MadeFor`, `src/manifest/backends/upstream.ts`): the peer, for its call, the session that call needs, what the gateway answers the server inside it and the notice of its roots; the backend, for a listing, which every client is then given for a minute; and the peer that lists, once a listing has failed. A session in use stays until another is open, and a peer that waited on what the vault refused another begins its own. Each backend counts by itself (ADR-0092 §4). | `test/manifest/vaulted-upstream.test.ts` (`spends, for one peer, nothing another peer or the backend's listing is asked for with`, `counts a session for the peer whose request needs one, and where that peer can have none opened, keeps the one held for the others`, `asks for a listing for itself and, once that has failed, for each peer that lists until one succeeds`, `asks again for a peer that waited on what the vault refused another, and not on what its server did`, `tells its server that a peer's roots changed for that peer, and for no peer nothing`, `holds each backend of one service to a budget of its own for its listing`) |
| W.24 | Which vault service makes the requests of an input's backends is `cluster.toml`'s to say, and neither the input's `server.json` nor the lock can say another | use of a credential by a tool its operator gave none, and exfiltration: a `server.json` is its tool's author's, and an input's backends are rendered from the lock | The resolver writes each backend's service from the declaration (`declaredTransport`, `cli/lib/cluster/resolve-inputs.mjs`). It reads none from the `server.json`, nor the URL that document gives for its server: where a credential goes is the service's row's to say (W.17). A command that renders a cluster or starts one refuses a lock whose backends name a service the declaration does not name for their input (`lockDifferences`, `cli/lib/cluster/cluster-lock.mjs`). A `cluster.toml` is refused where an input names a service the gateway does not declare, one with no `credentialBinding`, or another way to its server beside it, and where such an input runs in a bundle of the cluster (ADR-0092 §6). | `cli/test/cluster/resolve-inputs.test.mjs` (`which vault service makes an input's requests is its operator's to say: a server.json that writes one gives its backends none`), `cli/test/cluster/cluster-lock.test.mjs` (`a lock gives an input's backends no vault service but the one cluster.toml names for the input`), `cli/test/cluster/input-connection.test.mjs` (`an input that names a vault service is reached no other way: what stands beside the name would be read by nothing`, `the parser holds the vault service of every input, where the input runs and what the gateway declares read from the file`), `cli/test/cluster/emit-gateway.test.mjs` (`a backend an input brings through a vault service is the one cluster.toml would declare by hand (ADR-0092 §6)`) |
| W.25 | The workerd that runs the gateway tells no collector what its Workers do | disclosure: workerd can post each request its Workers make to a collector of traces, with its whole URL, where the vault writes the credential of a service declared with `queryParam`. It reads the collector's address from its environment unless its config speaks of tracing | The config says `tracing = ()`, in the template every cluster directory's is rendered from, so whoever starts workerd, and with whatever environment, that address is not used. Inv 21 refuses a config that leaves it out, and one that says anything in it (ADR-0013, amended 2027-01-01) | `lint/test/workerd-start.test.mjs` (`workerd sends what a Worker does, and what it logs, to the collector its environment names, whatever way out the Worker has, unless the config says it names none`), `lint/test/bundle-isolation.test.mjs` (`Inv 21 — a config names no collector for what its Workers do, and leaves none to workerd's environment: tracing = ()`) |

### R. A run's certificates (ADR-0042, amended 2026-12-23)

| ID | Invariant | Test |
|---|---|---|
| R.1 | A run's authority holds its master to itself: Web Crypto makes it with a private key it cannot export, and what the authority exposes is the master's public key, the fingerprint and epoch its certificates claim, their lifetime, and `issue` | `cli/test/harness/dev-authority.test.mjs` (`the master's private half is a key Web Crypto will not export`, `every run's master is its own, and the authority gives nothing but its public half`) |
| R.2 | Each certificate a run issues names a key pair made for it, has a serial of its own, and is valid from the second it is issued for the gateway's declared maximum, `[gateway.policy].maxCertLifetimeSeconds`, and no longer | `cli/test/harness/dev-authority.test.mjs` (`each certificate has a serial and a key of its own, under one master`, `a certificate is valid from the second it is issued for the lifetime, and says so`), and the lifetime a run gives it, `cli/test/harness/run-ends.test.mjs` (`a confined run's authority issues for the gateway's declared lifetime, committing to the manifest's digest`) |
| R.3 | The gateway's verifier reads a run's certificate with the claims it was issued with, its window read back exactly whether its times are written as UTCTime (before 2050) or GeneralizedTime (from 2050), and refuses it under another master | `test/wire/run-certificate.test.ts` (`a run's certificate, read by the gateway's verifier`) |
| R.4 | A request signed with a certificate a run's authority issued passes the gateway's lease pipeline in dev mode, whole | `test/routes/vault-proxy-dev-mode.test.ts` (`dev-signed request passes the REAL gate via the static dev bundle (no notme); key injected`) |
| R.5 | The shim signs only with a certificate valid now and for `MAX_CLOCK_SKEW_MS` after, read to the second as the gateway reads its clock, and asks for the next one when it holds none such | `lint/test/harness-shim-cert-source.test.mjs` (`a certificate signs while it is valid now and for the 60 s a request may take to reach the gateway, by the second`, `the shim holds a certificate while it signs, and asks for the next when it would not`, `a certificate that would not reach the gateway valid is refused when it is given`) |
| R.6 | The shim refuses an identity that is not three texts of their forms, a certificate that is not X.509 or names another key, and a seed that is not that key's, and its refusal repeats nothing it was given | `lint/test/harness-shim-cert-source.test.mjs` (`an identity that is not three texts is refused, by what an identity is`, `a text that is not canonical base64url of what it holds is refused, naming the field and never the seed`, `a certificate that is not X.509 is refused`, `a certificate that names another key, or a seed that is not the key's, is refused`) |
| R.7 | A shim a run started asks that run alone, over its channel, refuses a certificate program as well, and ends when the channel closes | `lint/test/harness-shim-lifeline.test.mjs` (`the shim asks the run for a certificate when a request needs one, and signs with the one it is given`, `the shim ends when the channel to the run that started it closes`), `lint/test/harness-shim-cert-source.test.mjs` (`a shim has one certificate source: the run that started it, or the program named by its absolute path`) |
| R.8 | A declared maximum of `MAX_CLOCK_SKEW_MS` or less refuses a run, and its dry run, before anything is made | `cli/test/harness/describe-run.test.mjs` (`a declared certificate lifetime no longer than a signed request may take to arrive is refused, by a run and its dry run alike`) |
| R.9 | A run's authority signs with its master only bytes the gateway's reader reads as a commitment (`decodeCommitment`), which reads none but the ones `encodeCommitment` writes for what it read, and makes notme's signer's checks in notme's order, each refusal named by its code: a 2xx status, a time within `MAX_CLOCK_SKEW_MS` of the run's clock, its own actor fingerprint and epoch, and no delegation. No commitment is a certificate's bytes: one is a CBOR map, the other a DER `SEQUENCE` | `cli/test/harness/dev-authority.test.mjs` (`the authority signs a commitment that names it under its master, and names itself by the SHA-256 of its master's public key`, `it signs nothing the gateway's reader does not read as a commitment of its own, and says why with notme's codes`, `it makes notme's checks in notme's order: a commitment with two faults is refused by the one checked first`), `test/wire/receipts.test.ts` (`what is read of any bytes is written back as those bytes, whichever byte of a commitment is changed (RECEIPTS.md §2.1)`, `a key beside a commitment's own is refused, whichever it is: %s`) |
| R.10 | The run's signer listens on `127.0.0.1` and answers a request only when it carries the run's token as a bearer credential, compared in constant time, refusing one without it with 401 before it reads anything else of it. It answers its two requests, refuses any other target, method or media type and a body of more than 64 KiB, ends a request not received whole 5 s after it starts and a connection that sends none for 5 s, and closes every answer's connection. A receipt signed through it verifies under the run's master with the verifier a peer runs | `cli/test/harness/receipt-signer.test.mjs` (`it listens on the host's loopback address at a port the system gives it, and its token is 32 random bytes in hex, a bearer token the gateway reads`, `it answers only a request that carries the run's token, and refuses one without it with 401 before it reads anything else`, `the gateway's signer, asking it, writes a receipt the verifier a peer runs accepts against the run's master`, `each path answers its one method, and no other target is a path: 405 and 404, each closing the connection`, `a commitment's media type is CBOR's, read by its essence: another type is 415`, `a body of more than 64 KiB is refused with 413: by its declared length before a byte of it is sent, or as it arrives`, `a request not received whole within 5 s of its start, or a connection that sends none, is answered 408 and closed within a check of its bound`) |
| R.11 | With `CLOISTER_MODE=dev` and `DEV_RECEIPT_SIGNER` set, the gateway signs each receipt through the run's signer alone, reading its origin as one on `127.0.0.1` as the URL parser writes an origin and its token as a `b64token`, and refusing either by the variable's name. When the signer refuses a commitment or does not answer, the answer carries no receipt, and no other key signs it. Outside dev mode neither name is read | `test/routes/receipt-emitter.test.ts` (`in a run, the run's authority signs a 2xx answer, and the operator's key does not`, `a commitment the run's authority refuses leaves the answer whole and unsigned, the refusal logged under the route's name`, `a run's signer that cannot be reached leaves the answer unsigned: no other signer stands in, the operator's key included`, `outside dev mode the run's signer is not asked, and the operator's key signs`, `a run's signer written with %s is refused by name, and the answer goes unsigned`, `a run's signer given %s is refused by name, never repeating the token, and the answer goes unsigned`), `test/wire/receipt-delegated-signer.test.ts` (`httpReceiptSigner — a run's signer, asked over HTTP`) |
| R.12 | A run serves its signer once its authority is made, for that authority, gives the gateway its origin and token in the run's own file, and stops it once, however the run ends; a stop while the authority is made starts none, and a Worker `wrangler dev` serves with a run's environment reaches it | `cli/test/harness/run-variables.test.mjs` (`setup serves the authority's own receipt signer on the host's loopback address, and writes where, and its token, for the gateway`); its one stop, by a run's end, a stop, a failed start and `--setup-only`, `cli/test/harness/run-ends.test.mjs` (`a confined run's authority issues for the gateway's declared lifetime, committing to the manifest's digest`, `a run ends once: every caller of shutdown awaits the one teardown`, `a stop during the start ends the start, which throws the stop, with what it started stopped`, `a stop while the run's authority is made ends the run before it writes anything`, `--setup-only makes the run's authority, which issues a certificate, writes the gateway's variables, then removes them and stops listening`); and the Worker that reaches it, `cli/test/harness/run-wrangler.test.mjs` (`a run's wrangler dev serves its Worker with the environment the run states, keeps its files in the run's directories, and holds nothing else of the operator's`) |
| R.13 | The shim forwards a request to the surfaces of the gateway it is given, and to no other: the MCP edge (`/mcp`), the vault proxy (a path beneath `/vault/proxy/`) and the OCI registry (`/v2` and each path beneath it), by the paths the gateway's routes read (`src/manifest/route-paths.ts`, `src/manifest/route-claims.ts`), read from its target by the URL parser onto the gateway's origin with dot segments resolved. `HARNESS_SHIM_SURFACES` names the surfaces, and a shim given none has the first two, which is what a run gives its shim. Any other path, and a target not in origin-form, it answers itself before it asks for a certificate, signing nothing and sending nothing. It signs the URL it sends, as Node's client writes it on the request line, and refuses a `CLOISTER_BASE_URL` that names no origin, and a list of surfaces written otherwise, naming the setting and not its value | `lint/test/harness-shim-surfaces.test.mjs` (`a target is read onto the gateway's origin, and forwarded only to a surface`, `a shim forwards a request to the surfaces it is given, and to no other`, `HARNESS_SHIM_SURFACES names the surfaces a shim forwards to, and unset or empty means the two a harness uses`, `HARNESS_SHIM_SURFACES written any other way stops the shim, by the setting's name and not its value`, `the surfaces are the paths the gateway's routes read`, `a path on no surface, and a target that is no path, are answered by the shim: nothing is signed or sent`, `a request on a surface goes to the URL the parser reads, signed over the URL the gateway receives`, `CLOISTER_BASE_URL that names no origin stops the shim, by the setting's name and not its value`), `cli/test/harness/run-ends.test.mjs` (`in ${mode} mode the shim is given the run's settings and none of the operator's: its certificates are the run's, and so is the key it checks receipts against`) |
| R.14 | The shim's request to the gateway follows no redirect: a 3xx the gateway answers with reaches the harness with the status, `Location` and body the gateway wrote, and the address the `Location` names receives nothing from the shim, on each surface and for each method, in audit mode as in custody | `lint/test/harness-shim-surfaces.test.mjs` (`a redirect the gateway answers with is the answer the shim relays: it follows none, and the place it names receives nothing`) |
| R.15 | The shim relays a 2xx answer the gateway gives it on `/mcp`, or to a request of a push on the registry, once its receipt verifies as a peer verifies one (`verifyReceiptPLive`): against the key, epoch and fingerprint it is given, which a run gives as its authority's, over the canonical bytes its lease signed and the status, headers and body as they arrived, which it asks for in the identity coding whatever the harness asked for. A 2xx with no receipt, or one that fails, is answered 502 with no byte of it, and a 3xx, 4xx or 5xx is relayed as it is. A shim given no key answers `/mcp`, and a push, 503 before it asks for a certificate, and one whose receipt settings are written otherwise refuses to start, naming the setting and not its value | `lint/test/harness-shim-receipts.test.mjs` (`a 2xx whose receipt verifies is relayed as the gateway wrote it, its receipt with it`, `the answer is asked for in the identity coding, whatever the harness asked for`, `a 2xx that carries no receipt is refused`, `a receipt signed by another key is refused`, `a receipt that names another fingerprint is refused`, `a receipt signed at an epoch the shim is not given is refused`, `a body changed after it was signed is refused`, `a header changed after it was signed is refused`, `a status changed after it was signed is refused`, `the receipt of another request is refused`, `a 3xx, 4xx or 5xx owes no receipt, and is relayed as it is`, `a shim given no key answers /mcp itself, before a certificate is asked for, and still serves the vault`, `a setting written any other way stops the shim, by its name and not its value`), `lint/test/harness-shim-registry.test.mjs` (`each request of a push is signed over what it sends, and its answer relayed once its receipt verifies`, `a push whose answer carries no receipt, or one that does not verify, is refused, and no byte of it relayed`, `a shim given no key answers each request of a push itself, before a certificate is asked for, and forwards any other`), `cli/test/harness/receipt-wire.test.mjs` (`a receipt the gateway makes verifies over the answer a peer of a run's wrangler dev receives, when the peer asks for the identity coding (RECEIPTS.md §2.1, §2.2.1, amended 2026-12-23)`), `cli/test/harness/run-ends.test.mjs` (`in ${mode} mode the shim is given the run's settings and none of the operator's: its certificates are the run's, and so is the key it checks receipts against`) |
| R.16 | The shim holds the vault proxy's answers to their receipts | **OPEN**: the vault's answers carry none (W.15), so the shim relays them unchecked, with a key or with none (`cloister-ca2582`) |
| R.17 | A shim named a file by `HARNESS_SHIM_RECEIPT_LOG` relays a 2xx answer on `/mcp`, or to a push, whose receipt verifies once the receipt's record is written whole there and its data is on the disk (`fdatasync`): the receipt, the canonical bytes the lease signed, a push's content among them, the status, committed headers and body as they arrived, the key it was checked against and the shim's clock, which V-archival verification accepts. A record it cannot write is answered 500 with no byte of the answer, and every later record is refused, so none follows a line written in part; a part line the file ends in is ended when the shim starts. A run names its shim a file of its own, `harness-receipts/<run id>.jsonl` beneath cloister's state directory, which outlives the run; the run makes the directory readable by the operator alone, and no grant of a confined run reaches it | `lint/test/harness-shim-receipt-log.test.mjs` (`each 2xx whose receipt verifies is kept, with what an auditor checks it against, and relayed`, `an answer whose receipt cannot be kept is answered 500, with no byte of it relayed, and so is each after it`, `records are written whole, a line each, in the order they are given, though the file system writes part of each at a time`, `after a record cannot be written or synced, no later record is written`, `a log that ends in part of a line is given the line's end, and the part stays as written`), `lint/test/harness-shim-registry.test.mjs` (`a push is carried to its end when its client leaves, and its receipt is kept with the request whole`). What a run does with the file: `cli/test/harness/run-variables.test.mjs` (`setup makes the directory runs keep their receipts in, 0700, where the plan names the run's log, and the shim makes the log`), `cli/test/harness/run-ends.test.mjs` (`the receipts the shim kept stay where the run named them, as the shim wrote them, and the run says where once the shim has stopped`), `cli/test/harness/checkout-roots.test.mjs` (`a --repo that holds the directories runs keep their variables and receipts in is refused, and the state directory moves them`) |
| R.18 | A run's gateway publishes the run's authority as its actor, read from the run's variables as the lease gate reads its trust from them (`runAuthority`, `devCa`): the discovery index names its master's fingerprint and key, and the index and the CA bundle its one epoch, issued when the run made it (`DEV_CA_ISSUED_AT_MS`) and never retired, whatever the declaration, `INTERLACE_ACTOR_FP` and TrustStore say, and the CA bundle serves no other epoch. A run's signer whose facts name another actor or epoch signs nothing, and a run whose variables name no authority publishes nothing: each publishing route answers 503 and logs the setting by its name | `test/routes/well-known.test.ts` (`WellKnownInterlaceRoute.handle in a run`), `test/routes/ca-bundle.test.ts` (`CaBundleRoute in a run`), `test/routes/receipt-emitter.test.ts` (`in a run, a signer that answers %s than the run's authority signs nothing: the answer goes unsigned, and the log says why`, `in a run whose variables give %s, the answer goes unsigned, the setting named and its value not repeated`) |
| R.19 | The shim hands on each line of a message but those of the connection it came on (`relayedFields`, `vault/src/relayed-fields.ts`), and each line it writes itself: `Host`, the content's length, the lease's `Authorization` and `X-Signet-*`, and `X-Harness-Authorization`, are the shim's or are not sent, on a request it signs and on one it does not, in custody as in audit, though the harness sends one of the name or names one in its `Connection`. So what the gateway reads as the lease, or as the harness's own credential, the shim wrote, and the harness's credential goes to the vault proxy in audit and nowhere else | `lint/test/harness-shim-relay.test.mjs` (`a request goes on with each line the harness sent, but its connection's and the ones the shim writes`, `an answer goes back with each line the gateway sent, but its connection's, and its content in the coding it came in`), `lint/test/harness-shim-registry.test.mjs` (`each request of a push is signed over what it sends, and its answer relayed once its receipt verifies`, `any other request goes on as its client wrote it, with no lease and no credential, and no certificate is asked for`), `lint/test/harness-shim-surfaces.test.mjs` (`a redirect the gateway answers with is the answer the shim relays: it follows none, and the place it names receives nothing`), `vault/src/__tests__/relayed-fields.test.ts` (`relayedFields`) |
| R.20 | Either end's leaving reaches the other, and ends nothing else. On the vault proxy, and where the registry is read, a harness that leaves ends the shim's request to the gateway, so a call through the vault stops (W.14), and an answer the gateway breaks off breaks off for the harness. On `/mcp`, and for a push, an exchange whose request is whole is carried to its end though the harness has left, so its receipt is kept (R.17), and an answer that breaks off is answered 502 with no byte of it. The shim serves the next request after each | `lint/test/harness-shim-relay.test.mjs` (`a harness that leaves ends the request the shim made to the vault for it, which is no failure`, `an exchange on /mcp is carried to its end when the harness leaves: the receipt is kept`, `an answer that breaks off breaks off for the harness, and the shim serves the next request`, `an answer on /mcp that breaks off is no answer: the harness gets 502 and no byte of it`), `lint/test/harness-shim-registry.test.mjs` (`a blob goes back as it comes, and a client that leaves it ends the request the shim made for it`, `a push is carried to its end when its client leaves, and its receipt is kept with the request whole`) |
| R.21 | The shim takes a request that names it by a loopback name, `Host` being `127.0.0.1`, `localhost` or `[::1]` at any port, and that no web page asked for, which a browser says by `Origin`, whatever it holds, or by a `Sec-Fetch-Site` other than `none`. It answers any other 403 before it reads what is asked, so no certificate is asked for, nothing is signed and nothing is sent, and its answer names no origin that may read it | `lint/test/harness-shim-callers.test.mjs` (`a loopback name is read as Host writes it, at any port, and any other name is refused`, `a request that names the shim by another name is answered by the shim: nothing is signed or sent`, `a browser says a page asked by Origin, whatever it holds, or by Sec-Fetch-Site, unless it is none`, `a request a web page asked for is answered by the shim: nothing is signed or sent`, `a program's request is taken, by each loopback name, and so is an address a person typed`) |
| R.22 | The shim answers the program it was started for alone, a harness or an OCI client | **OPEN**: every program on the machine that reaches its port, another user's among them, is answered as that program is, until a request carries something only it was given (`cloister-ca2582`) |
| R.23 | On the registry the shim signs the requests of a push, and no other: the ones `OCI_PUSH_CLAIMS` lists (`src/manifest/route-claims.ts`), which are the ones the registry's route admits by a lease, so a certificate for a repository signs nothing the registry asks no lease of. The certificate is asked for once a request is whole, and the registry admits a push to a repository the certificate names. Any other request goes on with no lease, though its client sent the lines of one, and no certificate is asked for | `lint/test/harness-shim-surfaces.test.mjs` (`on the registry the requests of a push are signed and owe a receipt, and any other is neither`), `lint/test/harness-shim-registry.test.mjs` (`each request of a push is signed over what it sends, and its answer relayed once its receipt verifies`, `any other request goes on as its client wrote it, with no lease and no credential, and no certificate is asked for`), `lint/test/harness-shim-cert-source.test.mjs` (`a certificate is asked for once the request is whole, however long that takes`), `test/routes/oci-registry-push.test.ts` (`asks a lease of the requests OCI_PUSH_CLAIMS lists, and of no other its claims take`), `gen/test/emit-workerd-code.test.mjs` (`a client that signs no lease pushes an image through the harness shim, to the one repository its certificate names, and anyone pulls it by the digest it was pushed with (ADR-0040, amended three times 2026-12-26)`) |
| R.24 | A kept receipt is vouched for by a key its auditor names, and by none the log holds: `cloister receipts verify` takes the gateway's key, or a saved copy of its discovery index, which names the actor and the key of each epoch, and told neither it checks nothing. A line is a record when it is the text the shim writes for what it holds. A record's receipt verifies as V's audit verifies one (RECEIPTS.md §2.2.2, steps 1 and 2): it names the actor, the key of the epoch it names signed it, and it covers the request and the answer the record holds. None verifies under an epoch the index marks with a compromise notice, and an index that does not say of each epoch whether a notice marks it is refused. What the command says of a record is what its receipt covers, and each line that does not verify is named. It says nothing of whether the log is whole, since a line taken out leaves nothing to find | `cli/test/harness/receipt-audit.test.mjs` (`each receipt the actor signed verifies, and what it covers is said of its line`, `what a record says beside its receipt, its key and when its answer arrived, is not what the check rests on`, `a receipt is refused where the record is not of the exchange it covers`, `a log another key signed is refused whole, and the key the shim held it to is named`, `an index names the actor and each epoch's key, and a receipt is held to the key of its own epoch`, `no receipt is vouched for under an epoch whose key the index says leaked, and the others' are`, `an index that does not say what a check needs of it is refused, and says what is missing`, `the command checks nothing until it is told whose receipts these should be, and says so without the log's own key`, `the command exits 3 when a line does not verify, and says which and why`), `lint/test/harness-shim-kept-receipt.test.mjs` (`a line is read back as the receipt and the exchange it was written from`, ``a line is no record when it is any other text: ${what}``), `gen/test/emit-workerd-code.test.mjs` (`the receipts a shim keeps of this gateway's answers verify by the index the gateway published, once the gateway is gone (ADR-0040, amended 2026-12-26)`) |
| R.25 | A run opens one service of the vault to its peer, the one its harness uses (`applyDevRun`, `src/routes/vault-proxy-route.ts`): that one admits the peer the run's certificates name, and in audit it passes on the credential the harness brings. Every other service is as it is declared, so another's credential, which the checkout's `.env.local` may give the run's gateway, is sent for a backend that names the service (W.21) or for a peer the declaration admits. A run's peer is new each run, so the vault's route refuses it that service unless the declaration admits any peer | `test/routes/vault-proxy-dev-mode.test.ts` (`applyDevRun: the service the run's harness uses admits the run's peer, and in audit sends the harness's own credential on`, `applyDevRun: every other service, and every one where no run gives a peer or dev mode is off, is as it is declared`, `asks the backend's server with the credential the service names, and does not admit the run's peer to that service`), `cli/test/harness/run-variables.test.mjs` (`a run writes every dev-mode name the gateway reads and the binding its harness's service names for its credential, and no other service's`) |

### P. A run's host processes (ADR-0042, amended 2026-12-23, 2026-12-24 and 2027-01-01; ADR-0078 §5, amended 2026-12-26; ADR-0090 §4, amended 2026-12-31)

| ID | Invariant | Test |
|---|---|---|
| P.1 | The shim a run starts is given its port, the gateway's address, what it holds receipts to, the file it keeps them in, and in audit the setting that carries the harness's authorization to the vault, and no other variable (`shimEnvironment`): none names a surface, so it forwards to the two a harness uses | `cli/test/harness/run-ends.test.mjs` (`in ${mode} mode the shim is given the run's settings and none of the operator's: its certificates are the run's, and so is the key it checks receipts against`) |
| P.2 | `cloister-harness` is given the variables its policy keeps that the operator's environment holds, each as it holds it, an empty one included, and no other (`keptVariables`) | `cli/test/harness/run-ends.test.mjs` (`the confinement helper is given the variables its policy keeps that the operator's environment holds, as it holds them, and no other`), `cli/test/harness/environment.test.mjs` (`the kept variables are the names the environment holds, each as it holds it, an empty one included, and no other`) |
| P.3 | Each `wrangler dev` a run starts, the gateway's and each companion's, is given what every harness keeps, `XDG_CONFIG_HOME`, `SSL_CERT_FILE` and `SSL_CERT_DIR` when set and not empty, `TMPDIR`, `TMP` and `TEMP` in the run's directory, a dev registry of the run's own, and `WRANGLER_RUN_SETTINGS`, and no other variable of the operator's; the gateway's is also given `ENV_FILE_SETTINGS` (`wranglerEnvironment`) | `cli/test/harness/environment.test.mjs` (`a wrangler is given the names every harness keeps, wrangler's own configuration's, the certificates' when set, and what the run sets: no other variable`), `cli/test/harness/run-ends.test.mjs` (`each wrangler dev the run starts, the gateway's and a companion's, is given what the run states for it and no other variable of the operator's`), `cli/test/runtime/cli-runtime-boundary.test.mjs` (`launchSession starts the local router as the checkout's wrangler, run by its bin with this Node and named its config and the run's files`) |
| P.4 | The checkout's wrangler, started with that environment on a Worker, serves it, keeps Miniflare's files in the run's temporary directory and records the Worker in the run's registry; a variable Node reads reaches no process, and on Linux each workerd it starts holds no variable of the operator's that the run does not state | `cli/test/harness/run-wrangler.test.mjs` (`a run's wrangler dev serves its Worker with the environment the run states, keeps its files in the run's directories, and holds nothing else of the operator's`) |
| P.5 | Each `wrangler dev` is the package Node resolves from its directory, run by its bin with the Node that runs cloister; a companion directory with none is reported and not started, and a checkout with none refuses the launch. `task cluster:dev` starts the gateway's and notme's so, and skips one with none | `cli/test/dev/wrangler-bin.test.mjs` (`the checkout's wrangler is the package Node resolves there, run by the script its manifest names as wrangler`, `a package installed above the directory is found, as Node finds one, in the nearest node_modules`), `cli/test/harness/run-ends.test.mjs` (`a companion Worker whose directory ${why} is reported, not started, and the run goes on`), `cli/test/runtime/cli-runtime-boundary.test.mjs` (`startLocalRouter refuses a checkout with no wrangler installed, after the safety check, and starts nothing`), `dev/test/cluster-dev.test.mjs` (`a Worker is run by the wrangler installed for its directory, with the Node that runs the launcher, whatever wrangler PATH holds (ADR-0042)`, `a Worker whose directory has no wrangler installed is skipped, and so is one whose wrangler names no command: the plan says what to install, and which variable names another program`) |
| P.6 | Each wrangler cloister starts is named its config: the gateway's, wherever it runs, the checkout's `wrangler.toml` (`checkoutWranglerConfig`), and a companion's the first of wrangler's names that is a file in its directory (`wranglerConfigIn`), none from a directory above; a run reports a companion directory with none, or whose config it cannot read, and starts neither. Named none, the pinned wrangler reads a config from a directory above and follows a redirect file; named one, it reads that one | `cli/test/dev/wrangler-config.test.mjs` (`a directory's config is the first of wrangler's names that is a file there, in wrangler's order`, `a directory that holds no config has none, whatever the directory above it holds, and only its own names are asked`, `the checkout's config is the wrangler.toml git tracks at its root`, `the pinned wrangler, named no config, reads one by its name before its nearness and follows a redirect file; named one, it reads that one`), `cli/test/harness/run-ends.test.mjs` (`a companion Worker whose directory ${why} is reported, not started, its wrangler not looked for, and the run goes on`), `cli/test/runtime/cli-runtime-boundary.test.mjs` (`startLocalRouter names the checkout's wrangler.toml, its port and .env.local to the checkout's wrangler, run by its bin with this Node, and runs the safety check`), `dev/test/cluster-dev.test.mjs` (`a dry run skips notme's Worker when its directory holds no wrangler config, naming the directory, and plans the rest`), `gen/test/emit-workerd-code.test.mjs` (`the build runs the wrangler installed in the checkout, by its bin with this Node, named the checkout's wrangler.toml`), `dev/test/bench-cold-start.test.mjs` (`the bench runs wrangler dev named the checkout's wrangler.toml and .env.local, on port 8787, and an empty file where the checkout holds no .env.local`) |
| P.7 | A Worker whose config is another repository's listens at `127.0.0.1` alone, and so does its debugger, whatever address that config names: a run tells each companion, and `task cluster:dev` each Worker it runs, by flags the pinned wrangler reads before the config (`listenArgs`). One whose wrangler is from before 4.61.0, which takes no flag for its debugger, is told the Worker's address alone | `cli/test/harness/run-wrangler.test.mjs` (`a Worker whose config moves it and its debugger to another address of this host listens at 127.0.0.1 alone when it is told to, as a run tells each companion`), `cli/test/harness/run-ends.test.mjs` (`a companion Worker is told to listen on this host's loopback, whatever its config says, and its debugger too where its wrangler takes the flag: wrangler ${version}`), `dev/test/cluster-dev.test.mjs` (`each Worker is told to listen on this host's loopback, whatever its config says, and its debugger too where its wrangler takes the flag (ADR-0078 §5)`), `cli/test/dev/wrangler-listen.test.mjs` (`wrangler is told to listen at 127.0.0.1, and its debugger too from the first release that takes the flag`, `a program whose version nothing reads is told where the Worker listens alone`) |
| P.8 | What starts the gateway from a cluster directory's files starts the one its `cluster.toml` declares now, or starts nothing and names the command that writes it. Where workerd serves it, `cloister cluster up` and `task serve:local`, both files of `gateway/` are held to what `cluster.toml` and its lock render (`gatewayDrift`); where wrangler does, `cloister run` and its dry run, `cloister dev serve`, `task cluster:dev` and the cold-start bench, the declaration wrangler bundles is (`declarationDrift`). Each asks before it makes or starts anything. `task image:run` renders the files first. A `wrangler deploy` or a `docker run` by hand is not asked | `cli/test/cluster/gateway-drift.test.mjs` (`an edit the declaration states makes it stale until it is generated again, and one no file of gateway/ states makes none stale`, `an edit the workerd config alone states makes that file stale, which wrangler does not serve`, `a file of gateway/ that is not there is as stale as another`, `this repository's tasks that start a gateway beside its bundles, or run its image alone, render gateway/ first`), `cli/test/cluster/compose-up.test.mjs` (`up refuses each file of gateway/ that cluster.toml does not render now, before the engine is asked anything, and starts one generated again`), `cli/test/harness/served-declaration.test.mjs` (`a run and its dry run refuse a declaration cluster.toml does not render now, and nothing is made`, `a run and its dry run refuse a lock that is not cluster.toml's, whose backends the gateway would serve`, `an edit that changes nothing the gateway serves stops neither`), `cli/test/dev/cli-dev.test.mjs` (`dev serve builds and starts nothing where the declaration its Worker serves is not what cluster.toml renders now (ADR-0090 §4)`), `dev/test/cluster-dev.test.mjs` (`the run stops where the declaration its gateway would serve is not what cluster.toml renders now, and so does a dry run (ADR-0090 §4)`), `dev/test/serve-local.test.mjs` (`task serve:local starts nothing where gateway/ is not what cluster.toml renders now, or the gateway's code is not built, and says each (ADR-0090 §4)`), `dev/test/bench-cold-start.test.mjs` (`no run starts where the declaration the gateway would serve is not what cluster.toml renders now (ADR-0090 §4)`) |
| P.9 | The port of each Worker that wrangler serves for cloister answers as the Worker alone: wrangler's local explorer, which reads and changes each store a Worker is bound to and asks for no credential, is off, and so is the record it shows of past requests, where the URL of each `fetch` a Worker makes stands whole (`explorerSettings`). A run turns both off for the gateway and each companion, whatever the operator's environment holds; `cloister dev serve`, `task cluster:dev` and the cold-start bench do unless the shell that starts them turns them on | `cli/test/harness/run-wrangler.test.mjs` (`a Worker's port answers as the Worker alone under the environment a run states, and wrangler keeps no record of its requests, where it does both when it is asked to`), `cli/test/harness/environment.test.mjs` (`a wrangler is given the names every harness keeps, wrangler's own configuration's, the certificates' when set, and what the run sets: no other variable`), `cli/test/runtime/cli-runtime-boundary.test.mjs` (`startLocalRouter has the Worker's port answer as the Worker alone, unless the shell it is given turns wrangler's explorer on`), `dev/test/cluster-dev.test.mjs` (`each Worker's port answers as the Worker alone, unless this shell turns wrangler's explorer on (ADR-0042, amended 2027-01-01)`), `dev/test/bench-cold-start.test.mjs` (`a run is the wrangler installed in the checkout, started there`) |
| P.10 | A gateway that runs under compose serves what `cluster.toml` declares once `cloister cluster up` has run again, and one on Kubernetes once what `cloister cluster k8s` writes has been applied again. It reads both files of `gateway/` as it starts, and neither compose nor Kubernetes makes a gateway anew for a file that it mounts. So the digest of the two (`servedDigest`) goes where each does look: `up` records it in a label of the gateway's container, and `cluster k8s`, which writes the two as a ConfigMap, in an annotation of the gateway's pods, in the copy of its manifest that is applied. It refuses a manifest that gives the gateway anything else to read there, or that has a Pod or a ReplicaSet run it, which would go on with the pod it has. The gateway itself compares what it reads with neither | `cli/test/cluster/gateway-drift.test.mjs` (`what the gateway serves has one digest, which an edit that either file of gateway/ states changes, and no other (ADR-0090 §4)`), `cli/test/cluster/compose-up.test.mjs` (`up records what the gateway serves on its container, by which compose makes it anew once that has changed, and says so (ADR-0090 §4)`), `cli/test/cluster/manifest-gateway.test.mjs` (`cluster k8s writes what cluster generate writes into gateway/, whole, before the manifest that has it, whatever gateway/ holds`, `the copy of the gateway's manifest says by one digest what it serves, which an edit of a route changes, and no other bundle's does`, `a manifest that gives the gateway something else to serve, or would keep its pod, is refused, with what to write`). The `compose-serves` CI job (`task smoke:compose-serves`) takes a route out under a gateway that runs, and asks for it before and after. The `lowered-gateway` CI job (`task smoke:lowered-gateway`) does so on a kind cluster, where a second apply with nothing changed leaves the gateway its pod |

## 12. Doubt-but-not-disproval check

For the careful reviewer who scans the ADRs and the code and walks
away with confidence, the following statements appear true at first
read but require qualification. Each was read against the code again on
2026-12-29. A seventh, that BlobStore waited for a hardening pass, went with
the pass (`cloister-960f68`).

1. **"Replay defense via nonce window."** The ledger knows a request by the
   key that signed it and its nonce, so a request is admitted once per key,
   whatever certificate it comes with (§11 rows M.1, M.2 and M.5). It forgets
   a nonce in time (row M.3). By then the request's timestamp is past the skew
   bound, and that refuses it (row T.1). **So the defence is the ledger and the
   skew bound together**, and `lint:timing` holds how long a nonce is kept to
   twice the bound or more (row M.4).

2. **"Attestation rows written inside the same SQL transaction as the
   underlying state change."** ADR-0007's first text. **Not since ADR-0012
   split the stores:** a bead and its attestation are in two Durable Objects,
   and no transaction spans them. What holds is an order. A bead is kept where
   no tool reads it until the trust store has its attestation (§11 row H.8),
   and a tool of another server's is asked once the request for it is recorded
   (row H.9). So a reader finds no bead that has no record, and a record may
   name a bead that no tool shows yet.

3. **"Silence is evidence" (§13.2).** The amendment text reads as if this
   is a global property of the trust state. **It holds of the counter chain**,
   which every request the gate admits advances before it is dispatched. **Of
   the attestation chain it holds for the calls the gateway attests:**
   `bead_create`, and the tools the `/mcp` route names (§11 rows H.8, H.9 and
   H.13). A call of any other tool shows in the counter alone. An attestation
   that has not landed yet is not silence: the peer's page shows it as pending
   (row H.4), and the trust store's alarm tries it until it lands (row H.6).

4. **"notme is on the cool path, not the hot path."** True for cert
   *signature* verification (offline, pure crypto). **For revocation, the
   gateway asks notme again after 4 minutes**, and refuses a bundle issued more
   than 5 minutes ago (§11 rows C.1 and C.12). So a revoked cert is accepted
   for up to 5 minutes after the authority issued the last bundle that named it
   current. The amendment is explicit; readers skipping the amendment get a
   wrong picture from the original prose.

5. **"The same crypto artifact ports across substrates" (ADR-0009).**
   True for the verifier kernel. **The trust assumptions around it are
   workerd-specific.** Service-binding-as-capability, DO singleton,
   env-binding integrity all change off-platform (§10). The CA bundle rests on
   none of them any more: its signature, its age and its order are checked,
   whatever brought it (§11 rows C.5, C.12 and C.13).

6. **"BeadStore is bundle-layer; TrustStore is hypervisor-layer."**
   Correct per ADR-0011's three-criterion test. **It does not say that nothing
   BeadStore does reaches TrustStore.** The bead's store hands the attestation
   over itself (`writeBead`; ADR-0012, amended 2026-12-26), as the orchestrator
   gave it after the lease check. Both are Durable Objects of the gateway's own
   Worker, and TrustStore's methods are reached through its binding alone (§11
   row T.2), which no other bundle holds.

## 13. What this model does NOT yet defend

The first list, drafted 2026-05-09, ranked 9 items. The [status update of
2026-05-10](#status-update-2026-05-10--most-gaps-closed) maps those that had
closed to their beads, and [§11](#11-test-contract) has the detail, row by row.

### Still not defended (current list)

Each row of §11, §13 and §20–§22 that says **OPEN** names an invariant that
nothing holds yet, or not all of it, and the work that closes it.
`task lint:test-contract` counts them. A row of §15 or §17 says so in its
**Status**.

One thing has no row, as of 2026-12-29: there is no second gateway. §13.2's
"silence is evidence" claim is about chains whose hashes any implementation can
compute. The interlace-spec says how, and a Python implementation of it agrees
with version 0.1.0's vectors in CI. It keeps no chains, so nothing yet compares
two gateways' over the same requests.

### Closed since the original list (for the audit trail)

The original §13 items 1-8, all closed by 2026-05-10, and what has closed
since:

| Original item | Bead | §11 rows |
|---|---|---|
| 1. Replay defense | `cloister-c5c846` | M.1, M.2, M.3 |
| 2. Bundle signature verification | `cloister-c614ae` | C.5 |
| 3. Cross-DO retry policy | `cloister-c6d378` | H.2, H.3, H.4 |
| 4. Counter-write race | `cloister-c66fea` | T.10 |
| 5. Critical unknown extension | `cloister-c71977` | C.6 |
| 6. Constant-time error path | `cloister-c7a184` + `cloister-bdef0c` | D.3 + D.1/D.2/D.4/D.5 |
| 7. Counter monotonicity + chain integrity | `cloister-c75da6` | T.3, T.4 |
| 8. Server clock skew bound | `cloister-c7e3e3` | T.1 |
| 9. seen_nonces / lease_counter atomicity gap (§6.2.8) | `cloister-ee51b8` | (composed inside `TrustStore.verifyLeaseAndAdvanceChain`; parity tested against `interlace-spec/0.1.0/test-vectors/lease-counter.json`) |
| The encoding a certificate is admitted in (§6.1.5), closed 2026-12-26 | `cloister-ca2582` | C.11, M.5 |
| 10. Disclosure 404 cross-peer timing oracle (§9.4.b) | `cloister-1c42ae` | `TrustStore.peerHasChain` (constant-cost SELECT 1...LIMIT 1 across both attestation tables); pre-fix 17× delta → post-fix delta ≤ workerd `performance.now()` quantization. Test: `test/trust-store.test.ts` (`returns the same boolean shape regardless of chain length (constant-cost contract)`). The timing is measured by `bench:disclosure` (`dev/Taskfile.yml`), which no gate runs. |
| Prompt-injection demo | `cloister-74ce00` | `test/security/prompt-injection.test.ts`, with the gateway as the vault's caller. A bundle that asks the vault itself is §20's |
| Performance characterization | `cloister-747d98` | None: [`docs/perf/`](../perf/README.md) has the measurements |
| 11. Tool name with embedded colon (§6.3.4, 2026-12-23) | `cloister-ca2582` | L.15 (interlace-spec 0.2.0-draft SCOPES.md: a value's `:` is written `%3A`, and no prefix of a scope's text is compared) |

### 13.4 Cross-DO atomicity audit (2026-05-10)

After §6.2.8's gap was discovered, an audit walked every place in the
codebase where two state-mutating writes could span DOs. Findings:

| Site | Pattern | Status |
|---|---|---|
| **Lease pipeline** (`lease-middleware.ts` → `seen_nonces` + `peer_lease_counters`) | Two cross-DO RPCs (singleton `TrustStore`, sequential). **HAD the gap.** | **CLOSED** — `cloister-ee51b8`, one transactional RPC. |
| **Bead writes** (`bead_update | close | comment`, and `bead_create` with the gate off) | Intra-DO only (BeadStore), each write one transaction: one SQL statement, or for `bead_comment` the comment and the bead's `updated_at` together (`transactionSync`). A write that names a bead the store does not hold writes nothing. The write itself has no cross-DO concern. With the gate on, a call of one of the first three is attested around it, as the next row but one says. | n/a |
| **Peer attestations** (`peer_attestations` row write keyed by content digest from BlobStore) | Designed for cross-DO failure: idempotent BlobStore `put`; the bead staged in its store, with the write it is owed, until TrustStore has that write; and TrustStore's queue of the writes its chain did not take, `pending_attestations` (per cloister-c6d378). Each store's alarm drains its own (ADR-0012, amended 2026-12-24 and twice 2026-12-26). The §8 dangerous case ("3 succeeds, 4 fails") leaves a staged bead, which no tool shows. | **CLOSED 2026-05-10** — `cloister-492c08`, and where the gateway ends between two stores, 2026-12-26 (H.8). The ADR-0012 handoff is now load-bearing in production at `src/routes/bead-create-orchestrator.ts`, wired into `McpEdgeRoute.callTool` for `tools/call bead_create`. Pre-cloister-492c08 the orchestrator was test-only; production was a single intra-DO INSERT. End-to-end smoke at `test/security/disclosure-attestation-smoke.test.ts` confirms BlobStore digest = BeadStore.content_hash = peer_attestations.content_hash. |
| **Attested calls** (`attested-call.ts` → BlobStore, TrustStore, the tool's backend, BlobStore, TrustStore), a call of `bead_update`, `bead_close` or `bead_comment` among them, and of each of rosary's tools that writes a bead | Cross-DO and cross-server. The record goes around the call: the request's bytes and their row, then the tool, then the answer's bytes and their row. Each of the four writes is idempotent. One that fails before the tool refuses the call with nothing asked; one that fails after it refuses the call and says that the tool was asked. A run that ends between leaves the first row, which says so (ADR-0012, amended 2026-12-27). | **CLOSED 2026-12-27** — H.9. |
| **Disclosure endpoint** (`GET /interlace/peers/{fp}`) | Read-only. No writes; atomicity n/a. | n/a |
| **CredentialVault** (`putCredential`, `proxyRequest`) | Intra-DO writes only (the vault DO writes its own SQLite). The vault → upstream HTTP fetch is downstream of the read but not a state mutation in cloister. | n/a |
| **BlobStore** (`put`, and the registry's uploads) | Intra-DO writes only, each in one transaction (`transactionSync`): a blob's one row, or for a blob over 1 MiB its chunks; a part of an upload, with the turn its request takes. An upload's commit checks its bytes against the digest and writes the blob's rows in one synchronous step. Idempotent by content addressing per ADR-0003. | n/a |
| **Registry push** (`oci-registry.ts` → BlobStore, TrustStore, BlobStore) | Cross-DO, each write idempotent: a blob's commit (or a manifest's `put`), then that the repository holds it (`registry_blob_membership`, and a manifest's tag), then the end of the blob's upload. No read finds content its repository is not recorded to hold, and an upload ends once that is recorded, so the request that failed completes the push when it is sent again. A manifest's push first asks which of the contents it names its repository holds; no row is ever removed, so the answer stands when it writes. The 201 follows the last write (ADR-0029, amended 2026-12-25). | n/a |

**Every cross-DO state-mutating hop in the inventory above is
fault-injection-tested** at `test/security/cross-do-recovery.test.ts`,
which since cloister-492c08 drives the PRODUCTION orchestrator
(`src/routes/bead-create-orchestrator.ts`) rather than a test-only
inline pipeline, and an attested call's four at
`test/routes/attested-call.test.ts`, through the edge. New cross-DO
sequences MUST add a corresponding test
case before landing. A test makes a store's write fail at its table, by a
trigger that refuses the row (`refuseRows`, `test/helpers/refuse-rows.ts`),
so the stores and the orchestrator run the code a deployment runs. The
gateway's code reads no property of the global object, where a test could
otherwise leave it a path of the test's own
(`lint/test/gateway-globals.test.mjs`).

Coverage today (cloister-fff647 + cloister-3dd355 + cloister-492c08):

| Hop faulted | What holds | Test |
|---|---|---|
| `TrustStore.applyAttestation`: the chain does not take the row | The write waits in `pending_attestations`, whole, and the bead is shown; the store's alarm lands the row its write would have made; chain integrity preserved (no fork) | `test/security/cross-do-recovery.test.ts` (`full pipeline: step-3 fault → pending row → alarm → attestation lands`) and `test/routes/bead-create-orchestrator.test.ts` (`a write the chain's table refuses waits, whole, and the row the store's alarm lands is that write's`) |
| `TrustStore.applyAttestation`, its object reset under the call, or its answer lost | The call is made again through a stub of its own, and the write makes one row | `test/trust-store.test.ts` (`makes a call that fails with its store's object again, through a stub of its own` and `writes one row where the first call's landed and its answer was lost`) |
| `TrustStore.applyAttestation`: the store takes neither row | The call is refused, and names the bead, which no tool shows; its store's alarm shows it once TrustStore has its attestation | `test/security/cross-do-recovery.test.ts` (`fault-at-TrustStore: neither row is taken, no tool shows the bead, and its store's alarm shows it once one is`) and `test/routes/bead-create-orchestrator.test.ts` (`refuses the call, -32603, when the trust store takes neither row, and names the bead: no tool shows it until the trust store has its attestation`) |
| `BeadStore.show` (the last hop) | The attestation stands, and no tool shows the bead; its store's alarm shows it, and the chain gains no second row | `test/security/cross-do-recovery.test.ts` (`fault-at-BeadStore.show: the attestation landed, no tool shows the bead, and its store's alarm shows it with no second row`) |
| `BlobStore.put` (step 1, first hop) | No row is written in any store after it; a request the store took before it refused the bead is held, and no row names it; retry of bead_create lands a fresh end-to-end pipeline | `test/security/cross-do-recovery.test.ts` (`fault-at-BlobStore.put: no downstream writes; retry recovers full pipeline`) and `test/routes/bead-create-orchestrator.test.ts` (`refuses the call, -32603, when the store does not take the request: no store after it is reached and no row is written` and `refuses the call when the store takes the request and not the bead: the request is held, and no row names it`) |
| `BeadStore.writeBead`: the store does not stage the bead | No bead, shown or staged, and **TrustStore was not asked** (short-circuit invariant, read from the calls each store got); retry produces a fresh bead row + attestation | `test/security/cross-do-recovery.test.ts` (`fault-at-BeadStore.write: idempotent BlobStore landed; no TrustStore write; retry recovers`) and `test/routes/bead-create-orchestrator.test.ts` (`refuses the call, -32603, when the bead's store does not take the row: the store after it is not reached, and no row is written`) |
| A blob's push: `BlobStore.commitUpload`, `TrustStore.recordRegistryMembership`, `BlobStore.dropUpload` | The push is not answered 201. No read finds the blob until its repository is recorded to hold it. The same finalize, sent again, completes the push, and one more finds no upload | `test/security/cross-do-recovery.test.ts` (`a blob's push that fails at $write is completed by the same finalize, sent again`) |
| A manifest's push: `BlobStore.put`, `TrustStore.recordRegistryMembership`, `TrustStore.upsertRegistryTag` | The push is not answered 201. No read finds the manifest until its repository is recorded to hold it, nor by its tag until the tag is written. The same push, sent again, completes it | `test/security/cross-do-recovery.test.ts` (`a manifest's push that fails at $write is completed by the same one, sent again`) |
| An attested call, before the tool: `BlobStore.put` of the request, `TrustStore.applyAttestation` of its row | The tool is not asked, the call is refused (-32603), and nothing is recorded | `test/routes/attested-call.test.ts` (`%s: the tool is not asked, and nothing is recorded`) |
| An attested call, after the tool: `BlobStore.put` of the answer, `TrustStore.applyAttestation` of its row | The call is refused (-32603), and says that the tool was asked and which bead it named. The request's row stands | `test/routes/attested-call.test.ts` (`%s: the client is told that the tool was asked, and which bead it named, and the request's row stands`) |
| An attested call's row, which the chain does not take | The write waits in `pending_attestations`, whole, the call goes on, and the store's alarm lands it | `test/routes/attested-call.test.ts` (`a row the chain does not take waits, whole, the call goes on, and the store's alarm lands it`) |
| end-to-end happy path | Disclosure chain contains an attestation referencing the orchestrator's BlobStore digest; BlobStore.get(digest) round-trips to the canonical bead bytes; BeadStore row carries the same content_hash. A third party that holds the authority's master key and reads the page under a lease of its own checks the row by interlace-spec 0.2.0-draft `DISCLOSURE.md` §5: the request the row's signature covers is the call the peer sent, the one its receipt commits to, and the counter record is that request's step | `test/security/disclosure-attestation-smoke.test.ts` (`a third party checks the row bead_create wrote from the peer's page: the page is the gateway's, the row's request is the call the peer signed, and content_hash links BlobStore ↔ BeadStore ↔ disclosure`) |

**Net**: the audit found exactly one missed case (the lease pipeline,
now closed). The structural pattern for new cross-DO writes is
ADR-0012's content-addressed handoff; future code should default to
that pattern rather than introducing new "two sequential RPCs without
shared transaction" sites.

## 13.5 Sessionless protocol (SEP-2575 + SEP-2567)

ADR-0015 Phase 2 (`cloister-a35fdb`) added support for the MCP
sessionless protocol: clients sending the `MCP-Protocol-Version` HTTP
header bypass the `initialize` handshake entirely, declare their
`clientInfo` / `clientCapabilities` / `protocolVersion` inline in a
`_meta` block on every request, and discover server capabilities via
`server/discover` rather than `initialize`.

SEP-2575 §"Security Implications" warns:

> Without a session handshake, every request must be independently
> authenticated and authorized. Implementations MUST ensure that
> authentication is not bypassed by the removal of the initialization
> phase.

### Disposition: **no change required at the auth layer**

The cloister lease pipeline (§6 above) was designed independently of the
MCP protocol-version concept. Every `POST /mcp` request carries its own
lease envelope (cert + sig + ts + nonce in the Authorization-family
headers) and is verified end-to-end against the pinned master pubkey
before the request reaches `dispatch()`. Specifically:

| Property | Legacy path | Sessionless path | Same? |
|---|---|---|---|
| Cert chain verify (§6.1) | Per-request | Per-request | yes |
| Request signature verify (§6.2) | Per-request | Per-request | yes |
| Scope enforcement (§6.3) | Per-request | Per-request | yes |
| Replay defense via `seen_nonces` (§6.2.8) | Per-request | Per-request | yes |
| Counter chain advance (§7) | Per-request | Per-request | yes |

The `initialize` handshake was never load-bearing for auth — it carried
no cryptographic state (no session key derivation, no MAC), only the
protocol-version negotiation and a server-issued `Mcp-Session-Id` used
for transport bookkeeping. Removing it changes nothing in the threat
model's seam diagram (§3).

The `handlePost` flow in `src/routes/mcp.ts` reflects this by running
the same lease pipeline before *any* dispatch, regardless of whether
`MCP-Protocol-Version` is present. The sessionless branch enters
`dispatch()` with the same `VerifiedLease` the legacy branch produces;
the `bead_create` orchestrator (§8) operates identically across both
paths.

### What changed (informationally)

- The `Mcp-Session-Id` header is no longer used in sessionless mode and
  is explicitly recorded as a violation by the Phase 0 fixture's
  `mode: "next"` if a client sends it (SEP-2567 removed sessions). This
  has no auth consequence — the header was never authenticated.
- `server/discover` is a new RPC, routed through the same `handlePost`
  lease gate. `subscriptions/listen`, the revision's stream of
  notifications, is a method the gateway does not implement, since it
  delivers none: like any method the gateway does not serve, it needs a
  valid lease alone (interlace-spec 0.2.0-draft SCOPES.md §4.1), and the
  dispatcher answers it with `MethodNotFoundError` (ADR-0015, amended
  2026-12-23). No new seam.
- A request whose `_meta.io.modelcontextprotocol/protocolVersion`, which
  MCP's `RequestMetaObject` requires, names a revision other than the
  `MCP-Protocol-Version` header's is refused with `HeaderMismatchError` and
  HTTP 400 (SEP-2243). This is a wire-format check, not an auth check.

### When a message is read

The gate reads a request's body once it admits the certificate, and checks the
signature over it, and the edge reads the message then (ADR-0053, amended
2026-12-28), before the scope is checked. So a client the gate has not admitted
is told what every other such client is told, whatever its message holds: the
edge reads nothing of it before the gate, beyond whose page asked (§6.7).

A message is read as its client's revision defines it (ADR-0015, amended
2026-12-23): a sessionless one by MCP's 2026-07-28 schema, its envelope and
then the message MCP defines for its method; a legacy one by JSON-RPC 2.0. A
message that is none is refused there, as a request whose routing headers
disagree with its body is (§13.11), and is counted as no call (§11 row L.42).

What its sender is answered is a function of the message and the vendored
schema, both of which it holds: every method MCP defines is read by its
definition whether the gateway serves it or not. So the refusal says nothing
of which methods the gateway serves to a client whose lease would not list
them (`answers a method it does not serve as one it serves, and a client the
gate refuses the same whatever it asks`, `test/contracts.test.ts`). A refusal
names one problem of the message, its first, bounded (`definitionRefusal`,
`src/backends.ts`), so what the edge writes for a refused message is bounded
however many problems the message holds.

A notification, a message with no `id` member (JSON-RPC 2.0 §4.1), is gated
as a request is and is never dispatched (ADR-0015, amended 2026-12-23). One
the gate refuses gets the gate's refusal, so leaving a message's `id` out
reaches nothing the gate did not admit. One it admits is accepted with 202 and
no body, and its receipt commits to that answer (RECEIPTS.md §2.1, §2.6). It
needs a valid lease alone, whatever its method (interlace-spec 0.2.0-draft
SCOPES.md §4.1), so any certificate the gate admits may send one. What it does
is the gateway's own state, for the peer the lease names: on the legacy
revision, `notifications/roots/list_changed` forgets the roots the gateway
holds for that peer, and tells each upstream it proxies that they changed.

### Adversary model deltas

| Adversary capability | Legacy mitigation | Sessionless mitigation | Delta |
|---|---|---|---|
| Skip auth by skipping `initialize` | n/a — every request is checked | n/a — every request is checked | none |
| Spoof an `Mcp-Session-Id` to impersonate a peer | Session id was a transport bookkeeping value; auth was the per-request signature | n/a — sessions removed | sessionless path is strictly simpler (one fewer header to consider) |
| Downgrade a sessionless client to legacy to bypass new auth bits | n/a — auth bits are identical across paths | n/a — auth bits are identical across paths | none |

The conclusion above also implies: any future auth-tightening landed on
the legacy path (e.g. a replay window narrowing) automatically applies
to the sessionless path because both share `handlePost`.

### Outstanding: protocol-version oracle

A pedantic concern: cloister advertises its `supportedVersions`
in the `server/discover` response, which is reachable pre-auth with the
gate off (dev mode with no authority, ADR-0053) and post-auth otherwise. In production
the advertisement is gated by the lease pipeline. No oracle leak.

## 13.11 MCP routing headers (SEP-2243 / cloister-da49a6)

MCP 2026-07-28 requires `Mcp-Method` and `Mcp-Name` headers on Streamable
HTTP POST so intermediaries can route and meter without parsing bodies.

**The adversary.** The request signature (§6.2, `canonicalRequestBytes`)
covers `method\nurl\nts\nnonce\nbody` — the routing headers are NOT
signed. An on-path attacker, or a misbehaving intermediary, can rewrite
`Mcp-Method: tools/call` → `tools/list` (or `Mcp-Name`) without
invalidating the signature. If any component routes, meters, or gates on
the header while the need (§6.3, `requestNeed`) is read from the
body, one request is ROUTED as one method and SCOPE-CHECKED as another.

**Disposition: headers are advisory; the signature covers what decides.**

1. Every trust and dispatch decision derives from the signed body. The
   headers never feed `requestNeed`, the gate, counters, or
   receipts.
2. If a routing header is present and disagrees with the body, the edge
   rejects with the spec's `HeaderMismatchError` (-32020) once the body's
   signature verifies — no need derived, no counter write, no
   TrustStore RPC for a request that lies about itself
   (`validateMcpHeaders`, src/routes/mcp.ts; pinned by test: its sender
   reads -32020 and no call is counted, and a caller with no lease reads
   -32001, §11 row L.42). The headers are held to a message the edge has
   read: one that is no request MCP defines is refused first (§13.5, "When a
   message is read").
3. Absence is tolerated. The headers are a client obligation; rejecting
   their absence buys no trust because the body is signed either way,
   and would break legacy clients for nothing.
4. Outbound, cloister derives `Mcp-Method`/`Mcp-Name` FROM the body at
   the single choke point that writes each request and notification it
   sends an MCP upstream (`messageInit`, src/mcp-client.ts), which the
   proxy leg and every `tools/call` with no session (`upstreamToolCall`)
   send through. Cloister must never be the lying intermediary its own
   edge rejects.

The alternative — signing the headers into the canonical bytes — was
considered and rejected: it changes the wire format at the notme seam
(ADR-0007 cert/signing amendment) to protect data that carries no
decision weight once rule 1 holds. Revisit only if a future component
must act on the header where the body is unavailable (e.g. body-blind
WAF metering that must be trusted, which today it is not).

## 13.12 MRTR retry semantics (SEP-2322 / cloister-db14c3)

MCP 2026-07-28 replaces server-initiated requests with Multi Round-Trip
Requests: a server returns `resultType: "input_required"` carrying
`inputRequests`, and the client RETRIES THE ORIGINAL REQUEST with
`inputResponses` attached. This section fixed the trust semantics before
cloister carried any of it. The gateway now carries an upstream's request to the
client that called it, and the client's answer back (ADR-0015, amended
2026-12-26). No tool cloister serves itself asks for input.

### Replay defense composes by construction

The retry body differs from the original (it gains `inputResponses`), so it
must be freshly signed with a fresh nonce, and `seen_nonces` (§6.2.8) never
sees a duplicate. That is the good case — but it holds only while nonce
reuse stays rejected. Both halves are pinned as a PAIR in
`test/helpers/signed-request.test.ts`: a properly re-signed retry PASSES
(proving the harness can produce a valid retry at all), and a retry reusing
the original nonce is `ERR_REPLAY`. Without the first, the second would
prove only that something rejected something.

**Rule: a retry is a new request.** No implementation may introduce a
nonce-reuse allowance for "the same logical call".

### Attestation semantics: one logical operation, two attested calls

§13.2 attests on every authenticated call, and receipts emit on 2xx — and an
`input_required` interim result IS a 2xx. So one logical tool call that goes
through an MRTR round produces TWO attestations and TWO receipts.

**Disposition: that is correct, and deliberately not collapsed.** Each wire
crossing was separately authenticated, separately scope-checked, and
separately advanced the counter chain; the audit record should show what
actually crossed the boundary, not a reconstructed logical view. Collapsing
them would mean either suppressing an attestation for an authenticated call
(breaking §13.2's "every authenticated call" invariant, and creating a state
where a peer's counter advanced with no attestation to explain it) or
back-dating the second onto the first (falsifying when the client supplied
the input).

Correlation, when a consumer wants the logical view, rides the spec's own
hook: servers encode their own identifier in `requestState` (the mechanism
the spec names after removing `elicitationId`). That is a presentation
concern for a disclosure consumer, not a change to what is attested.

### What the gateway carries, and what it seals

An upstream sees one client, the gateway. What a `requestState` it is given back
is good for is its own to say, but it cannot say whose it is, since it is told of
no peer. Two peers of one gateway are one client to it.

**The adversary** is a peer with a lease of its own that has come by another
peer's state, from a log or a shared transcript. It calls the tool with that
state and answers of its own, and goes on with the other's call.

**Disposition: the gateway seals what it hides.** The state a client gets is
the upstream's behind a MAC over it, the peer it is given to and the tool that
wrote it (`src/routes/sealed-text.ts`). A call that brings a state is refused
before any backend is asked unless its seal is that of the peer the lease names
and the tool called. The refusal is one for every state the gateway cannot take
back, so it does not say whether a state was ever good. TrustStore makes the key
from the platform's random bytes, keeps it, and uses it there
(`src/storage/seal-key.ts`): no caller reads it, and no setting holds it.

What the seal does not hold is the upstream's to hold, as it is with no gateway
between: whether a state is still good, whether it was used before, and whether
the arguments are those it was written for.

**A request for input is the upstream's words, shown to a person or a model.**
The gateway passes one on only where the client declared, on that call, that it
takes one of its kind, and says nothing for it: the client asked one tool, by
name, and the request is that tool's answer. Which server asks is the client's
to show, and it sees one server, the gateway, with the tool's name. A client
that shows the gateway alone shows a person less than it knows.

| # | Invariant | Test |
|---|---|---|
| 13.12.1 | A `requestState` reaches the tool that wrote it from the peer it was given to, whole, and no other: another peer's, another tool's, a changed one and one the gateway did not write are refused with one answer before any backend is asked | `test/routes/input-requests.test.ts` (`reaches the client that called it as the tool wrote it, and the client's answers reach the tool, with the tool's own state`, `is taken back from the client it was given to, for the tool that wrote it, and from no other client or for no other tool`, `is taken back as it was given, and as nothing else`, `is not taken back by a gateway that did not give it` and `is no other client's where the two clients' names, the tool's and the states read as one text`), `gen/test/emit-workerd-code.test.mjs` (`a tool's request for input reaches the client that called it, and the client's answer the tool, over two runs of the gateway (ADR-0015, amended 2026-12-26)`) |
| 13.12.2 | The key of the seal is one, TrustStore's own: made there at random, kept when the store starts again, and no other store's | `test/storage/seal-key.test.ts` (`is made by the store the first time it is asked for, one for two calls that arrive together, or for a check that comes first`, `is kept when the store starts again, so a seal it gave holds`, `is each store's own, so another store's seal does not hold` and `is one: the table takes no second, and none of another length`) |
| 13.12.3 | An upstream is told the `elicitation`, `roots` and `sampling` the client declares on the call, and nothing else of the client; the calls of a client on the legacy revision, and what the gateway asks for itself, declare none | `test/routes/input-requests.test.ts` (`is what the client declares that takes a request for input, as the client wrote it, and nothing else of the client`, `is that it takes none, when the client declares none, or is on the legacy revision, whatever its call holds` and `is that it takes none, when the gateway asks for itself`) |
| 13.12.4 | A result that asks for input is written to a client only if MCP defines it, it carries requests or a state, and the client declared on that call that it takes each kind of request in it | `test/routes/input-requests.test.ts` (`is refused, and none of it passed on, when the client did not declare on the call that it takes its kind`, `is refused to a client on the legacy revision, which has no result that asks` and `is held to what the client declared whichever kind of backend it comes from`), `test/backends.test.ts` (`refuses the whole of a result when one of its requests is of a kind the client did not declare`, `refuses one that carries neither requests nor a state` and `refuses one MCP does not define, naming where`) |
| 13.12.5 | A call that brings answers or a state is refused, and nothing runs, unless its tool can have asked: `bead_create` with either makes no bead | `test/routes/input-requests.test.ts` (`is refused before a backend of another kind is asked, and runs when it brings none`, `is refused before an upstream on the legacy revision is asked` and `is refused before bead_create makes a bead, and makes one when it brings none`), `test/manifest/mcp-proxy-dynamic.test.ts` (`carries no answer to an upstream it has found to be on the legacy revision, and asks it nothing`) |
| 13.12.6 | The call that brings the answers is a request of its own: its lease is checked, a nonce used before is refused, its peer's counter advances, and its answer carries a receipt | `test/routes/input-requests.test.ts` (`is answered by a call of its own: a lease admits it, its peer's counter moves, and its answer carries a receipt`), `test/helpers/signed-request.test.ts` (`a properly re-signed retry (fresh nonce) passes` and `a retry reusing the original nonce is rejected`) |

### Orchestrator re-entry

`bead-create-orchestrator` runs the ADR-0012 handoff. A run makes the bead's
id, then puts its bytes in BlobStore, and `beads.content_hash` links the row to
those bytes.

**Rule: `input_required` must never be returned from inside the
orchestration.** If cloister ever interrupts a `bead_create`, it interrupts
BEFORE step 1 or not at all. Each step of one run can be made again with one
result, but the retry of an interrupted call is another run, with an id of its
own, so it would write a second bead beside the first. Interrupting before
step 1 costs nothing: no state has been written, and the retry is an ordinary
first attempt.

## 13.13 The servers that read and write the workspace: mache and ley-line-open's daemon (ADR-0075 §21)

Both are given the workspace and serve MCP at a port. The gateway checks the
lease of each call it hands on. This section is of the hop after that check.

| Aspect | Detail |
|---|---|
| **Attack** | A program that reaches mache's port (7532) or the daemon's (8384) calls their tools with no lease. They read the workspace, and `write_file` and `propose` write it. |
| **Mitigation** | Who reaches the port is the perimeter, as for rosary's (§13.8.1). mache asks its caller for no credential. The daemon asks for a token by default, and is started with that check off, since nothing gives the gateway one. Under compose each port is on one network, made for the gateway's connection to it, and is published on no address of the host (ADR-0075 §6, §21; ADR-0091). Each server is given the workspace and nothing else of the host's, and runs as its owner, so what it may write there is what that user may (ADR-0078 §3). |
| **Residual risk** | A Worker in the gateway's workerd that leaves its V8 sandbox dials what that process dials. On an operator's own machine (`task serve:local`, `task cluster:dev`) every program of that machine reaches both ports. |
| **Test ref** | The `compose-serves` CI job (`task smoke:compose-serves`) dials each port from every network namespace of this repository's own cluster, and the gateway's alone reaches it. `cli/test/cluster/emit-compose.test.mjs` (`emitCompose: a connection over HTTP gets a network of its two ends, and everyone else a network alone`) holds the networks. **OPEN**: a call carries no credential that would tell the gateway's from any other's (ADR-0024) |

## 13.14 What leaves a cluster (ADR-0078 §10)

A bundle says that it calls hosts outside the cluster by `outside = "any"` in
its `[bundles.external]` table. This section is of a bundle that does not.

| Aspect | Detail |
|---|---|
| **Attack** | A program in such a bundle, or one that took it over, sends what the bundle holds (the workspace it is given, the state it keeps, what a peer asked of it) to a host outside the cluster, by its address or by a name it looks up. The engine's own host is one. |
| **Mitigation** | Under compose each network its container is on is internal: the engine gives it no route out of the cluster, and looks up no name outside for it, and Docker's own host is not reached there (ADR-0078 §13). A guest in a microVM has the channels its connections name, and no other network. The config rendered for the gateway sends what the gateway's Worker requests with no binding to the no-network Worker, and names no network service (Inv 22). On Kubernetes and Knative a NetworkPolicy on its pods admits those its connections reach, and port 53 of any address, where names are looked up, and one in its manifest that admits more is refused (ADR-0070 §4). `cloister cluster graph` says of each bundle what holds it, or that nothing does. |
| **Residual risk** | A bundle that declares a way out calls any host. Under compose one whose port is published on the host leaves by that port's network, whether it declares a way out or not, since Docker publishes no port from an internal one; where that is the gateway's, its config holds its Worker all the same. Podman run as root gives its host an address on each network, where a container reaches what the host serves on every address. On Kubernetes the cluster's network must enforce the policy, and a policy applied apart from the manifest is not read. The network may take a moment to hold a pod that has just begun, and some let a pod call the node it runs on whatever a policy says (ADR-0070 §4). The cluster's name server looks up a name outside for any pod. A peer that has a way out may send on what it is asked to: the gateway's vault sends a request to the upstream its service declares, and to no other (W.17). |
| **Test ref** | The `compose-hold` CI job (`task smoke:compose-hold`) has each container of a running cluster ask for a host outside, by name and by address, and each that has no way out for what the engine's host serves, at every IPv4 address of that host's, on Docker and on podman. None of those has an IPv6 address there but the link-local one podman gives each container. The `lowered-kind` and `lowered-knative` jobs have pods ask for one on a kind cluster. `cli/test/cluster/pod-calls.test.mjs` (`a call goes through where a connection declares it, and an undeclared one is refused at the bundle that makes it`) holds the policies, `cli/test/cluster/manifest-policies.test.mjs` (`a rule on what a bundle's pods may call is taken exactly when the policy written for the bundle admits each call it does`) those of a manifest, `cli/test/cluster/outside.test.mjs` (`a container has a way out exactly when its bundle declares that it calls hosts outside, or publishes a port, by a network no other bundle's is on`, `what the file asks of a network goes with the first word of its name, and an internal one asks that the engine's host has no address there`) holds the networks, and `lint/test/bundle-isolation.test.mjs` (`Inv 22 — nothing in the config names a network service unless the bundle whose workerd serves it declares that it calls hosts outside the cluster (ADR-0078 §10)`) the config. **OPEN**: no placement holds a bundle to a host by its name (`cloister-1569a0`). Cloud Run holds no bundle in, and ADR-0078 §10 names the work. On Cloudflare nothing holds the gateway's Worker |

## 13.15 What a container may do as root, and ask of its node (ADR-0078 §11, §12)

A bundle says that its program needs root by `needsRoot = true` in its
`[bundles.external]` table. This section is of a container under compose or on
Kubernetes, whose kernel is its host's.

| Aspect | Detail |
|---|---|
| **Attack** | A program in a container, or one that took it over, uses a right of root's that its engine gave it unasked: it opens a raw socket and writes frames of its own to the network it is on, or comes to root by a set-user-ID program of its image's. On Kubernetes its pod may ask for more, by a field of a manifest: its node's network, processes or files, or every right of root's there. By a volume, its node may call for it a server that the bundle's own calls do not reach. By a priority that the cluster has for its own pods, it may have another bundle's pod put off their node. |
| **Mitigation** | A container keeps none of root's rights and can gain none, whatever user its image starts it as. One whose bundle declares that its program needs root keeps root's rights over its own container's files, users and processes, and a program told a port below 1024 the right to listen there. No bundle is given a raw socket, a device, a mount or a change to a network. The runtime's filter on system calls is on: an engine applies it by default, and a manifest asks Kubernetes for it. `cloister cluster k8s` refuses a manifest whose containers do not say all of this, whose pods ask for what is their node's, or whose pods have a volume that their node gets from elsewhere: one is of their namespace's, a claim or an image. The Namespace it writes for a bundle placed `kubernetes` has the API server refuse each pod that asks for what is its node's, whoever makes it. A pod of one of the cluster's own priorities is refused the same two ways: in a manifest, and by a quota in that Namespace. |
| **Residual risk** | The kernel is shared, so a flaw in it is reached from any container; each microVM has a kernel of its own. A bundle that declares `needsRoot` holds those rights over all its container holds, the state it is given among it. A program that needs none of them and starts as root is root in name in its container, and owns what root owns there. A driver of the cluster's may make a pod's own volume (`csi`) of what the manifest says to it, which `cluster k8s` does not read: it prints an `unknown` note, which `--fail-on unknown` refuses. |
| **Test ref** | The `compose-hold` CI job (`task smoke:compose-hold`) asks the kernel what the first process of each container of a running cluster may do, on Docker and on podman, and has a program in each try to open a raw socket, change a file's owner and go on as another user. The `lowered-kind` and `lowered-knative` jobs ask the kernel the same of pods on a kind cluster, and have each try to change a file's owner. `cli/test/cluster/privileges.test.mjs` (`compose: a program keeps none of root's rights, one whose bundle needs root those over its container's files and users, and each the one its port asks for`, `compose: each tenant's instance keeps what its bundle's program does`, `compose: a relay keeps the right its own port asks for, and a program the one the number it is told does`, `each service of this repository's clusters keeps none of root's rights`) holds what compose is given, and (`kubernetes: a lowered container has every right taken from it, and is given back those its program keeps`, `knative: a lowered container is given no right, which Knative refuses: one that keeps any has the runtime's others taken from it by name`) what a lowered manifest is. `cli/test/cluster/k8s-privileges.test.mjs` (`a container's manifest says that it keeps none of root's rights, can gain none, and has its system calls filtered`, `a bundle's declaration is the most its containers may keep, and one may keep less`, `a container may listen below 1024 where it answers a declared port there, whatever port its Service is dialled at`, `what cluster lower writes of a bundle is what cluster k8s asks of it, whatever the bundle declares`) holds what the containers of any manifest keep, and (`cluster k8s refuses each pod that Kubernetes' level baseline refuses, and says what it asks for`, `a pod's volume is its namespace's, a claim or an image, and none that its node gets for it`, `what a driver of the cluster's makes of what a manifest says to it is said, and --fail-on unknown refuses it`, `a node's own directory comes to a pod by a claim, and the volume that gives it is not the bundle's`, `a pod takes no place that its cluster keeps for its own pods, in a bundle of either kind`, `a pod is held so in each kind of bundle: one a microVM dials, one that serves nothing, and a Knative one`, `the cluster keeps out of a bundle's namespace each pod of a priority that it has for its own, by a quota that counts no other`, `the Namespace that cluster k8s writes has the cluster refuse a pod that asks for what is its node's, by the rules of a named release`, `a Namespace that does not have its pods held so is said, and --fail-on unknown refuses one whose operator does not say it is meant`) what its pods ask for. The `lowered-kind` job asks the API server it runs which pods it refuses in a namespace that `cluster k8s` wrote, and which classes of priority it has for its own (`dev/pod-levels.mjs`). **OPEN**: which of its runtime's rights a pod that no manifest shows keeps, what its node mounts for it, and in a Knative bundle's namespace, what else it asks for of its node, and its priority, until `cluster k8s` writes an admission policy for each bundle's pods (ADR-0078 §12) |

## 13.16 What a pod may ask of its cluster's API server (ADR-0078 §14, §15)

A bundle says that it calls that server by a connection to its Service,
`kubernetes` in namespace `default`. This section is of a pod on Kubernetes, a
Knative Service's among them.

| Aspect | Detail |
|---|---|
| **Attack** | A program in a pod, or one that took it over, sends the cluster's API server the token that Kubernetes gives each pod by default, and does there what the pod's service account may. Where that is to change what is in its own namespace, it changes what holds it there, such as the policies that say whom it calls. |
| **Mitigation** | A pod holds no such token unless its bundle declares that it calls that server. `cloister cluster lower` writes so in each other pod, and `cloister cluster k8s` refuses a manifest whose pod does not say it, one with a volume that asks for a token for that server, and one with a Secret that the cluster writes a token into. A pod of a bundle that declares no call outside the cluster does not reach that server either, where the cluster's network enforces its policies (§13.14). What the program of a bundle that does call it may do there is what a Role in the bundle's manifest says. `cloister cluster k8s` reads that Role, and refuses one by which the program could change what holds it there, such as its Namespace and the policies, or, in the bundle that runs the gateway, what the gateway serves, reach past its bundle, such as by a Service at another's address or, for a Knative bundle, by a way in from outside the cluster, or take rights that it was not given. It refuses one by which a Knative bundle's program could run a pod in its namespace, where nothing holds a pod that is not its Service's. It also refuses a binding that gives another bundle's program any right, or this one's a role that the manifest does not hold. |
| **Residual risk** | A program does in its own namespace what its Role lets it: it may read each Secret there and, in a `kubernetes` bundle, make pods, which that bundle's policies and the level of its Namespace hold. Rights that somebody gives its account apart from the manifest are not read. A credential for that server that an operator keeps in a Secret or ConfigMap of their own is not told from any other value there. |
| **Test ref** | The `lowered-kind` and `lowered-knative` CI jobs ask each program of their bundles that keeps running on a kind cluster whether its pod holds a token. Each cluster has one bundle that declares the call, and its token is shown to the API server, which knows it. The first job has that bundle declare the call no more, and its next pod holds no token and does not reach that server. Until then that bundle's program may write Roles and bindings in its namespace. It asks the server to change its Namespace, the policies and quotas there and its pod's address, to write a Service and an EndpointSlice, and to give itself more, and is refused each. `cli/test/cluster/manifest-tokens.test.mjs` (`a pod holds a token for its cluster's API server where its bundle declares that it calls that server, and each other pod's manifest says that it holds none`, `a token by a volume is held where it is for the API server: with no audience, or with that server's own name in the cluster`, `a pod says itself that it holds no token: what its account says is not taken for it`, `whatever runs a pod, its manifest says that it holds no token, in a kubernetes bundle and in a Knative one`, `cluster lower writes whether a pod holds a token, by what its bundle declares, and cluster k8s takes what it writes`) holds each way a manifest gives a pod one. `cli/test/cluster/manifest-rights.test.mjs` (`no program is given a right by which it could change what holds it there, reach past its bundle, or give itself another`, `a rule gives what the API server takes it to give: an exact name, in lower case, or a star alone`, `a binding takes in no program but its bundle's own, by whichever name`, `a program is bound to a Role of its bundle's manifest, in any file of it, and to nothing whose rules are elsewhere`, `a program is given no right in a namespace that another bundle is in`, `a program in the gateway's bundle is given no right to change what the gateway serves, and another bundle's may change its own ConfigMaps`) holds what a manifest lets one do. **OPEN**: a pod that no manifest shows holds its account's token unless what makes it says otherwise; an admission policy that `cluster k8s` writes for each bundle's pods would hold it (ADR-0078 §12). |

## 13.17 What a bundle's manifest may hold (ADR-0078 §15)

A manifest on Kubernetes is its bundle's operator's, and may come with the
program from somebody else. This section is of its objects that run no pod.

| Aspect | Detail |
|---|---|
| **Attack** | A manifest that is applied for one bundle holds an object that is every bundle's, such as a role over each namespace, or a webhook that changes what others apply. Or it has a Service of its bundle's answer at the address of another bundle's pod, whose callers it then gets, or send its own callers to one. Or it leads callers outside the cluster to a Knative bundle whose port is the cluster's alone. |
| **Mitigation** | `cloister cluster k8s` refuses each object of a kind of Kubernetes' own or Knative's that is in no namespace, whatever namespace it states, but for the bundle's own Namespace. Whoever runs the cluster applies what a bundle needs of those, apart from the manifests. It refuses a Service that lists an address for itself (`externalIPs`), and an EndpointSlice, by which one sends its callers to an address. It refuses a CSIStorageCapacity, by which the scheduler goes for every bundle's pod. In a Knative bundle's manifest, since no policy says who calls that bundle, it refuses each object that leads callers there from outside the cluster, such as an Ingress or a Service of type `NodePort`. It takes a Route or a DomainMapping of a Knative Service whose port has `expose = "edge"`, and a Service without Knative's label `cluster-local` only for such a port. |
| **Residual risk** | An object of a kind that is neither Kubernetes' own nor Knative's is copied as it is: only the object that defines the kind says whether it is in a namespace, and one may lead callers to a Knative bundle, as a mesh's own route does. An Ingress or a DomainMapping may state the name of a host that another bundle's does. A cluster may be newer than the one CI asks, and have a kind that the list lacks. |
| **Test ref** | `cli/test/cluster/manifest-scope.test.mjs` (`a bundle's manifest holds no object of a kind of Kubernetes' own or Knative's that is in no namespace, in a kubernetes bundle and in a Knative one`, `an object that is the whole cluster's is so whatever namespace it states`, `a manifest may declare its bundle's own Namespace, and no other`, `a manifest lists no address for a Service to answer at or to send its callers to, in a kubernetes bundle and in a Knative one`, `a manifest does not say what room the cluster's storage has, in a kubernetes bundle and in a Knative one`) holds what is refused, and `cli/test/cluster/knative-routes.test.mjs` (`callers from outside the cluster reach a Knative bundle by a route of Knative's where its port says so, and by nothing else in its manifest`, `a Knative bundle that exposes no port says that its Service is the cluster's alone`, `a Route and a DomainMapping lead to a Knative Service of their own namespace, and each is held to that one's port`) what leads callers to a Knative bundle. In the `lowered-knative` CI job a host outside the cluster asks for two such bundles by name: the one whose port has `expose = "edge"` answers it, and it finds nothing at the other's. That job and `lowered-kind` ask the API server each runs which kinds are in no namespace, and fail where the list lacks one (`dev/test/cluster-kinds.test.mjs` (`the script fails where a kind is listed otherwise than the server has it, and says how it is called`)). |

## 14. Cross-references

- ADR-0007 §154 (bolded transactional rule) — preserved-via-substitute by
  ADR-0012; see §8 above.
- ADR-0007 §13.2 mapping (audit amendment, line 358-383) — qualified;
  see §12 item 3.
- ADR-0011 — boundary criteria for BeadStore (bundle) vs TrustStore
  (hypervisor); applied correctly per ADR-0012.
- ADR-0012 — content-addressed handoff design; the substitute invariant
  this model audits.
- `_agent_log/theoretical-foundations-analyst_2026-05-09_agent_log.md`
  (gitignored) — full reasoning transcript.

## 13.6 Cross-DO backup/restore atomicity

Surfaced by math-friend #2's ADR-0018 review (`_agent_log/theoretical-foundations-analyst_2026-05-12_reviewer-operational_agent_log.md`). Tracking: `cloister-c1317c`.

**Adversary capability:** operator restores cloister-router's `/data/do`
volume in an inconsistent state — for example, identity DO state from
snapshot T1 alongside bead DO state from snapshot T2.

**Concrete failure mode:** post-ADR-0018 implementation, `SigningAuthority`
DO storage lives in cloister-router's `/data/do` volume alongside
BeadStore + TrustStore + BlobStore. An inconsistent restore produces a
cluster that advertises the T1 master pubkey in `.well-known/interlace/index.json`
while `peer_attestations` rows reference certs signed under a T2 master.
External verifiers fail. Identity continuity breaks.

**Defensive invariant the substrate currently provides:** ADR-0012's
content-addressed handoff guarantees atomicity inside a **single live
cluster** (`bead_create` orchestrator: BlobStore.put → BeadStore.writeBead
→ TrustStore.applyAttestation, each step linked by content-hash). **It
does NOT guarantee atomicity across snapshots.** A consistent backup
captures the cluster at one moment; selective restore breaks the
content-hash linkages.

**Substrate cannot enforce.** Backup/restore happens at the operator's
discretion via filesystem snapshots, volume-manager tools, or
cloud-provider primitives. Cloister can't intercept those.

**Operator playbook (documentation-only):**

1. Backup `/data/do` as a single atomic filesystem snapshot. APFS / ZFS /
   btrfs / EBS / GCS-pd all provide atomic-snapshot primitives. Use them.
2. NEVER restore selectively. If recovery requires going back to a prior
   snapshot, restore the ENTIRE `/data/do` volume, not a subset.
3. If selective restore is operationally unavoidable (e.g., disk
   corruption on one DO's SQLite file but not others), the only
   defensible path is **identity rotation** afterward: rotate master_sk,
   publish new epoch in `.well-known/interlace/index.json`, accept that
   any prior peer_attestations rows referencing the old master are no
   longer verifiable. Document this in the operator runbook.
4. Backup verification: periodically restore a backup to a staging
   cluster + run `task verify` end-to-end. This catches drift before
   it matters in prod.

**Status:** This §13.6 row satisfies ADR-0018 prerequisite gate #7.
The mitigation is operator discipline + documentation, not a substrate
property. ADR-0018 implementation proceeds with this disposition
documented.

**Related:**
- ADR-0018 §"Threats and mitigations" — Recovery section cites this
- ADR-0012 — content-addressed handoff that this section qualifies
- Bead `cloister-c1317c` — closes when this section lands


## 13.7 Multi-workerd substrate (ADR-0030 / cloister-f289c8)

Added 2026-06-22 to capture the threat-model invariants the ADR-0030
multi-workerd direction extends — entries scoped to the
substrate that workerd-process-per-tenant adds OUTSIDE V8's
slice-grant boundary (ADR-0013 stays load-bearing INSIDE each
per-tenant workerd).

Each entry's **Test ref** row cites what holds it as §11's rows do, and says
**OPEN** where nothing in the gate shows a part of it.

### 13.7.1 Per-tenant disclosure dispatch

The disclosure endpoint (`GET /interlace/peers/{fp}` per §9) becomes
per-tenant routed under ADR-0030. A request for tenant T1's
disclosure MUST NOT reveal tenant T2's attestation chain.

| Aspect | Detail |
|---|---|
| **Attack** | Cross-tenant peer enumeration: attacker probes `/interlace/peers/<fp>` against tenant T1's router endpoint hoping to learn T2's peer set or attestation state. |
| **Mitigation** | The router dispatches by each tenant row's `mode` (`sni` or `path-prefix`) and `matchValue`, to the workerd its `binding` reaches. An `sni` row takes every request for its host, before any route the router's own gateway serves (ADR-0002, amended 2026-12-26). **Lease verification runs INSIDE the target workerd, not at the router** — this means the router is a pre-auth dispatcher: it absorbs body bytes and forwards before any signature check. Pre-auth surface explicitly captured in §13.7.6. Each tenant's workerd has its OWN TrustStore DO; the disclosure handler inside the dispatched-to workerd can only see its own tenant's `peer_attestations` table. **Constant-time 404**: the answer to a request no tenant's row takes, which is the Router's, and to one for a tenant whose binding is not wired MUST be the answer a tenant's disclosure gives a peer it refuses: `notFound` writes all three (`cloister-92e846`, `1d03ed9`; ADR-0002, amended 2026-12-25). |
| **Constant-time** | Cross-tenant lookups + unknown-tenant lookups both collapse to the same 404 response shape (constant-time per §9.2 / §9.4); no peer-existence oracle across tenants. |
| **Residual risk** | A workerd that serves tenant T1 over a store that was T2's defeats the boundary. Of what a declaration says, two parts are held: no two bundles name one state (`assertStates`, `cli/lib/cluster/state.mjs`; ADR-0078 §4), and in a cluster that declares inputs a row's binding reaches the bundle of the row's name (`lint:bundle-isolation`, Inv 7). Nothing knows whose data a state holds, so one renamed in the declaration, or copied on the host, is the operator's to get right. The 404s do not say whether a tenant is there, but what it answers anyone does: a page of a gateway's discovery documents, or the 405 it gives a method one of its paths does not take. So does the 502 a request gets when the tenant gives no answer, and so can the time an answer takes: the Router answers for a tenant that is not there itself, and asks one that is. A name that must not be known needs a gate in front of the Router. |
| **Test ref** | Two tenants' gateways behind one: `gen/test/emit-workerd-code.test.mjs` (`each tenant's gateway discloses the peers of its own store and admits its own authority's callers, and no other's (ADR-0030)`). The 404, whole: `test/routes/not-found.test.ts` (`is the answer interlace-spec 0.1.0 §5.3 writes, by its vector`, `is answered alike where no tenant is, where one's binding is not wired, and by a tenant's own gateway`), and on the wire `gen/test/emit-workerd-code.test.mjs` (`a request the gateway has nothing for is answered alike, byte for byte: where no tenant is, and by a tenant's own gateway (ADR-0002, amended 2026-12-25)`). Which row takes a request: `test/routes/tenant-dispatch.test.ts` (`TenantDispatchRoute: end-to-end`), `test/routes/gateway-names.test.ts` (`a request for the host of a tenant's row`). What a declaration may say: `lint/test/bundle-isolation.test.mjs` (`Inv 7 — a tenant row named for another bundle than the one it reaches is rejected`) and `cli/test/cluster/state.test.mjs` (`two bundles naming one state are refused: two processes would write one store`) |

### 13.7.2 Silence-is-evidence holds per-tenant

§13.2's "silence on the chain = misbehavior" invariant must hold
INSIDE each tenant's chain. Tenant T1's workerd terminating MUST NOT
silence T1's attestation ledger, because T1's TrustStore DO lives in
T1's workerd.

| Aspect | Detail |
|---|---|
| **Attack** | Attacker compromises the cluster supervisor (or operates one) and selectively terminates tenant T1's workerd to "rewind" its attestation chain (drop counter advances, hide bead_create entries). |
| **Mitigation** | TrustStore state is **persistent on disk** (DO storage = SQLite per ADR-0021). A workerd termination doesn't lose committed state; restart picks up where the previous instance left off. A peer auditing T1's disclosure post-restart sees the same chain. |
| **Adversary capabilities** | A privileged operator who CAN both (a) kill T1's workerd AND (b) tamper with T1's DO storage on disk can rewrite history. This is the explicit threat boundary in §13.7.4. |
| **Residual risk** | Supervisor compromise + disk write IS a catastrophic compromise of one tenant. The substrate does NOT defend against the supervisor itself; it scopes the blast radius to ONE tenant's chain (vs all-tenants pre-ADR-0030). |
| **Test ref** | `gen/test/emit-workerd-code.test.mjs` (`a tenant's gateway killed while it writes, and started again, discloses each write it answered, and another tenant's answers throughout (ADR-0030)`): four clients write to one tenant when its process is killed, the other tenant's chain is as it was, and the first, started again on its store, discloses each write it answered, in an unbroken chain its next write extends. It ends a process, not the machine under it |

### 13.7.3 Cluster master compromise = explicit threat boundary

Per ADR-0030 §A3, cluster-tier KEKs derive from one cluster master
root via HKDF. Compromise of that root compromises **all cluster-tier
tenants**. This is explicit, not implicit.

| Aspect | Detail |
|---|---|
| **Attack** | Attacker exfiltrates the cluster master KEK source (Keychain entry, file, sign-helper key, etc.). With the root, attacker derives every cluster-tier tenant's KEK via HKDF + the public tenant_name list. |
| **Mitigation** | Cluster master source is operator-controlled via ADR-0014 URL-spec resolver. Operator picks the protection level (Keychain / libsecret / age-encrypted file / hardware-key-backed sign-helper). The substrate makes no claims about the operator's choice. |
| **Independent surface** | **Service-tier KEKs survive cluster-master compromise — DESIGN, not yet PROOF.** Per ADR-0030 §A3, service-tier secrets are operator-provisioned per service (separate URL-spec resolver target). An attacker with the cluster master CANNOT derive a service-tier KEK without ALSO compromising that service's separate source. **Empirical caveat (cloister-93d674 / C7-b):** as of 2026-06-22 there are NO service-tier consumers shipped in tree. The independent-surface property is structural-by-construction (HKDF input domains are different) but UNPROVEN against a deployed cross-tier read attempt because nothing tries to read across. First service-tier consumer to land MUST ship a property test that asserts cross-tier RPC returns "tier_mismatch" — see `vault/src/__tests__/kek-scope.test.ts` (`cluster + service scopes are distinct types`) for the type-level pattern; the runtime-level pattern is open. |
| **Adversary capabilities** | The substrate explicitly does NOT defend against operator-master compromise. The defense is operator opsec on the chosen URL-spec source. |
| **Residual risk** | A deployment that uses cluster-tier for ALL secrets (no service-tier separation declared) has cluster-master-compromise = full-compromise. Operators who want service-tier separation MUST declare it. **Also:** until a service-tier consumer ships, the §A3 cross-tier defense is design-only — operators reading this section should NOT yet treat service-tier separation as a deployed mitigation. |
| **Test ref** | A tenant's key follows from the root and the tenant's name: `vault/src/__tests__/kek-scope.test.ts` (`is deterministic: same inputs → same output`, `each tenant gets distinct bytes from the same root` and `deriveClusterTenantKek: known answers, computed apart from this code`). So whoever holds the root has each tenant's: `test/security/cross-tenant-vault.test.ts` (`attacker holding cluster master CAN re-derive any tenant's KEK from tenantName (the explicit threat-model boundary)`). A service's key comes from a source of its own: `vault/src/__tests__/kek-scope.test.ts` (`service-tier KEK is NOT derivable from the cluster root` and `cluster + service scopes are distinct types`). In workerd, an instance reached by name (`idFromName`, `getByName`) derives its name's key, and one woken through an id with no name (`idFromString`, `newUniqueId`) derives none (ADR-0030 §A3, amended 2026-12-21): `test/security/cross-tenant-vault.test.ts` (`a vault's tenant key is its name's, and a vault with no name has none (ADR-0030 §A3, amended 2026-12-21)`); `task lint:vault-id-source` refuses the gateway's code such an id for the vault. **OPEN**: a cross-tier read refused at run time. No service-tier consumer ships, and the first one brings its test (ADR-0030 §A3) |

### 13.7.4 Workerd-process termination is a denial vector

A compromised tenant CANNOT terminate sibling tenants' workerds
(kernel-enforced). A compromised supervisor CAN, and IS the explicit
threat boundary.

| Aspect | Detail |
|---|---|
| **Attack 1 (cross-tenant denial)** | Attacker inside tenant T1's workerd attempts to SIGTERM tenant T2's workerd, drain T2's disk, or starve T2 of CPU/memory. |
| **Mitigation 1** | Process boundary is kernel-enforced. T1's workerd has no signal capability over T2's PID, no write access to T2's storage volume (per-tenant volume per A1 compose), and no share in the CPU and memory T2's bundle declares: compose holds each service to its own bundle's limits (`cpu_quota`, `mem_limit`; ADR-0088). A bundle that declares none has none, and may take what the machine has. |
| **Attack 2 (supervisor compromise)** | Attacker gains arbitrary code execution AS the compose runtime (podman, or docker, as in Docker Desktop and colima) — kills, restarts, rebuilds any workerd. |
| **Mitigation 2** | **The substrate does NOT defend against supervisor compromise.** This is the explicit threat boundary the ADR-0030 §A1 supervisor choice trades on: a compose-shape supervisor inherits the operator's runtime-trust model. The substrate's claim is "per-tenant workerd boundary scopes BLAST RADIUS"; it is not "supervisor cannot be compromised." |
| **Adversary capabilities** | The substrate trusts the supervisor. Reducing supervisor trust is a v2 concern (cloister-owned supervisor, signed-bundle-only loads, etc.) — out of scope for ADR-0030. |
| **Residual risk** | A compromised supervisor IS a cluster-wide compromise. Operators MUST harden the supervisor surface (rootless containers, supervisord with limited privilege, etc.) per their deployment. |
| **Test ref** | Mitigation 1: `cli/test/cluster/emit-compose.test.mjs` (`emitCompose: a per-tenant instance mounts its tenant's state, <state>-<tenant>, at /data` and `emitCompose: each tenant's instance mounts its own socket directory and no other tenant's`); the `compose-hold` CI job (`task smoke:compose-hold`), which runs two tenants of one bundle and has each try the other's socket; `cli/test/cluster/limits.test.mjs` (`compose applies a CFS quota and period and a byte count, never a suffix it reads in other units`); and `gen/test/emit-workerd-code.test.mjs` (`a tenant's gateway killed while it writes, and started again, discloses each write it answered, and another tenant's answers throughout (ADR-0030)`), where the other tenant answers and takes a write while the first is gone. **OPEN**: no test has one tenant's process signal another's, or take CPU or memory from it (`cloister-ca2582`). Mitigation 2 has no test: it is an explicit non-property |

### 13.7.5 Cross-tenant edge labels are NOT authorization

A label, `appProtocol`, says what a bundle's port speaks, and what a
connection to it does (ADR-0030 §A4; ADR-0069 §2, which put it on ports and
`[[connections]]`). It classifies traffic; it does NOT grant access. What
admits a request is the lease check of the gateway that receives it
(ADR-0007).

| Aspect | Detail |
|---|---|
| **Attack** | A `[[connections]]` row from tenant T1 to tenant T2 is declared with `appProtocol = "art.mcp-jsonrpc"`, in the expectation that the label grants T1 access to T2's tools. |
| **Mitigation** | A label is the operator's word for the wire. The parser holds a connection to its port's, and a placement reads it to write an address (a URL's scheme, a Service port's protocol) or to refuse a wire it cannot carry. No gateway is given it: the config, the declaration and the start a gateway's host gets are the same under each label a binding's connection may carry. So a call to a tenant's gateway needs a lease that gateway admits, whatever the connection is labelled (ADR-0007). |
| **Validator** | `validateAppProtocol` (`cli/lib/app-protocol.mjs`, `cloister-0fa3d7`) holds each port's and connection's label to the namespace (`art.*` blessed + `x-<vendor>-*` extensible; other shapes rejected), and makes no access-control claim. A well-formed label is a NECESSARY but NOT SUFFICIENT condition for the connection to function. |
| **Adversary capabilities** | A tenant that is not a gateway checks no lease (§13.7.9), so what can reach its port can call it: the bundles the declaration connects to it, and whoever the router sends it. A label on those connections is no boundary, and the substrate cannot tell whether a server checks its callers. |
| **Residual risk** | An operator who takes a label for a security boundary has none there. ADR-0030 says so ("`app_protocol` labels are metadata, not code", under "What this is NOT"), and so does this section. |
| **Test ref** | A label changes nothing a gateway is given: `cli/test/cluster/gateway-config.test.mjs` (`a connection's label changes nothing its gateway is given: under each one a binding carries, its config, its declaration and its start are the same (threat model §13.7.5)`). A tenant's gateway refuses a call with no lease, and one under a certificate of another tenant's authority, with 401: `gen/test/emit-workerd-code.test.mjs` (`each tenant's gateway discloses the peers of its own store and admits its own authority's callers, and no other's (ADR-0030)`). The namespace: `cli/test/app-protocol.test.mjs` (`validateAppProtocol: rejects unknown art.* (closed-set property)`, `validateAppProtocol: accepts well-formed x-<vendor>-<protocol>`, `validateAppProtocol: rejects bare protocol name (no namespace)`). The parser refuses a label out of it on a port and on a connection, and two ends that differ: `cli/test/cluster/declared-connections.test.mjs` (`toml-to-cluster refuses by name: ${label}`, `toml-to-cluster refuses by name: connection ${label}`) |

### 13.7.6 Pre-auth pipeline surface (router DoS + timing)

> **Status 2026-12-28.** The lease signs a request's body as it arrived
> (interlace-spec 0.1.0 §3.2), so checking the signature takes the whole of
> it. The gate checks the certificate first, which the request's head holds
> whole, and reads the body only once that is admitted, up to its route's
> bound (ADR-0053, amended 2026-12-22, 2026-12-25 and 2026-12-28): the MCP
> edge's 4 MiB and the token endpoint's 100 KiB, the bounds the MCP TypeScript
> SDK holds the same reads to, and the registry's `maxBlobBytes`, or 16 MiB
> for a manifest. A `Content-Length` over the bound is refused before a byte is
> read, and a body is held no further than the bound (§11 row L.18). What
> a refused caller still sends is read past, 64 KiB at a time, and none of it
> is held. A certificate is no secret, so whoever has seen a live one can have a
> body held, up to the bound, and the vault route's waits on
> credential-isolation/v1 (§11 row W.12). How many requests arrive is not
> bounded, so (e) below stands: operators front the router with a rate
> limiter, as they do any other gateway that others can reach.

**Added 2026-06-22 from adversarial cycle** (cloister-92e846,
cloister-9339c0). The router is a PRE-AUTH dispatcher: it forwards
the request to the target tenant's workerd before any lease
verification runs. This makes the router a body-bytes-absorption DoS
surface and (because dispatch matching itself has structural timing
characteristics) a tenant-enumeration surface.

| Aspect | Detail |
|---|---|
| **Attack** | Unauthenticated probe enumerates the tenant table via (a) constant-time 404 body-length differential (CLOSED in `1d03ed9`); (b) path-prefix O(N) linear-scan timing; (c) match()-then-handle() double-scan timing amplification; (d) unwired-binding `console.warn` log-channel leakage of tenant names; (e) tenant-existence DoS via unauthenticated body forwarding to target workerd. |
| **Mitigation (shipped)** | (a) the Router's 404, tenant-dispatch's and the disclosure's are one answer, `notFound`'s (`cloister-92e846`, `1d03ed9`; ADR-0002, amended 2026-12-25). (b) path-prefix scan is now FULL-WALK with first-match-precedence recorded — no early-break, so an attacker can't probe row position via latency (`cloister-92e846`, `src/routes/tenant-dispatch.ts:matchTenant`). (c) `match()` and `handle()` share a per-request `WeakMap` cache so `handle()` no longer re-scans the table — matched requests now cost exactly one scan, same as unmatched (`cloister-92e846`, `src/routes/tenant-dispatch.ts:resolveMatch`). (d) unwired-binding warn is throttled to one emit per binding per route lifetime + tenant name elided (`cloister-9339c0`, `0f3f8ba`). A request whose tenant gives no answer is logged each time, since the failure is that request's and not the configuration's, and its line names the binding, not the tenant, and holds nothing of the request (`relayed`, `src/routes/relay.ts`; ADR-0002, amended 2026-12-25). |
| **Mitigation (pending)** | (e) **explicit residual non-mitigation**: body-bytes DoS persists until lease verification moves to the router or a per-tenant rate-bucket lands at the dispatch tier. Operators MUST front-end the router with their own rate limiter (CF WAF, cloudflared, etc.) if the deployment is exposed to untrusted peers. **Sub-residual:** per-row path-prefix work still depends on the prefix string's length (`startsWith` + `slice` cost scales with prefix length). For realistic deployments (single-digit tenants, prefix lengths <50 chars) this micro-variance is below HTTP-level detection threshold. A truly constant-time string compare requires constant-padded comparisons against a max-prefix-length buffer — deferred until a deployment with adversarial-tier probing requires it. |
| **Adversary capabilities** | Anyone who can speak HTTP to the router can probe. Asymmetry: probe cost is O(1); target-tenant absorption is O(body-bytes). |
| **Residual risk** | Body-bytes DoS, and what a prefix's length costs a scan, remain until follow-up beads land. Operators MUST front-end the router with their own rate limiter (CF WAF, cloudflared, etc.) if the deployment is exposed to untrusted peers. |
| **Test ref** | (a) `test/routes/not-found.test.ts` (`is answered alike where no tenant is, where one's binding is not wired, and by a tenant's own gateway`) and `test/integration/multi-tenant-dispatch.test.ts` (`answers alike every request it does not dispatch: for a tenant whose binding is not wired, and for one that is not there (§13.7.1)`). (b) `test/routes/tenant-dispatch.test.ts` (`§13.7.6(b): path-prefix scan does not early-break (cloister-92e846)`): a lookup reads every row's prefix once, in the table's order, whichever row matches. (c) `test/routes/tenant-dispatch.test.ts` (`§13.7.6(c): match() and handle() share a per-request scan cache (cloister-92e846)`). (d) `test/routes/tenant-dispatch.test.ts` (`§13.7.6 contract: unwired-binding warn does not enumerate tenants (cloister-9339c0)`), and for a tenant that gives no answer `test/routes/relay.test.ts` (`to %s is answered 502 when it fails, and the log names the binding and nothing of the request`). (e) What one request makes a tenant hold is §11 row L.18's. **OPEN**: (b) and (c) are held by what a lookup reads, and no test times one, so none shows what a prefix's length costs (`cloister-92e846`) |

### 13.7.7 Hybrid-tier alignment (Inv 6 resolution gap)

**Added 2026-06-22 from adversarial cycle** (cloister-93132f). The
`lint/bundle-isolation.mjs` Invariant 6 (workerd-boundary
property) had a bypass: it only checked the explicit-workerdId-on-
hypervisor case, not the transitively-resolved case via
`sharesWorkerdWith` or the rung-3 gateway fallback.

**Amended 2026-12-08
([ADR-0089](../adr/0089-workerd-is-a-runtime-inside-a-placed-bundle.md)
§5, amended).** Nothing resolves an input's host through a co-tenant or
the gateway any more, so there is no resolution to bypass. One function,
`inputHosts`, reads it: the bundle `tenancy.host` names, or else the
bundle of the input's name, or else none. `sharesHostWith` places no
input; it is a claim about the hosts both inputs declare, and the parser
refuses it when they differ. The rung-3 exemption went with the rung.
Inv 6 runs the tier check on every input that runs in a bundle, and
refuses `trustedTier = true` on an input that runs in none.

**Amended 2026-12-28
([ADR-0025](../adr/0025-bidi-toml-pipeline.md), amended).** The tier check is
the parser's, in the function that reads the host, so it runs on every cluster
a command reads, and Inv 6 is gone.

| Aspect | Detail |
|---|---|
| **Attack** | Operator declares `sharesWorkerdWith=["notme"]` (notme resolves to hypervisor) without explicit `workerdId` + without `trustedTier=true`. Pre-fix: Inv 6 passed because the explicit-workerdId branch was skipped. Cluster-tier tool code lands inside the trusted hypervisor workerd via the back-compat rung. |
| **Mitigation (shipped)** | Inv 6 now runs the trustedTier-alignment check against the RESOLVED `workerd_id` from the three-rung resolver (explicit / same-name / sharesWorkerdWith-transitive). The narrow back-compat exemption is preserved ONLY for pure rung-3 gateway-fallback (empty workerdId + no same-name bundle + no sharesWorkerdWith) — that's the path pre-ADR-0030 cluster.toml used legitimately. Error message names the resolution rung so operators see WHICH lookup path led to the trust grant. Closed in `1d03ed9`. **Superseded 2026-12-08:** one reading of an input's host (`inputHosts`), with no rung through a co-tenant or the gateway and no exemption; the message says whether the host was declared or is the bundle of the input's name. |
| **Residual risk** | None known. A cluster that declares no input has none to check, and the first command that reads a file with one checks it (cloister-93d674 / C7-c). |
| **Test ref** | `cli/test/cluster/hosts.test.mjs` (`sharesHostWith places no input, so none is carried into a hypervisor-tier bundle by naming one that runs there (cloister-93132f)`) |

### 13.7.8 Boot-time operator-config error channel (SNI dup-name + similar)

**Added 2026-06-22 from adversarial cycle** (cloister-93d674 / C7-a). The
compiler of the tenant table (`compileDispatchTable`,
`src/routes/tenant-dispatch.ts`) throws on operator config errors with a
message that names the tenant at fault, and BOTH where two claim one host.
That throw is a fail-fast boot gate — exactly what we want for
misconfiguration — but the error *message* is a structured-log-tier surface:
it carries tenant names in plaintext.

| Aspect | Detail |
|---|---|
| **Attack** | An observer with read access to the operator's boot logs (process supervisor stderr, CI job output, container logs aggregated to a third-party tier) learns tenant names from a compile failure. Each of the compiler's errors but an empty name's gives one: a name two rows share, a row whose `matchValue`, `binding` or `mode` it refuses, and, with both names, two rows of one SNI value. The parser and the compose emitter name a tenant they refuse something of, too. |
| **Adversary model** | Boot-log-reader. Strictly inside the operator's trust boundary by definition — the operator *wrote* the names — but the trust boundary leaks if logs are aggregated to a coarser observer tier (centralized log SaaS, infra ops vendor, CI artifact archive). |
| **Mitigation** | **Explicit non-mitigation.** Operator-facing config errors NEED both names for diagnosis — a redacted "duplicate SNI on two tenants" would force an unnecessary `git log -p cluster.toml` dive. The substrate refuses to weaken the diagnostic signal. The threat is the log-tier-boundary, not the error message: operators with a log-aggregator-tier threat model MUST scrub or scope these logs at the supervisor layer. |
| **Residual risk** | Documented and explicit. The substrate trusts the operator's boot-log discipline. This applies to every fail-fast validator: `compileDispatchTable`, `buildKekScopeSource`'s mode collisions, the toml-to-cluster pipeline's `[[bundles]]` schema errors. **Not exhaustive list:** any new compile-time validator that names tenant rows in its error message inherits this residual; new validators do NOT need their own §13.7.8.x sub-entry, but their reviewer should sanity-check the error wording against the same threat model. |
| **Test ref** | The error keeps both names: `test/routes/tenant-dispatch.test.ts` (`rejects duplicate SNI matchValue`), which holds the message whole. Where an operator's logs go has no test: it is an explicit non-mitigation |

### 13.7.9 What ties a signed request to one tenant

**Added 2026-12-20**, after
[ADR-0075](../adr/0075-one-graph.md) §18 changed what a tenant reads. A
tenant's lease check runs inside the tenant (§13.7.1), over the URL the
tenant observes: under interlace-spec 0.1.0 the signature verifies only if
the recipient observes the URL the caller signed
([`wire/lease-envelope.md`](../../interlace-spec/0.1.0/wire/lease-envelope.md)).
This entry says which URL that is behind the router, and what it does not
tell apart.

| Aspect | Detail |
|---|---|
| **What a tenant observes** | The router sends the caller's path, with the row's prefix stripped in path-prefix mode, and its query, to the authority its host dials the tenant at, and workerd sends that authority as `Host` (ADR-0075 §18). The tenant's workerd reports the protocol it received the request by. So a tenant observes `http://<authority><path>`, which is not the URL the caller called in either mode. A tenant served on a unix socket is addressed to `localhost`, so two such tenants observe the same URL for the same path. |
| **Before §18** | An SNI tenant observed its own name as the host, so the URL told SNI tenants apart. A path-prefix tenant observed the router's host and the stripped path, as every other path-prefix tenant did. |
| **Attack** | A tenant's workerd receives each signed request sent to it, whole. Its operator, or code that has taken it over, sends one again through the router to a second tenant. One notme mints every lease in a cluster ([ADR-0034](../adr/0034-multi-tenant-access-spec.md), Tool 4), so the cert chains at the second tenant. The seen-nonce ledger is each tenant's own (§13.7.1), so the nonce is new there. Where both observe the same URL, the signature verifies. The request is admitted if the cert's scope admits it, until the cert expires. |
| **Mitigation (designed, not built)** | A lease names its tenant in its scope (`tenant:<id>:*`, ADR-0034, Tool 4), so a lease for one tenant is refused at another whatever URL was signed. notme mints no such scope, and the lease check reads none. |
| **Not the mitigation** | The host. interlace-spec 0.2.0's [URL canonicalization](../../interlace-spec/0.2.0-draft/URL-CANONICALIZATION.md) (`cloister-aecd26`) takes the scheme, the host and the prefix out of the signed bytes, because a proxy between caller and recipient rewrites them, and the router is such a proxy. It rebuilds none of them from a `Forwarded` header (its Option 6), and the router sends none (ADR-0075 §18, "Not done"). |
| **Residual risk** | None in a cluster cloister renders today: a placement gives a gateway's configuration to one bundle ([ADR-0090](../adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md) §4), so no tenant is a gateway, and a tenant that is not one checks no lease ([ADR-0085](../adr/0085-every-lease-refusal-is-recorded.md)). The first tenant that is a gateway needs the tenant scope minted and checked before it is placed. Its callers also have to sign the URL it observes, which they cannot read from the URL they call. 0.2.0's path-suffix ends that, with the row's `matchValue` as the declared prefix in path-prefix mode. |
| **Test ref** | What the router sends: `test/routes/tenant-dispatch.test.ts` (`forwards an SNI-matched request's path and query to the authority the host dials the tenant at`). Two gateways run as tenants, each pinning an authority of its own, refuse a certificate of the other's: `gen/test/emit-workerd-code.test.mjs` (`each tenant's gateway discloses the peers of its own store and admits its own authority's callers, and no other's (ADR-0030)`). **OPEN**: two tenants under one authority, which a tenant's scope is to tell apart (ADR-0034, Tool 4) |

### 13.7 Summary

| Property | Threat scope | Adversary boundary | Defense |
|---|---|---|---|
| §13.7.1 disclosure-per-tenant | One tenant's attestation chain | Cross-tenant peer enumeration | Router-table dispatch + per-tenant TrustStore DO + byte-equivalent 404 |
| §13.7.2 silence-per-tenant | One tenant's chain integrity | Workerd termination as silencing | DO storage persistence + per-tenant chain ownership |
| §13.7.3 cluster-master = all-cluster-tier | All cluster-tier tenants | Operator-master compromise | Service-tier separation (operator-declared, **design-only — no consumer shipped, cross-tier reject is structural-not-empirical**) |
| §13.7.4 supervisor = catastrophic | All tenants on that supervisor | Supervisor compromise | Explicit non-defense; operator opsec |
| §13.7.5 app_protocol ≠ auth | Cross-tenant access control | Operator misconfiguration | The lease check of the gateway that receives a request (ADR-0007) |
| §13.7.6 pre-auth pipeline | Tenant enumeration + body-bytes DoS | Pre-lease-verify dispatch surface | Byte-equivalent 404 + full-walk path-prefix scan + match/handle WeakMap dedup (cloister-92e846) + unwired-binding warn throttle/redact (cloister-9339c0) + a body held once its certificate is admitted, up to a bound (§11 L.18; the vault route's is W.12, open); the rate of requests is the explicit residual |
| §13.7.7 hybrid-tier alignment | Cluster-tier-on-hypervisor escalation | Lint resolution-rung bypass | The parser holds an input's `trustedTier` to its host's tier, and reads the host by one function with no inference (cloister-93132f, ADR-0089 §5) |
| §13.7.8 boot-time config errors | Tenant-name leak via supervisor stderr | Log-aggregator-tier observer reading boot logs | Explicit non-mitigation; operator scrubs at log-supervisor layer |
| §13.7.9 a signed request and its tenant | A lease used at a second tenant | A tenant's workerd sending on what it received | Per-tenant lease scope (ADR-0034), **designed, not built**; no tenant is a gateway in a cluster cloister renders today |

**Related:**
- ADR-0030 — the substrate decision this defends
- ADR-0030 §A1-A5 — the five-property decision tree
- ADR-0013 — V8 slice-grant inner ring this preserves
- ADR-0021 — per-bundle vault DO instances inside each per-tenant workerd
- §13.2 — original silence-is-evidence invariant (now scoped per-tenant)
- §9 — disclosure endpoint (now per-tenant dispatched)
- Beads: `cloister-f289c8` (epic), `cloister-0ffb3f` (vault), `cloister-0f144c` (router table), `cloister-0f60a8` (secrets in three tiers), `cloister-0ecb6c` (compose emitter), `cloister-0fa3d7` (label validator)


## 13.8 bd substrate binding (ADR-0033 / cloister-c2bd47)

Added 2026-06-24 from the ADR-0033 Phase 1 wiring (`rsry_*` mcpProxy
backend → ROSARY_BUNDLE service binding → rsry MCP server → bd's Dolt
sql-server). Each subsection captures one attacker-facing seam the
binding adds.

### 13.8.1 Cloister-Worker → rsry: the network is the perimeter, no wire auth in Phase 1

| Aspect | Detail |
|---|---|
| **Attack** | A program that reaches rosary's MCP port (8383) issues `rsry_bead_*` calls no lease admitted and no attestation records. |
| **Mitigation (shipped Phase 1)** | Who reaches the port is the perimeter, since rosary asks its caller for no credential. Under compose the port is on one network, made for the gateway's connection to rosary, and is published on no address of the host (ADR-0075 §6, §19). No cross-tenant exposure in single-workerd deployments. |
| **Mitigation (Phase 2, deferred)** | Bearer-token auth mediated by vault per ADR-0024 cred-iso/v1. Token injected by Vault DO at dispatch time; opaque to cloister; rotatable at deploy boundary. Triggers when a deployment shape needs cross-tenant rsry consumption (e.g. ADR-0030 multi-workerd-per-tenant with shared rsry; or external-network-reachable rsry). |
| **Residual risk** | Phase 1 is unauthenticated. A Worker in the gateway's workerd that leaves its V8 sandbox dials what that process dials. On an operator's own machine (`task serve:local`) every program of that machine reaches rosary where the gateway does. Phase 2 tells the gateway's calls from any other's. |
| **Test ref** | Where a call goes: `test/manifest/rsry-backend.test.ts` (`ADR-0033 / cloister-c2bd47 — rsry_* mcpProxy backend pinned in manifest`) and `test/integration/rsry-backend-e2e.test.ts` (`rsry_* mcpProxy: tools/list passthrough (cloister-c2bd47)` and `rsry_* mcpProxy: handles() routing (claim-aware per cloister-8ede3f)`). Who may connect, under compose: the `compose-hold` CI job (`task smoke:compose-hold`) has every bundle of its fixture try a port served on a number, which only its declared callers reach, and `cli/test/cluster/emit-compose.test.mjs` (`emitCompose: a connection over HTTP gets a network of its two ends, and everyone else a network alone`) holds the networks. The `compose-serves` CI job (`task smoke:compose-serves`) dials rosary from each network namespace of this repository's own cluster, and the gateway's alone reaches it. **OPEN**: a call carries no credential that would tell the gateway's from any other's until Phase 2 (ADR-0024) |

### 13.8.2 rsry → bd Dolt: storage trust boundary

| Aspect | Detail |
|---|---|
| **Attack** | A compromised bundle (or a same-user process on the host) writes directly to `.beads/dolt/<repo>/`'s noms files, bypassing rsry's MCP validation and bd's Dolt commit graph. |
| **Mitigation** | rsry's storage is content-addressed via `refs/dolt/data` (per bd's storage model). A direct-noms tampering attempt either (a) breaks Dolt's merkle invariants and surfaces at next `bd dolt push/pull` as a chain divergence, or (b) becomes visible to any cloner who fetches the bead refs. **Silence-is-evidence does NOT hold** for direct-storage tampering at the single-host layer — Dolt's history-rewrite primitive lets a privileged attacker rewrite local history without immediate signal. **It DOES hold across distributed consumers**: once a `bd dolt push` lands on a remote, divergent histories fork on every subsequent pull. |
| **Adversary model** | Privileged operator on the host (`uid` of the rsry/bd process) — explicitly outside the substrate's threat model. The substrate trusts the operator's host hardening, mirroring ADR-0030 §A4's supervisor-trust posture. |
| **Residual risk** | Single-host operator-tier attackers can rewrite local bead history. Multi-host deployments inherit Dolt's distributed-history-merkle-tree audit trail. |
| **Test ref** | **OPEN**: no test here. That a rewritten history shows on a later push or pull is Dolt's property, and a process that runs as rsry's own user is outside this model (ADR-0033) |

### 13.8.3 Two MCP surfaces (`bead_*` BeadStore DO + `rsry_*` rosary): migration in flight (cloister-c8b907)

**Amended 2026-06-24** — was framed as "coexistence is intentional" per ADR-0033 D5; updated post-`cloister-c8b907` migration to reflect deprecation direction.

**Amended 2026-12-27** — the setting that had `bead_create` make its bead in rosary (`BEAD_STORAGE_BACKEND`) is withdrawn, and the gateway attests the calls of rosary's own tools (ADR-0033, Amendment 3).

| Aspect | Detail |
|---|---|
| **Attack** | An operator confuses the two surfaces and writes to one expecting the other to see it. Or: a cluster-tier bundle accesses one expecting cred-iso/v1 scope checks from the other. |
| **Mitigation (current — transition state)** | A tool's name says which store it writes: `bead_*` is the gateway's own, `rsry_*` is rosary's, and `bead_create` makes a bead in the first alone (ADR-0033, Amendment 3). The gateway's own is **deprecated** per ADR-0033 D5, amended 2026-06-24: an isolate says so once (`event: "bead_create.legacy_backend"`, `cloister-f34f7b`), and names the tool that makes a bead in rosary. Both keep the §13.4 audit: a row names its bead by `bead_id` (`cloister-dea77c`), whichever store holds it, and the calls of each store's writing tools are attested (H.9). `test/manifest/rsry-backend.test.ts` pins that both backends are declared, each of its kind. |
| **§13.4 audit reconstitution query** | Rosary's store has no column for a bead's digest (ADR-0033 D5). The audit of a bead reads the TrustStore rows that name it (`bead_id`), whichever store holds it: its creation in the gateway's own store (`bead/v1`), and what each attested call that named it was answered (`answer/v1`), whose `request_hash` is what it was asked. Two access paths: **(a) RPC** — `env.TRUST_STORE.get(env.TRUST_STORE.idFromName("cluster")).attestationsForBead(beadId)` returns `PeerAttestation[]`. First-class substrate surface, no direct storage access required. **(b) Direct SQL** for operator forensics with disk-level access: <br><br>```sql<br>-- For a bead, who asked what of it, and what each was answered<br>SELECT a.content_type, a.content_hash, a.request_hash, a.scope, a.peer_fingerprint, a.created_at<br>FROM peer_attestations a<br>WHERE a.bead_id = '<bead-id>'<br>ORDER BY a.created_at ASC, a.seq ASC<br>;<br>```<br><br>Helper: `attestationsForBead(sql, beadId): PeerAttestation[]` (`src/storage/peer-attestations.ts`). RPC method added 2026-06-24 (commit 7d02708). A bead written without the gateway, or by a tool its route does not attest, has no row there, as one written by a direct call of the store's Durable Object has none. |
| **Adversary model** | Misconfigured operator confusing the surfaces during the transition. Not adversarial; structured deprecation log surfaces the issue. |
| **Residual risk** | Until `cloister-f34f7b` lands, which deletes the gateway's own store and waits for the operator's decision, both surfaces serve. After it only `rsry_*` remains, and the `bead_*` namespace retires or aliases. Doc + tenant page explicit; deprecation log gives ops visibility. |
| **Migration sub-beads** | Sub-bead 1 (`cloister-dea77c`, shipped) — bead_id column + audit query path. Sub-bead 2 (`cloister-decf0d`, shipped) — `BEAD_STORAGE_BACKEND` flag + rsry-mode wire, withdrawn 2026-12-27 for rosary's own tools (ADR-0033, Amendment 3). Sub-bead 3 (`cloister-f34f7b`, deferred) — the DO's deletion. |

### 13.8.4 Coexistence with multi-tenant substrate (ADR-0030)

| Aspect | Detail |
|---|---|
| **Attack** | A per-tenant workerd in the ADR-0030 multi-workerd direction reaches the cluster-wide rsry MCP via its `ROSARY_BUNDLE` service binding and read/writes another tenant's beads. |
| **Mitigation** | Today: not addressed. Phase 1 ships one cluster-wide rsry instance with no per-tenant scope on the wire. The threat surfaces ONLY when ADR-0030 multi-workerd ships AND rsry's wire becomes cross-tenant. Until then, rsry is single-tenant by deployment. |
| **Mitigation (future, Phase 2)** | Per-tenant rsry instances (each tenant has its own `ROSARY_BUNDLE` service binding pointing at a tenant-scoped rsry sidecar), OR per-tenant scope on bd's storage (`BEADS_DIR=<tenant>` or similar), with bearer-token auth enforcing the tenant boundary. Lands when first multi-tenant bd consumer ships. |
| **Residual risk** | Single-tenant only today; multi-tenant requires Phase 2 work. Documented as future-residual; tracked under `cloister-c2bd47` for the Phase 2 sub-bead. |
| **Test ref** | **OPEN**: one rosary serves the whole cluster, with no tenant on its wire. A deployment that shares it among tenants brings the test (ADR-0034) |

### 13.8 Summary

| Property | Threat scope | Adversary boundary | Defense |
|---|---|---|---|
| §13.8.1 cloister↔rsry | A program that reaches rosary's port | Under compose, one network made for the gateway's connection to rosary | Published on no address of the host, and only those two bundles are on it; Phase 2 bearer token deferred |
| §13.8.2 rsry↔bd Dolt | Single-host operator-tier attacker | Operator-trust boundary (per ADR-0030 §A4) | Dolt merkle invariants for distributed audit; single-host outside scope |
| §13.8.3 two MCP surfaces | Misconfigured operator | Doc + test invariant | **Migration in flight (cloister-c8b907)**: sub-bead 1 + 2 shipped; sub-bead 3 (default flip) deferred. Audit-chain reconstitutes via `bead_id` join (see §13.8.3 SQL snippet) |
| §13.8.4 multi-tenant coexistence | Cross-tenant bead read/write | Single-tenant by deployment today | Phase 2 per-tenant rsry instances + bearer-token (deferred); the parser (shipped) refuses a `perTenant` bundle that no tenant reaches (ADR-0078 §6) |

**Related:**
- ADR-0033 — bd substrate binding decision (rsry IS the MCP server; bd is storage)
- ADR-0024 — cred-iso/v1 capability (Phase 2 auth hook)
- ADR-0021 — per-bundle vault DOs (Phase 2 multi-tenant pattern)
- ADR-0030 — multi-workerd substrate (the future this Phase 2 work composes with)
- `docs/tenants/rosary-mcp.md` — operator-facing tenant doc
- Beads: `cloister-9d19e3` (design), `cloister-c2bd47` (impl Phase 1 shipped; Phase 2 deferred)


## 13.9 Local DO SQLite at-rest / same-UID adversary (ADR-0039)

Added 2026-07-05 (`cloister-ffd17b`). §13.7.2 + §13.7.4 defer disk
tamper/read to "operator-tier" as an explicit boundary. That framing
holds for a *server* deployment where the operator owns the box. It is
**too cheap on a local dev machine that runs AI agents**: there, ANY
same-UID process (a malicious skill, a compromised npm postinstall, a
rogue tool — exactly the ADR-0024 adversary) is de-facto "operator-
tier" — it opens the DO SQLite files directly, out of band from the DO
runtime. Verified: all four local DO persistence paths
(`.wrangler/state/v3/do/`, `~/.local/share/cloister/do/`, `/data/do`,
`~/.cache/cloister-dev/do/`) are plaintext, mode 0644; live
`peer_lease_counters` + `seen_nonces` rows read directly. workerd's
`durableObjectStorage` union (`none | inMemory | localDisk`) has no
encryption hook, so the DO runtime cannot seal them itself. ADR-0039
tightens the boundary for local deployments.

### 13.9.1 Same-UID at-rest read (confidentiality)

| Aspect | Detail |
|---|---|
| **Attack** | A same-UID process opens the DO SQLite directly and reads bead content, TrustStore attestations/lease counters, BlobStore CAS, vault metadata. (Credential *values* are already sealed AES-256-GCM per §18; vault *metadata* + all other DOs are plaintext.) Also covers backup/disk exfiltration (Time Machine, iCloud-synced path, stolen disk). |
| **Mitigation (ADR-0039)** | At-rest encryption of the DO storage dir via a KEK held in the OS keystore — the vault KEK schemes ALREADY provide key custody (`apple-password://`/`keychain://` Mac; `secret-tool://`/`keyring://` Linux; `op://`). Mac-first Phase 1: encrypted APFS volume mounted at `CLOISTER_DO_PATH` (ADR-0023 indirection), passphrase in Keychain; covers the whole file incl WAL/-shm. Phase 3: selective column sealing (generalize the §18 vault envelope; HKDF sub-keys per `vault/src/kek-scope.ts`) for secret-valued columns that don't need SQL queryability. |
| **Adversary capabilities** | Same-UID code execution, or offline access to a disk/backup copy. NOT root (§13.7.4 supervisor boundary unchanged). |
| **Residual risk** | While the encrypted volume is MOUNTED, same-UID reads still succeed — Phase 1 defends the offline/backup case, not the live-mounted same-UID reader; Phase 3 column-sealing narrows that. FileVault covers stolen-disk but not backup-copy/synced-dir. |
| **Test ref** | **OPEN**: no test. The task that makes and mounts the encrypted volume, `dev:securevol`, refuses a directory that holds a store already, and nothing checks, when a gateway starts, that its store is on one (ADR-0039's remaining preflight) |

### 13.9.2 Same-UID at-rest tamper (integrity)

| Aspect | Detail |
|---|---|
| **Attack** | A same-UID process REWRITES the DO SQLite: bump `peer_lease_counters` epochs, delete `seen_nonces` to re-enable replay, edit a bead `content_hash`, or delete the plaintext `vault_state` KEK-pin row and re-pin to an attacker KEK spec (the `cloister-fbc6eb` attack). This silently rewrites the §13.2 "silence is evidence" audit chain. |
| **Mitigation (ADR-0039)** | A BLAKE3 integrity manifest over each DO's canonical row-set (not the raw file — WAL makes file hashes unstable; reuse the `*-canonical.ts` serializers), root anchored OUTSIDE the rewritten filesystem (OS keystore or sign-helper), verified at DO-constructor time (the vault checks its key source's pin later, each time it derives its key: `#holdKeySource`, `src/vault-store.ts`). Converts silent tamper → detected-at-boot. Encrypting the vault DO's own SQLite (§13.9.1) also closes the plaintext-KEK-pin re-pin loop. While the vault holds a credential, a re-pin to another key is refused as well: the vault takes a key only when it unseals every credential it holds (§11 V.3; ADR-0014, amended 2026-12-23), and it pins the source of a key it takes and of no other (§11 V.4), so a re-pin to another key takes effect only in a vault that holds no credential, and the refused source is not pinned. |
| **Adversary capabilities** | Same-UID write access to the DO storage dir. |
| **Residual risk** | The manifest DETECTS tamper, does not PREVENT it — pair with §13.9.1. Manifest write-ordering vs commits needs a dirty-shutdown ⇒ warn-not-fail state machine (else false-positive on crash). |
| **Test ref** | What ships is §11's V.3 and V.4: a vault that holds a credential takes no other key, and pins no source it refused. **OPEN**: the integrity manifest (ADR-0039, Phase 2) |

### 13.9.3 Wiring gap: KEK_HELPER binding on the serve path (CLOSED)

| Aspect | Detail |
|---|---|
| **Nature** | Correctness gap, not an attack — it blocked the §13.9.1/.2 mitigations on the `workerd serve` path. |
| **Detail** | ~~Root `config.capnp` declares NO `KEK_HELPER` binding.~~ **FIXED (ADR-0039 Phase 1):** `config.capnp` now declares a `kek-helper` ExternalServer (`127.0.0.1:8786`) + a `KEK_HELPER` service binding on the router. Keystore-backed KEK schemes (`keychain://`, `op://`, `secret-tool://`) now reach the helper on `task serve:local`. Local-only (like `do-storage`) — the helper is a host binary (ADR-0019); CF prod has no host access and `env.KEK_HELPER` is typed `Fetcher \| undefined`, so the absent-binding case is handled. Passes lint-bundle-isolation (KEK_HELPER resolves to an external service; Inv 4). *Since ADR-0075 §14 that external service is named `KEK_HELPER` and the image gives it no address: `task serve:local` gives it `127.0.0.1:8786`, and an image run with no flag leaves it unwired.* |

### 13.9 Summary

| Property | Threat scope | Adversary boundary | Defense |
|---|---|---|---|
| §13.9.1 at-rest read | DO SQLite confidentiality (local) | Same-UID process / backup exfil | At-rest encryption via OS-keystore KEK (ADR-0039); refines §13.7.4 for local |
| §13.9.2 at-rest tamper | DO SQLite integrity + §13.2 audit chain (local) | Same-UID write | BLAKE3 integrity manifest anchored outside FS (ADR-0039); detect-not-prevent |
| §13.9.3 KEK_HELPER wiring | serve-path key custody | Correctness gap | Add KEK_HELPER binding to config.capnp (ADR-0039 Phase 1) |

**Related:**
- ADR-0039 — the local-DO-storage-security decision this defends
- §13.7.2 + §13.7.4 — the operator-tier disk boundary this refines for local
- §13.2 — silence-is-evidence (the audit chain §13.9.2 protects)
- §18 — vault at-rest envelope (the pattern §13.9.1 Phase 3 generalizes)
- ADR-0014 / ADR-0019 — KEK schemes + sign-helper (key-custody primitives)
- ADR-0023 — `CLOISTER_DO_PATH` (the mount indirection Phase 1 uses)
- Beads: `cloister-ffd17b` (research + ADR-0039)

## 13.10 Harness L1 credential proxy (ADR-0040 / cloister-f3e3ae)

Added 2026-07-06 to pin the security boundary for "harness through
cloister" before enabling Anthropic-style API-key custody. This is a
credential and audit plane, not a compute sandbox: Claude Code, Codex,
or another harness still runs host-side unless ADR-0009 supplies a
separate process substrate.

| Aspect | Detail |
|---|---|
| **Attack** | A compromised host-side harness or spawned agent tries to read or exfiltrate the LLM API key, bypass cloister's audit trail, or use the proxy as a service-enumeration oracle. |
| **Mitigation** | API-key credentials live in `CredentialVault`; the production forward path delegates the whole request to the vault DO so plaintext key bytes stay inside that trust boundary. `vaultProxy` is lease-gated, checks manifest `defaultAllowedSubs`, injects only the declared strategy, streams header/query injection responses with the upstream body, emits one receipt/metric per call, and collapses access failures to constant-shape denial bodies. `cluster.toml` is the source of truth for both the route and `gateway.vaultProxyServices`; the shipped Anthropic declaration is safe-closed (`defaultAllowedSubs = []`) until the operator grants a harness identity. |
| **Adversary capabilities** | Host-side process compromise; read access to the harness environment; network access to `/vault/proxy/*`; log-reader access to route denial events. The model still trusts the declared upstream not to echo the credential in its response. |
| **Residual risk** | Stock Claude Code can point at `ANTHROPIC_BASE_URL`, but it does not create Interlace lease headers by itself. `cloister run` starts a shim beside the harness that signs each request with the run's identity (`src/harness-shim`; §11's R rows); a harness started any other way needs one, or an mTLS edge or enterprise gateway that binds the channel to the harness identity. Max/Pro OAuth subscription tokens remain client-keychain credentials, so cloister can receipt those calls only if traffic is routed through it; it cannot claim custody of that token. Body-field injection buffers JSON and is not an SSE path. |
| **Test ref** | The route asks the vault under a lease that covers the service, and no other request: `test/routes/vault-proxy-lease-gate.test.ts` (`shim-signed request passes the live gate and the vaulted key is injected upstream`, `tampered signature is rejected 401 (gate is real)`, `a lease for another service is refused 401, and the upstream is not called` and `bare request with no lease headers (stock harness) is rejected 401`). Only for a caller the declaration names, and no cluster directory ships one that names any: `test/routes/vault-proxy-route.test.ts` (`manifest defaultAllowedSubs gate fires on the FORWARD path too (Bundle F1 / cloister-6ed9ae)`) and `test/manifest/vault-proxy-services.test.ts` (`each admits no caller: an operator names the harness identity it grants`). The declared injection: `test/routes/credential-isolation-conformance.test.ts` (`credential-isolation/v1 injection vectors, through the vault's Durable Object`). The answer as it comes, and nothing of the credential in it, the receipt or the metric: `test/routes/vault-upstream-answer.test.ts` (`streams the upstream's answer to the caller as it comes, with its content type` and `returns nothing of the credential, and the receipt and metric hold none of it, the caller's body or its query`). One shape for every access failure: `test/routes/vault-proxy-rejection-invariant.test.ts` (`and so is every other 404, the route's and the vault's` and `401, 404 and 429 all carry CONSTANT_TIME_ERROR_BODY`). §11's V, W and R rows hold the vault, the injection and a run's certificates. **OPEN**: no test runs a stock harness through it (`cloister-f3e3ae`) |


## 15. Trust-anchor-helper attack surface (cloister-99165e / ADR-0019)

Added 2026-05-12 by adversarial-cycle 2026-05-12 (see
[`docs/security/adversarial-cycles/2026-05-12.md`](adversarial-cycles/2026-05-12.md)).
trust-root-friend's pre-merge review of PR #1 surfaced seven findings
against the leyline-sign-helper implementation. Three independent P1s
together regressed the substrate's trust-root posture below the
predecessor (`scripts/kek-helper.mjs`). PR #1 was held until those three
were closed (§15.A).

The helper's design is ADR-0019's, and the findings were gaps between
that design and the implementation. The helper has been ley-line-open's
crate since 2026-07-09 (ADR-0045), and cloister builds it from the commit
it pins (`task rs:sign:helper`). Each row below names the adversary
capability, the invariant the decision states, the status, and the closing
playbook. The status says what holds at that commit, and keeps what it
said when the row was filed; the other cells are as they were filed.
The tests they name are ley-line-open's: cloister's gate builds the crate
(`rs:sign:host`) and runs none of them.

### Row 15.1 — `GET /resolve` exfiltrates signing-key bytes

| | |
|---|---|
| **Adversary capability** | Any local TCP caller on the helper's loopback port. |
| **Invariant** (ADR-0019 normative req. 13) | Signing-key consumers MUST use `POST /sign`. Signing-key bytes MUST NOT leave the helper. |
| **Status** | **CLOSED** helper-side (§15.A, `cloister-7aaab1`), with NEW-2's caveat. `/resolve` answers 403 to a URL that no prefix in `LEYLINE_SIGN_RESOLVE_ALLOW` begins, and with the variable unset the list names none; the helper refuses to start with an entry that names a signing key (`validate_resolve_allow_prefixes`, `ley-line-open:rs/ll-open/sign/src/bin/helper.rs`). A prefix is matched as text, so an entry that names a parent reaches every item beneath it (NEW-2). The list is the helper's, not a caller's: every caller the helper authenticates may resolve what it names (row 15.2). Original status (preserved for audit trail): "**OPEN** — the helper carries over the `kek-helper.mjs` `/resolve` endpoint with no path / scheme allow-list. `curl http://127.0.0.1:8786/resolve?url=keychain://com.cloister/master-sk` returns the raw 32-byte master signing seed." |
| **Detection** | None today. Helper logs URL scheme only, not URL remainder. |
| **Recovery** | Master rotation. Blast radius cluster-wide (master_sk forges every lease). |
| **Closing playbook** | Delete `/resolve` outright, OR allow-list to non-signing-key URLs via a deploy-time `--allow-resolve=<scheme:keystore-prefix>` list, OR partition the keystore namespace such that `/resolve` cannot address the signing-key namespace. Test pinned at `ley-line-open:rs/ll-open/sign/tests/host_adversarial.rs` (`resolve_must_reject_signing_key_urls`). |
| **Tracking** | Bead `cloister-7aaab1` (P1). |

### Row 15.2 — Loopback bind is not UID-scoped

| | |
|---|---|
| **Adversary capability** | Any local UID; any container co-tenant in host netns; any malicious page the operator visits (via simple-POST CSRF — see 15.5). |
| **Invariant** (ADR-0019 §"Implementation pins" + helper module comment) | Cross-UID access blocked by OS process scoping when the helper runs as the user. |
| **Status** | **CLOSED** for a caller that holds no token (§15.A: cycle-1 code, cycle-2 deploy). When `LEYLINE_SIGN_CALLER_TOKENS` gives tokens, the helper answers a request to `/sign` or `/resolve` that bears none of them with 401, comparing in constant time, and `--require-auth` refuses to start with none (`ley-line-open:rs/ll-open/sign/src/host/auth.rs`, `server.rs`). The vault sends its own, the token `KEK_HELPER_TOKEN` binds, and asks nothing without it; `task helper:start` runs the helper with that token alone and `--require-auth` (ADR-0019, amended 2026-12-23; row V.5). Before that amendment the vault sent none, so it could read its key only from a helper run with no tokens, which authenticates no one. The listener is still loopback TCP, which carries no peer UID: the token is the one check of who asks, and closing-playbook option (a) is the helper's to offer. Original status (preserved for audit trail): "**OPEN** — claim is false on Linux and macOS. Loopback TCP has no UID scoping. The helper's own `ratelimit.rs:13-23` comment asserts the protection; the implementation provides none." |
| **Detection** | None. |
| **Recovery** | Master rotation. |
| **Closing playbook** | One of: (a) UDS + peer-credential check (`SO_PEERCRED` on Linux, `getpeereid()` on macOS); (b) bearer-token auth where router and helper share a deploy-time secret; (c) mTLS. (a) is strongest; (b) is cheapest; (c) is over-engineered for same-host transport. Test pinned at `ley-line-open:rs/ll-open/sign/tests/host_adversarial.rs` (`sign_must_require_authentication`). |
| **Tracking** | Bead `cloister-7afedc` (P1). |

### Row 15.3 — Rate-limit identity is wrong

| | |
|---|---|
| **Adversary capability** | Any caller reaching `/sign` (see 15.2). |
| **Invariant** (ADR-0019 normative req. 10) | Rate-limit is per source UID. |
| **Status** | **CLOSED** (§15.A, `cloister-7b5b9d`). `/sign` and `/resolve` check the limiter under the caller `authenticate` names (`ley-line-open:rs/ll-open/sign/src/host/server.rs`). A helper run with no tokens names every caller `ANONYMOUS_CALLER`, so its requests share one bucket: the limit is a caller's own only when the helper runs with tokens, as `task helper:start` runs it (row 15.2). Original status (preserved for audit trail): "**OPEN** — implementation keys the limiter HashMap on `current_uid()` of the helper's own process, not the caller. One global bucket. A single hostile caller saturates it and DoSes legitimate signing for everyone." |
| **Detection** | Structured emit fires on rate-limit reject, but doesn't disambiguate caller identity (because there isn't one). |
| **Recovery** | None during the attack — wait for the bucket to refill. |
| **Closing playbook** | Add per-caller identity (lands with 15.2's auth fix) AND key the limiter on that identity. Test pinned at `ley-line-open:rs/ll-open/sign/tests/host_adversarial.rs` (`rate_limit_must_be_per_caller`). |
| **Tracking** | Bead `cloister-7b5b9d` (P1). |

### Row 15.4 — Supervisor does not verify binary at launch

| | |
|---|---|
| **Adversary capability** | Same-UID write to the helper binary's path (`~/.cargo/bin/leyline-sign-helper` on Linux, `/usr/local/bin/leyline-sign-helper` on macOS — both user-writable). |
| **Invariant** | Supervisor MUST refuse to launch a binary whose hash drifts from a pinned attestation. |
| **Status** | **OPEN** (`cloister-7bb456`): nothing that starts the helper checks the binary it starts. Neither repository ships a supervisor unit: `task helper:start` builds the helper and runs it in the foreground, and a unit an operator writes checks what its operator has it check. `/healthz` says a `build_sha`, which is `unknown` in the helper that task builds, since nothing sets it at build time (`LEYLINE_SIGN_BUILD_SHA`, `ley-line-open:rs/ll-open/sign/src/host/health.rs`), and a binary put in the helper's place would answer for itself. Original status (preserved for audit trail): "**OPEN** — launchd plist + systemd unit launch the binary unconditionally. Same-UID-write attacker swaps the binary, supervisor relaunches it on next start (or after SIGHUP), keystore ACL extends to the impostor. Compounds with 15.1 (impostor uses `/resolve` to exfil)." |
| **Detection** | None unless operator manually `shasum`s the binary. |
| **Recovery** | Reinstall + master rotation. |
| **Closing playbook** | Supervisor-side `ExecCondition=` (systemd) / pre-launch script (launchd) that verifies a signed manifest. Or use the OS package manager's signing chain. Or add a `--require-build-sha=<sha>` flag the supervisor passes. Test pinned at the deploy layer, not the helper unit — note as "documented gap; supervisor-side test, not unit test." |
| **Tracking** | Bead `cloister-7bb456` (P2). |

### Row 15.5 — Localhost CSRF via simple-POST

| | |
|---|---|
| **Adversary capability** | A page the operator visits in a browser. No special access needed. |
| **Invariant** | The helper rejects requests not originating from cloister-router. |
| **Status** | **CLOSED** (§15.A, `cloister-7c2179`). `/sign` authenticates its caller first, by a token no web page holds (row 15.2), then answers 415 to any `Content-Type` but `application/json`, before it parses the body (`post_sign`, `ley-line-open:rs/ll-open/sign/src/host/server.rs`). Original status (preserved for audit trail): "**OPEN** — `/sign` accepts any `Content-Type`. `text/plain` is CORS-safelisted → no preflight → cross-origin `fetch` from a malicious page POSTs JSON, helper parses regardless of declared content-type, master_sk signs attacker-chosen payload. Attacker doesn't need to *read* the response; the signature is the side effect." |
| **Detection** | None. |
| **Recovery** | Master rotation (the attacker can hold a valid signature on any payload of their choosing). |
| **Closing playbook** | Strict `Content-Type: application/json` enforcement (returns 415 otherwise), OR a custom header (`X-Helper-Auth: ...`) that forces CORS preflight. Composes with 15.2's auth fix. Test pinned at `ley-line-open:rs/ll-open/sign/tests/host_adversarial.rs` (`sign_must_reject_csrf_content_types`). |
| **Tracking** | Bead `cloister-7c2179` (P2). |

### Row 15.6 — Content-Length cap bypassable

| | |
|---|---|
| **Adversary capability** | Any authenticated caller (or any caller, today, given 15.2). |
| **Invariant** (ADR-0019 normative req. 3) | Request body MUST be ≤ 64 KiB. |
| **Status** | **CLOSED** (2026-06-17, cloister-d0f0f3) — `tower_http::limit::RequestBodyLimitLayer::new(64 * 1024)` installed in `host::server::build_router`, layered around `content_length_guard`. The guard fast-paths the with-CL case to the spec'd `{"error":"payload_too_large", ...}` 413 JSON body; the layer is the safety net for the no-CL / chunked-transfer case. Original status (preserved for audit trail): "**OPEN** — `content_length_guard` enforces the cap when a `Content-Length` header is present, but the fallthrough on missing CL lets the request through to axum's 2 MiB default (30× the spec'd ceiling). Helper's own source comment admits the gap and points at the unhandled fix." |
| **Detection** | None. |
| **Recovery** | None needed (no key compromise), but allows amplifying request memory cost during DoS. |
| **Closing playbook** | One-line fix: install `tower_http::limit::RequestBodyLimitLayer::new(64 * 1024)`. Test pinned at `ley-line-open:rs/ll-open/sign/tests/host_adversarial.rs` (`sign_must_enforce_body_size_cap`, the no-CL chunked path, and `sign_body_size_cap_boundary`, the with-CL 63/64/65 KiB boundary triple). **Rejection-signal note (cloister-d0f0f3):** the test accepts EITHER HTTP 413 (preferred — both the layer and the guard produce this) OR a connection-reset / empty response, because hyper's chunked-transfer abort path can RST the stream before the layer's IntoResponse runs. Both signals are equivalent for the invariant: the body never reaches the handler. The original "expect 413, exactly" assertion was the source of the parallel-test-load flake closed by cloister-d0f0f3. |
| **Tracking** | Bead `cloister-7c737a` (P2, original); closed by `cloister-d0f0f3` (test de-flake + boundary test + layer install confirmation, 2026-06-17). |

### Row 15.7 — ed25519-dalek pin drift

| | |
|---|---|
| **Adversary capability** | None directly exploitable today. The defense being eroded is a defense-in-depth claim, not a load-bearing invariant. |
| **Invariant** (ADR-0019 §"Implementation pins") | `ed25519-dalek` pinned at `2.1.x` for the constant-time guarantees + algorithmic-substitution defense documented in the math-friend dual review. |
| **Status** | **CLOSED** (`cloister-7cd202`) by the decision's amendment (ADR-0019, amended 2026-12-26), one of this row's two playbooks. The crate is ley-line-open's since ADR-0045, so its manifest names the library (`ed25519-dalek = "3"`, `ley-line-open:rs/ll-open/sign/Cargo.toml`), and `rs/Cargo.lock` here records the version cloister builds the helper with, and its checksum. The amendment says what holds each thing the pin stood for, and states no version to drift from. `task rs:audit`, a part of `task verify`, holds the lock to the published advisories. The build's identity at `/healthz` is row 15.4's. Original status (preserved for audit trail): "**OPEN** — `rs/crates/sign/Cargo.toml:15` declares `version = "2.1"` (caret-pin = `^2.1` = `>= 2.1.0, < 3.0.0`). `rs/Cargo.lock:142` resolves to `2.2.0`. Documented promise diverges from shipping artifact." |
| **Detection** | Manual `cargo audit` / `cargo tree`. No CI gate today. |
| **Recovery** | Bump to `2.2.x` and amend the ADR with a math-friend re-review, OR tighten the pin to `~2.1` / `=2.1.x` and let CI block 2.2 entries. |
| **Closing playbook** | Two-line `Cargo.toml` fix (pin tightening) OR an ADR amendment. Pair with a CI check that asserts Cargo.lock's `ed25519-dalek` entry matches the ADR's documented version. Also wire `LEYLINE_SIGN_BUILD_SHA` (currently `option_env!` → `"unknown"` at `host/health.rs:35-38`) so `/healthz` exposes the binary identity for operator audit. |
| **Tracking** | Bead `cloister-7cd202` (P2). |

### Vectors checked and cleared (audit trail)

trust-root-friend's cycle checked the following and found no exploitable
vector under the documented threat model. Recording here so the next
cycle doesn't re-discover them as "open":

- **kid (SHA-256(pubkey)[:8]) collision.** 64-bit kid is used only as a
  response field and rotation-detection signal, NOT as a cache lookup
  key (cache is keyed by `(URL spec, SHA-256(bytes))`). Birthday-attack
  irrelevant under this design.
- **Cache poisoning race.** Concurrent requests that observe different
  keystore bytes serialize correctly through the `Mutex<SigningKey>`;
  each request signs with the bytes it observed at read time.
- **Keystore-source switch via env mutation.** No env-var indirection
  in the spec carrier; URL is in the request body at call time. The
  attack surface is "who controls request bodies" (covered by 15.2 +
  15.5), not "who controls env."
- **macOS Keychain TTY-prompt blocking.** Helper uses the `keyring`
  crate (not `security` CLI); first-use prompts go through the user
  session under `SessionCreate`. Spec'd OK via supervisor README's
  macOS partition-list section.
- **Symlink-TOCTOU on `file://`.** `read_file_bytes` checks
  `is_symlink()` then `std::fs::read`. A directory-write attacker
  could in principle race. Practical exploitability is low (write to
  the keystore directory is already in the trust-root surface).
  Documented; not filed.

### Status

At this cycle, PR #1 (`cloister-99165e-leyline-sign-helper`) was held
pending fixes for rows 15.1, 15.2, 15.3 (P1) at minimum. §15.A records
the second cycle, which verified them closed, and rows 15.5 and 15.6 with
them. Row 15.7 closed with ADR-0019's amendment of 2026-12-26. Row 15.4
is open.

**Related:**
- ADR-0019 — the spec these rows hold accountable to
- ADR-0020 — the adversarial-team charter that surfaced these
- `docs/security/adversarial-cycles/2026-05-12.md` — the cycle report
- Beads: `cloister-7aaab1`, `cloister-7afedc`, `cloister-7b5b9d`,
  `cloister-7bb456`, `cloister-7c2179`, `cloister-7c737a`,
  `cloister-7cd202` — one per row
- Parent: `cloister-1f249f` (adversarial team rotation)

## 15.A. Verification cycle 2026-05-12 (cycle 2)

trust-root-friend's second cycle on PR #1 verified the cycle-1 fixes
landed in commit `de51d86`. Six rows (15.1, 15.2, 15.3, 15.5, 15.6,
15.7) checked; five closed code-side, one deferred (15.4), three new
findings filed. NEW-1 was a P1 deployment-shape regression that
re-opened §15.2 verbatim for any operator following the supervisor
templates verbatim — closed in commit `af794fb`.

This section is that cycle's record, as it was on its date. What holds now
is in §15's rows. Of what it left open, row 15.4 still is. NEW-2: the
helper now refuses to start with an allow-list entry whose text looks like
a signing key's name, and an entry that names a parent still reaches what
is beneath it (row 15.1). NEW-3 has nothing left to check: ADR-0019 states
no version since its amendment of 2026-12-26 (row 15.7).

### Per-row status

| Row | Cycle-2 verdict | Notes |
|---|---|---|
| 15.1 | **VERIFIED CLOSED** (code-side) + **NEW-2** (P2, follow-up) | Allow-list deny-all works; string-prefix match has the operator-naming-hygiene caveat → NEW-2. |
| 15.2 | **VERIFIED CLOSED** (cycle-1 code + cycle-2 deploy) | Cycle-1 added bearer-token auth. Cycle-2 added `--require-auth` flag + supervisor templates pin the env (`cloister-9bd96c`). Operators get fail-stop at startup if env is unset. |
| 15.3 | **VERIFIED CLOSED** | Per-caller rate-limit working at both unit-test and integration layer. |
| 15.4 | **DEFERRED** (P2; cloister-7bb456) | Supervisor binary integrity remains as documented follow-up. Phase-D binary-attestation design is the proper closing playbook. |
| 15.5 | **VERIFIED CLOSED** | Strict Content-Type rejects all variants of CSRF simple-POST (text/plain, form-urlencoded, multipart, mismatched case). |
| 15.6 | **VERIFIED CLOSED** | Chunked-transfer 128 KiB body returns 413 via `RequestBodyLimitLayer`. |
| 15.7 | **PARTIALLY CLOSED** + **NEW-3** (P3) | Cargo.toml pinned `~2.1`, Cargo.lock at `2.1.1`. CI lint to prevent drift not added → NEW-3 follow-up bead. |

### New findings (filed this cycle)

| # | Severity | Status | Bead | Summary |
|---|---|---|---|---|
| NEW-1 | P1 | **SHIPPED 2026-05-12** | `cloister-9bd96c` | Supervisor templates wired `--require-auth` + env-file. Operator-skip-token path now fail-stops at startup with a structured error pointing at the env var. |
| NEW-2 | P2 | DOCUMENTED; code follow-up filed | `cloister-9bee1f` | `/resolve` allow-list is string-prefix match. Loud warning in supervisor template headers; code-side namespace-partition is the proper close, deferred. |
| NEW-3 | P3 | FILED | `cloister-9bfbf6` | No CI lint for ed25519-dalek pin drift. `scripts/lint-ed25519-pin.sh` + wire into `task verify` is the close. |

### Pre-merge disposition

PR #1 is now **MERGE OK** for the security surface trust-root-friend
covers. Final pre-merge checklist before squash-merge:

- [x] All 5 cycle-1 P1/P2 code findings closed (15.1, 15.2, 15.3, 15.5, 15.6, 15.7).
- [x] Cycle-2 NEW-1 (deployment shape) closed.
- [x] Adversarial test suite (`tests/host_adversarial.rs`) green.
- [x] Existing host integration suite green.
- [ ] NEW-2 + NEW-3 land as follow-up beads (not merge-blocking).
- [ ] §15.4 supervisor binary-attestation remains follow-up.
- [ ] Other red-team specialists (oracle, isolation, replay, silence)
  not yet dispatched on this PR — their findings, if any, can land in
  follow-up cycles.

Lifecycle going forward: when the helper rotates to add features or
when keystore-source schemes change, re-dispatch trust-root-friend.
Other specialists rotate per the ADR-0020 cadence.

**Related:**
- `docs/security/adversarial-cycles/2026-05-12.md` — full cycle report
- Beads: `cloister-7aaab1` `cloister-7afedc` `cloister-7b5b9d`
  `cloister-7c2179` `cloister-7c737a` `cloister-7cd202` (cycle 1) +
  `cloister-9bd96c` `cloister-9bee1f` `cloister-9bfbf6` (cycle 2).
- Parent: `cloister-1f249f` (adversarial-team rotation).

## 16. Oracle audit (oracle-friend cycle 2026-05-12)

oracle-friend's first dispatch. Targets: vault DO 403/404 distinguishability
(noted in passing by dos-friend's pilot; never formally filed) +
disclosure endpoint §9.4.b CLOSED-claim re-verification.

### Row 16.1 — Vault DO 403/404 status-code enumeration oracle (CLOSED)

| | |
|---|---|
| **Adversary capability** | A bundle that can call vault via DO RPC with a valid `subjectFp` (i.e., the gateway-internal contract). Only `cloister-router` calls the vault today; the first other bundle that does (ADR-0021) has this capability. |
| **Invariant** | The vault RPC surface MUST NOT distinguish "credential row exists but caller_sub does not match `allowedSubs`" from "no credential row." Both cases collapse to a single 404 with a constant-shape body. Mirrors §9.4.b's disclosure-endpoint playbook. |
| **Status** | **CLOSED** — `cloister-aa9376`. When this cycle ran, the status told the two apart. No credential, a caller the row's `allowedSubs` does not name, and a credential stored for another upstream are now one 404 with one body, each after an access check (`#proxyRequestInner`, `src/vault-store.ts`): `test/vault-store.test.ts` (`vault proxyRequest: no-row and scope-mismatch return byte-equal 404s`) and `test/routes/vault-proxy-rejection-invariant.test.ts` (`and so is every other 404, the route's and the vault's`). |
| **Detection** | Probe enumeration would saturate the F1 rate-limit budget (cost 5/proxy → ~12 probes/sec) and emit `vault.rate_limit_reject` events. Silent until cumulative-RPS-anomaly alerts wire (`red-team:silence` queue). |
| **Recovery** | None needed: it closed while the gateway was the vault's one caller. |
| **Closing playbook** | As done: 403 collapsed into 404 in `#proxyRequestInner`, which runs `checkAccess` where there is no row too. The structured log keeps the reason; the wire answer is byte-identical. |
| **Tracking** | Bead `cloister-aa9376`. |

### Row 16.2 — `checkAccess` glob-loop timing sub-oracle (DEFERRED)

| | |
|---|---|
| **Adversary capability** | Same as 16.1, whose closing leaves this the dominant variance. |
| **Invariant** | Glob-match wall-clock cost MUST NOT leak `allowedSubs` structure. |
| **Status** | DEFERRED. Sub-ms variance below workerd's 1ms `performance.now()` quantization floor; not standalone-exploitable today. Re-evaluate with the vault's first caller that is not the gateway. |
| **Closing playbook** | Constant-time glob-match (run all patterns to completion regardless of any early `return true`). Same shape as the byte-equality scan in `host/auth.rs::ct_eq`. |
| **Tracking** | Paragraphed in `cloister-aa9376`; not separately filed. |

### §9.4.b verification — REMAINS CLOSED

oracle-friend's code-path audit on `src/routes/disclosure.ts` confirmed
every 404-emitting branch flows through:

  - `peerHasChain` (constant-cost SELECT 1 ... LIMIT 1)
  - `constantTimeErrorResponse` (fixed 256-byte body, three-header set;
    `notFound` since 2026-12-25)

Held by `test/routes/disclosure.test.ts` (`returns the SAME constant-time body for not_found vs bad_cursor (no oracle)`
and `indistinguishability: gate-on auth-fail body == gate-off not-found body`)
and `test/trust-store.test.ts` (`returns the same boolean shape regardless of chain length (constant-cost contract)`).
Since 2026-12-27 the trust store checks a cursor a request brings beside the
probe, whatever else refuses the request: `test/routes/disclosure.test.ts`
(`asks the trust store the same whatever refuses a request, of the cursor it brings too (threat model §9.4.b)`).
Empirical bench at `docs/perf/2026-05-10-disclosure-endpoint.md`
records delta = 0.060 ms inside workerd's 1ms quantization floor.

**§9.4.b REMAINS CLOSED.** No response-shape, header, or pagination
side-channel surfaced that the bench misses.

### Vectors checked and cleared (oracle-friend audit trail)

For the next cycle's reviewer:

- **Disclosure response-size leak.** Constant 256-byte body via
  `constantTimeErrorResponse`. Cleared.
- **Disclosure header leak.** Fixed three-header set on 404. Cleared.
- **Disclosure pagination past-end-of-chain oracle.** `from_seq = N`
  past chain end falls through to the same 404 as no-peer. Cleared. (Since
  2026-12-24 a page holds the peer's lease counter too, so one past the end of
  a chain answers with that. Where a page starts is the gateway's to say: it
  comes from a signed cursor alone.)
- **Disclosure auth-fail vs no-peer.** Lease gate's `rejectReason`
  merges into the constant-time path after `peerHasChain` runs on
  every branch. Cleared.
- **Disclosure bad-cursor vs no-peer.** Same `rejectReason` merge.
  Cleared.
- **`peerHasChain` row-count proportionality.** Two `SELECT 1 ... LIMIT 1`
  queries; SQLite short-circuits. Constant RPC marshaling cost. Cleared.
- **Vault response body credential leak across 403 path** (a 404 since 16.1
  closed). `buildErrorResponse` is given a refusal's kind and the service's
  name, and since 2026-12-28 nothing of the credential:
  `test/vault-store.test.ts` (`returns 404 (not 403) when callerSub is not in allowedSubs`)
  and `test/security/prompt-injection.test.ts` (`the denial response does not contain the credential bytes`).
  Cleared.

**Related:**
- ADR-0020 — adversarial-team charter
- `docs/security/adversarial-cycles/2026-05-12.md` — cycle 1 + cycle 2 + oracle-friend cycle report
- Beads: `cloister-aa9376` (16.1), parent `cloister-1f249f`


## 17. Nono swap supply-chain expansion (2026-05-13 cycle)

Inline (not weekly-cadence) adversarial cycle gated the merge of
`cloister-2a0faa`. The initial commit swapped `keyring = "3"` for
`nono = "0.54"` for unified scheme dispatch. Six specialists dispatched
in parallel surfaced 17 findings across 5 cross-cuts; the cycle's
heaviest finding (supply-chain expansion, §17.1) escalated to a
follow-up that **feature-gated the heavy backends** under
`host-extras`. Default `host` deploys now bind directly to
`keyring = "3"` for `keychain://` / `secret-tool://` / `keyring://`
and avoid the sigstore-verify / aws-lc-rs / landlock closure. Operators
who need `op://` (1Password) or `apple-password://` integration opt in
via `--features host,host-extras`. Full cycle artifact:
`docs/security/adversarial-cycles/2026-05-13-nono-swap.md`.

### Row 17.1 — Supply-chain expansion via sigstore-verify / aws-lc-rs / landlock (CLOSED this cycle — feature-gated under host-extras)

| | |
|---|---|
| **Adversary capability** | Compromise of any of 12+ transitive crates that become reachable from `leyline-sign-helper` when nono is in the dep graph: sigstore-verify, sigstore-trust-root, sigstore-crypto, sigstore-rekor, sigstore-bundle, sigstore-tsa, sigstore-merkle, sigstore-types, aws-lc-rs (+ aws-lc-sys bindgen C), rustls-webpki, x509-cert, landlock. |
| **Invariant** | ADR-0019 §"Implementation pins" must enumerate the transitive trust base. Operators MUST be able to deploy without the heavy closure when they don't need 1P / Apple Passwords. |
| **Status** | **CLOSED — feature-gated.** Cargo features split into `host` (baseline: keychain/secret-tool/keyring/file via direct `keyring = "3"`; no nono in the dep graph) and `host-extras` (additive: adds nono + enables `op://` / `apple-password://` schemes). Default `host` deploys have ~245 lines in `cargo tree`; opt-in `host,host-extras` deploys have ~559 lines. The sigstore-verify / aws-lc-rs / landlock closure is reachable ONLY when an operator explicitly opts in. The 1Password / Apple Passwords schemes (which need nono's URI validators) cfg out cleanly without affecting the wire shape or any other scheme. **Defense-in-depth:** `task rs:audit` Taskfile target added (`cargo audit --deny warnings` + `cargo deny check` against `rs/deny.toml`); folded into `task verify` (strict CI gate). Long-tail attestation tracked by `cloister-8df072`. **Linux build env:** no system package. The `host` feature's `keyring` dep reads the Secret Service over `zbus`, a D-Bus client in Rust (`async-secret-service`), so nothing links libdbus. macOS uses `apple-native` (Security framework). |
| **Detection** | CI fails on new advisory against any reachable crate; PR review surfaces any new `dep:` line added to the `host` feature (vs. `host-extras`) because that's the gate operators rely on. |
| **Recovery** | If a CVE drops against a host-extras-only crate, operators can rebuild with default `host` only and lose 1P/Apple Passwords integration until the upstream is patched. |
| **Closing playbook** | Done. Run `task rs:audit` in CI on every PR; quarterly `cargo-vet`-style attestation via `cloister-8df072`. Future schemes that need a fat dep should land under a similar opt-in feature, never under default `host`. |
| **Tracking** | `cloister-2a0faa` (this commit) + `cloister-8df072` (long-tail attestation). |

#### Row 17.1 amendment — REOPENED and re-closed (2026-08-05, cloister-17e502)

The closing playbook above predicted the recurrence in as many words: *"Future
schemes that need a fat dep should land under a similar opt-in feature, never
under default `host`."* It then happened.

`cloister-17e502` replaced the krunvm shell-out with `leyline-runtime`, LLO's
first-party execution API. That crate uses `nono` as its enforcement
mechanism — unconditionally and correctly, since nono is what applies the
confinement — so adding it as a plain dependency pulled the sigstore /
aws-lc-rs / rustls closure back into the **default** dep graph of
`cloister-host-runtime`, undoing exactly what this row closed.

**Detection worked, by the mechanism this row installed.** `task rs:audit` failed
in `task verify` — not on an advisory but on a *license*: `webpki-root-certs`
(CDLA-Permissive-2.0), reached via `reqwest → rustls-platform-verifier`. Neither
`task lint` nor the crate's own tests noticed, because both were green: the code
was correct, and the closure was the problem.

**Re-closed the same way.** `leyline-runtime` is now `optional = true` behind a
`llo-execution` feature; `default = []`. A default build links no execution
backend at all, and `HostRuntime::launch` answers `BackendUnavailable` —
"refusing an unconstrained fallback". That is the correct posture rather than a
degradation: an operator who has not opted into the closure has not opted into
executing tenants either. The refusal names the feature, so a default build reads
as deliberate rather than broken.

**What this row now also asserts:** the gate is on the DEFAULT feature set. A
check that only ever runs with every feature enabled cannot see this class of
regression, because the closure is present by construction there.

### Row 17.2 — POST /sign has no per-caller URL allow-list (CLOSED this cycle)

| | |
|---|---|
| **Adversary capability** | A bearer-token holder (e.g., compromised `caller_name=router`) sends `POST /sign {url: "op://attacker-vault/their-key/field", payload_b64: "..."}`. Helper resolves the URL through nono, dispatches to subprocess (or via PATH-hijack if 17.3 also open) and signs the caller's payload under attacker-supplied bytes. Defeats ADR-0019's "signing-key bytes never leave the helper" load-bearing premise. |
| **Invariant** | `/sign` MUST consult a per-caller URL allow-list. With `--require-sign-allow` the helper MUST NOT start without one. Mirror of `/resolve`'s `LEYLINE_SIGN_RESOLVE_ALLOW` discipline. |
| **Status** | **CLOSED** for a helper that is given a list. `/sign` answers 403 to a URL that none of its caller's prefixes in `LEYLINE_SIGN_SIGN_ALLOW` begins (`SignAllowList`, `ley-line-open:rs/ll-open/sign/src/host/allowlist.rs`; ley-line-open's `sign_must_reject_url_not_in_allow_list` and `sign_allow_is_per_caller_not_global`). Given none, it takes any URL its keystore reads, unless `--require-sign-allow` makes it refuse to start. So what starts a helper gives it a list: `task helper:start`, which runs the vault's, gives one that allows nothing, and the flag (ADR-0019, amended 2026-12-26; §11 row V.6), and an operator whose helper signs gives it theirs (ADR-0019, normative requirement 14). |
| **Detection** | ley-line-open's tests, and `dev/test/helper-start.test.mjs`, which runs the pinned helper as the task does. The helper logs a refusal with the caller's name, and logs at its start whether it was given a list. |
| **Closing playbook** | Done on `fix/cloister-2a0faa`. |
| **Tracking** | `cloister-2a0faa` (closed). |

### Row 17.3 — `op` / `security` shell-out via $PATH (CLOSED this cycle)

| | |
|---|---|
| **Adversary capability** | An attacker with same-UID filesystem write drops `~/bin/op` (or any path that precedes `/usr/local/bin` in the helper's `PATH`). Nono's `Command::new("op")` uses Rust's `$PATH` lookup; the hostile `op` shim receives the URI as argv, returns 32 attacker-chosen bytes, helper signs with them. Same for `security` on macOS. |
| **Invariant** | `op://` and `apple-password://` schemes MUST use an operator-pinned absolute path to the CLI binary. Subprocess env MUST be `env_clear`-ed with an explicit allow-list (HOME, OP_SERVICE_ACCOUNT_TOKEN, OP_SESSION_*, OP_ACCOUNT, OP_DEVICE for `op`; HOME only for `security`). |
| **Status** | **CLOSED** — `keystore::read_op_bytes` / `read_apple_password_bytes` bypass nono's `Command::new("op")` bare-name lookup; require `LEYLINE_SIGN_OP_BIN` / `LEYLINE_SIGN_SECURITY_BIN` env to be set to an absolute path to an extant file. Refuses with 404 (constant-time) otherwise. Env is `env_clear`-ed; minimal PATH (`/usr/bin:/bin:/usr/local/bin`) + allow-list var inheritance. Subprocess wall-clock cap 4500ms (under helper's 5s SIGN_TIMEOUT). |
| **Detection** | A `host-extras` build logs at its start whether each of the two is pinned to a file (`log_subprocess_pin`, `ley-line-open:rs/ll-open/sign/src/bin/helper.rs`). |
| **Closing playbook** | Done. Note: nono upstream issue filed (`cloister-nono-upstream-env-clear`) requesting an `env_clear` API at the nono dispatch layer so other consumers benefit. |
| **Tracking** | `cloister-2a0faa` (closed) + `cloister-nono-upstream-env-clear` (follow-up). |

### Row 17.4 — Toolchain pin not enforced in CI (CLOSED this cycle)

| | |
|---|---|
| **Adversary capability** | A PR deletes `rs/rust-toolchain.toml` or bumps `channel`; CI's `dtolnay/rust-toolchain@stable` silently falls back. Reproducible-build provenance breaks. |
| **Invariant** | The pinned toolchain in `rs/rust-toolchain.toml` MUST match the documented version in ADR-0019. CI MUST refuse to build if the file is missing or its channel diverges. |
| **Status** | **CLOSED** — `task rs:audit` Taskfile target asserts the channel pin via grep. Folded into `task verify`. CI step pins `dtolnay/rust-toolchain` to the documented version explicitly. |
| **Closing playbook** | Done. Future: `cargo-vet` integration tracked under `cloister-8df072`. |
| **Tracking** | `cloister-2a0faa` (closed). |

### Row 17.5 — `?decode=` query-string passthrough on signing schemes (CLOSED this cycle)

| | |
|---|---|
| **Adversary capability** | Cloister's prior `parse_spec` passed `?decode=go-keyring` and any future `?decode=*` value verbatim into nono's `keyring://` dispatcher, which invokes `apply_keyring_decode` → reaches `nono::trust::base64::base64_decode` → entry point to nono's trust module (which links sigstore-verify et al). Compounds with 17.1 (supply-chain expansion). Also creates a latent kid-aliasing surface (replay F1). |
| **Invariant** | Signing-scheme URIs MUST NOT contain query strings or fragments. `parse_spec` rejects at the cloister boundary. |
| **Status** | **CLOSED** — `parse_spec` rejects `?` and `#` for all schemes with `BadRequest`. Tests: `parse_spec_rejects_query_strings`, `parse_spec_rejects_fragments`, `sign_rejects_url_with_query_string`. |
| **Closing playbook** | Done. |
| **Tracking** | `cloister-2a0faa` (closed). |

### Row 17.6 — Blocking nono call pins tokio worker threads (CLOSED this cycle)

| | |
|---|---|
| **Adversary capability** | N+1 concurrent `POST /sign` against `op://` (or any nono subprocess scheme), where N = `2 * num_cpus` (default tokio worker count). Each request: synchronous `nono::keystore::load_secret_by_ref` runs on a tokio worker, `wait_with_timeout` uses blocking `std::thread::sleep(100ms)` polling for up to 30s. Axum's 5s outer timeout abandons the future but doesn't yield the thread. Worker threads stay pinned 30s; orphaned subprocesses accumulate. Effective DoS using legal token-bucket allotment. |
| **Invariant** | `/sign` (and `/resolve`) keystore dispatch MUST run on the spawn_blocking pool, not the tokio worker pool. Subprocess wall-clock MUST be capped under helper's `SIGN_TIMEOUT` and the child killed on timeout. |
| **Status** | **CLOSED** — `keystore::resolve_bytes` is `async fn`; wraps `resolve_bytes_blocking` in `tokio::task::spawn_blocking`. Custom `run_subprocess_with_trim` uses `SUBPROCESS_TIMEOUT = 4500ms` and kills the child on timeout (vs. nono's internal 30s which we bypass). Adversarial test `keystore_call_does_not_pin_worker_threads` pins the invariant. |
| **Closing playbook** | Done. Long-tail recommendation in cycle synthesis: add `clippy::await_holding_lock` + custom blocking-on-tokio lints. |
| **Tracking** | `cloister-2a0faa` (closed). |

### Row 17.7 — Concurrent same-URL keystore reads (CLOSED for coalescing this cycle; TTL-cache FOLLOW-UP)

| | |
|---|---|
| **Adversary capability** | N concurrent `/sign` or `/resolve` against the same URL (any backend: `keychain://`, `apple-password://`, `op://`, `keyring://`). Each request spawns an independent keystore read. macOS `securityd` re-evaluates per-thread authorization on parallel access, causing some callers to hang (real keychain dogfood observed 4 concurrent /resolve hanging indefinitely). For `apple-password://` specifically: FaceID prompt fires per call. Effective DoS via legal traffic volume. |
| **Invariant** | Concurrent requests for the same URL MUST coalesce into one in-flight keystore read (singleflight). All callers share the result, success or failure. |
| **Status** | **FULLY CLOSED.** `keystore::resolve_bytes` uses a `ResolveCache` built on `tokio::sync::watch::channel` + `std::sync::Mutex<HashMap/VecDeque>` that combines (a) singleflight (concurrent same-spec readers all subscribe to the leader's `watch::Receiver`; leader cancellation drops the sender → followers see `Err(_)` and bail with `HelperError::Internal`, no panic) and (b) TTL caching (cache the result for `LEYLINE_SIGN_RESOLVE_TTL_MS` ms, default 60s for `op://` / `apple-password://`, 0s for cheap-read schemes). Cache is FIFO-bounded by `LEYLINE_SIGN_RESOLVE_CACHE_MAX` (default 1024). Pinned by `keystore::tests::resolve_with_coalesces_concurrent_same_spec_to_one_work_call` (AtomicUsize call-count assertion), `resolve_with_leader_cancellation_bails_followers_without_panic`, `resolve_cache_bounded_under_unique_spec_flood`, plus the HTTP-layer `concurrent_resolve_for_same_spec_smoke` + `resolve_ttl_cache_serves_cached_bytes_within_window`. Real-keychain dogfood: 8 concurrent /resolve against one Keychain entry completes in 5.18s (dominated by ONE Touch ID prompt — all 8 callers coalesced + got byte-identical bytes). |
| **Closing playbook** | Done. ADR-0019 amended with the "Subprocess-scheme TTL cache amendment" section documenting the rotation-latency trade-off; PR #2 (`cloister-d95f0d`, `cloister-d9a3c6`) rewrote the cache to close the leader-cancellation panic risk + bound the cache under unique-spec flood. |
| **Tracking** | `cloister-8d4dd7` (CLOSED) + `cloister-d95f0d` + `cloister-d9a3c6` (CLOSED via PR #2 2026-05-13). |

### Row 17.8 — Keychain daemon serialization (CLOSED via opt-in cache)

| | |
|---|---|
| **Adversary capability** | At rate-limit ceiling (1000 sigs/sec per caller × 2 callers = 2000 req/sec), macOS `securityd` IPC becomes the bottleneck (~500-1000 req/sec ceiling per the keyring crate's bench data). The §15.3 per-caller rate-limit holds at the token-bucket layer but is bottlenecked downstream. |
| **Invariant** | Per-caller rate-limit MUST be meaningful, not bottlenecked on a shared resource that re-introduces global serialization. |
| **Status** | **CLOSED (operator-opt-in mitigation).** ADR-0019 amended with §"Subprocess-scheme TTL cache amendment". For `keychain://`/`secret-tool://`/`keyring://` (the schemes that hit `securityd`), the **default** policy remains "re-read every call" (TTL=0) to preserve zero-latency rotation detection. Operators who hit the `securityd` ceiling can set `LEYLINE_SIGN_RESOLVE_TTL_MS=<ms>` to cache reads across all schemes uniformly — this trades rotation latency (≤TTL) for `securityd` throughput. The mechanism is implemented + tested (see §17.7 close); §17.8 is closed in the sense that the mitigation now EXISTS and is configurable, not that the default behavior changed. |
| **Closing playbook** | Done. Operators wanting `securityd` throughput beyond the bench ceiling set the env var explicitly with a documented rotation-latency budget. |
| **Tracking** | `cloister-8d675a` (CLOSED). |

### Row 17.9 — /resolve allow-list iteration before rate-limit (CLOSED this cycle)

| | |
|---|---|
| **Adversary capability** | A 64 KiB URL in `?url=...` triggers `state.resolve_allow.iter().any(|p| q.url.starts_with(p))` — O(N · prefix_len) per probe before the rate-limit check fires. Cost amplification. |
| **Invariant** | Cheap rejects (rate-limit) before expensive checks (allow-list iteration). |
| **Status** | **CLOSED** — `get_resolve` reordered: auth → rate-limit → allow-list → keystore. |
| **Tracking** | `cloister-2a0faa` (closed). |

### Row 17.10 — Wire collapse to 404 across keystore failure shapes (CLOSED this cycle)

| | |
|---|---|
| **Adversary capability** | An attacker probing `keychain://victim-vault-kek-1` vs `keychain://does-not-exist-9999` could distinguish "present-but-locked" (503 `keystore_locked`) from "absent" (404 `not_found`) from "malformed URI" (400 `bad_request`). One bit per probe → full service-name enumeration in linear time. Compounded by nono's `tracing::debug!` leakage of redacted-but-correlatable URIs under `RUST_LOG=debug`. |
| **Invariant** | All keystore-side failures MUST produce the byte-identical 404 body per §9.4. Diagnostic detail goes to tracing, not the wire. nono's `tracing::debug!` lines MUST be filtered to INFO so operator log pipelines don't inherit nono's URI leakage. |
| **Status** | **CLOSED** — `classify_nono_err` collapses `SecretNotFound`, `KeystoreAccess`, `ConfigParse`, and `_` all to `HelperError::NotFound`. `map_nono_err_logged` emits a `warn`-level diagnostic with the outcome label + nono's already-redacted error string before the wire collapse. `host::keystore::tests::classify_nono_err_collapses_to_not_found` + `nono_dispatch_collapses_to_constant_time_404` integration test pin the invariant. `init_tracing` adds `nono::keystore=info` + `nono=info` directives unconditionally (oracle F4). |
| **Closing playbook** | Done. |
| **Tracking** | `cloister-2a0faa` (closed). |

### Row 17.11 — /healthz deep probe missing + unauthenticated platform leak (CLOSED)

| | |
|---|---|
| **Adversary capability** | `/healthz` returns 200 ok=true if the Worker boots, regardless of whether nono can actually reach `op` / `security` / keychain. Decouples liveness signal from user-visible behavior. Separately: `/healthz` is unauthenticated and exposes the `platform` field, narrowing scheme-probe targeting. |
| **Invariant** | `/healthz?deep=1` must exercise the load-bearing keystore path. `/healthz` (liveness) MUST NOT leak OS family to unauthenticated callers. |
| **Status** | **CLOSED** at the commit cloister pins (`cloister-8d933d`). `GET /healthz?deep=1` reads the key `LEYLINE_SIGN_HEALTHZ_PROBE_URL` names as `/resolve` reads one, and answers `ok: false` with a coarse label when that fails; with the variable unset it says `unconfigured`. A helper that runs with tokens leaves `platform`, and which keystore command-line tools it found, out of `/healthz` (`ley-line-open:rs/ll-open/sign/src/host/health.rs`). Tests: `ley-line-open:rs/ll-open/sign/tests/host_adversarial.rs` (`healthz_strips_platform_when_auth_required`, `healthz_deep_probe_returns_ok_for_seeded_url`, `healthz_deep_probe_reports_error_with_coarse_label_when_url_fails`). Original status (preserved for audit trail): "**ACTIVE follow-up bead `cloister-8d933d`.** Cycle synthesis chose not to land deep-probe inline because the design needs a probe-URL convention (must not signal scheme existence to unauthenticated callers) and operator pre-seeding ergonomics." |
| **Closing playbook** | (a) `GET /healthz?deep=1` runs a synthetic resolve against `LEYLINE_SIGN_HEALTHZ_PROBE_URL`; returns `ok=false` + per-scheme status object on failure. (b) Auth-gate `/healthz` (or strip the `platform` field) when `AuthConfig::Required`. |
| **Tracking** | `cloister-8d933d`. |

### Row 17.12 — caller_name is rate-limit key, not access-control principal (DOC-ONLY)

| | |
|---|---|
| **Adversary capability** | An operator misreads the per-caller rate-limit + per-caller sign-allow-list as a per-tenant access-control fabric. Actually the helper has ONE trust root; both `router` and `notme` callers reach the same keystore. The new `keyring://service/account` explicit form makes the namespace fully caller-controlled, increasing the operator-error surface. |
| **Invariant** | Cloister documents that `caller_name` is a rate-limit + allow-list key, NOT a tenant principal. Per-caller URL pinning (17.2) is the access-control axis. |
| **Status** | **CLOSED (doc-only)** — `host/keystore.rs` module preamble + `host/auth.rs` rustdoc + ADR-0019 §"Trust roots and tenancy" all clarify. |
| **Tracking** | `cloister-2a0faa` (closed). |

### Row 17.13 — Supervisor template hygiene for new schemes (DOC-ONLY)

| | |
|---|---|
| **Adversary capability** | An operator with an old `LEYLINE_SIGN_RESOLVE_ALLOW=keychain://...` allow-list migrates `VAULT_KEK_SOURCE` to the explicit `keyring://com.cloister/...` form. The /resolve gate fails-closed (good), but the operator may then add `keyring://` to the allow-list with insufficient specificity and permit unintended URLs. |
| **Invariant** | What tells an operator to set the list says how much of a URL an entry names: all of it, down to the service and account, not the scheme alone. |
| **Status** | **CLOSED (doc-only)**: `GETTING-STARTED.md` §"Vault KEK — never in committed config" writes each scheme with the URL that names one item, and §"The key helper" has the operator name the vault's item whole, since an entry is matched from the start of the URL and one that names a parent reaches every item beneath it. No supervisor template ships to say it (ADR-0019, amended 2026-12-26). |
| **Tracking** | `cloister-2a0faa` (closed). |

### Row 17.14 — A message on the session bus can end the helper's read of a key (OPEN)

| | |
|---|---|
| **Adversary capability** | A program on the operator's D-Bus session bus sends the helper's connection a message whose header holds a field zbus 4 does not know. zbus 4 stops reading there, where the D-Bus specification has it ignore the field (RUSTSEC-2026-0724, fixed in zbus 6.9.0). It ends the connection at any message it finds invalid, and dbus-daemon passes some of those on (RUSTSEC-2026-0740, fixed in zbus 5.19.2 and 6.10.0). |
| **Invariant** | No dependency of the helper has a known vulnerability (`task rs:audit`). |
| **Status** | **OPEN** on Linux, for a key in the Secret Service (`secret-tool://`, `keyring://`). ley-line-open's `host` feature reads one through `keyring` 3, which takes no fixed zbus. The helper opens a connection for each key it reads, so what ends is that read: the helper answers 404, as it does for a key it does not have, and the next read opens another. No key is given to anyone. What else the advisories name does not reach it. The memory that one message can take up is of zbus 5 and 6 and zvariant 5. zvariant 4 panics where a program converts a structure to a type with more fields (RUSTSEC-2026-0741, fixed in zvariant 5.15.2), which the helper's client does nowhere. zbus 4 can stop answering for the objects that a program serves on the bus (RUSTSEC-2026-0752, fixed in zbus 5.19.3 and 6.12.0), and the helper serves none. A program on that bus is one the operator runs, and it can ask the Secret Service itself. A `file://` key, and any key on macOS, is read without D-Bus. |
| **Detection** | The helper logs a read that fails, with the kind of error (`read_via_keyring`, `ley-line-open:rs/ll-open/sign/src/host/keystore.rs`). |
| **Closing playbook** | ley-line-open reads the Secret Service through a release that takes zbus 6.12.0 or later (`secret-service` 6 does), and cloister's pin moves to it. `cargo deny` then refuses each of the four exceptions, which `rs/.cargo/audit.toml` and `rs/deny.toml` both write, until it is removed. |
| **Tracking** | `ley-line-open-275db8`. |

### Vectors checked and cleared (audit trail — 2026-05-13 nono swap cycle)

Combined from all six specialists' clear lists. The next reviewer can skip these:

- kid + pubkey determinism through nono — preserved.
- 64-bit kid collision birthday cost — unchanged.
- macOS Keychain prompt blocking — preserved (same `keyring` crate semantics underneath nono).
- `file://` path-traversal + symlink + perm checks — unchanged (cloister keeps its own reader, not routed through nono).
- `trim_trailing_newlines` golden-vector parity with `kek-helper.mjs` — preserved.
- nono module-init side effects — none.
- Argument injection on `op` / `security` shell-out — cleared (we use `args([...])`, no shell; `FORBIDDEN_URI_CHARS` rejects metacharacters; `op read --` ends option parsing).
- wasm32 verifier byte-identity — preserved (sha256 `653eae67e682cb816649c2308d2b4c7819354d710c65e304b3b0d10fe5d120f0`, 305945 bytes).
- Bundle-side service-binding to helper — none present in `cluster.capnp`/`config.capnp`.
- Subprocess output as replay surface — confirmed clean (op + security return trimmed bare secret; nono parses the same way; we kill on timeout so no half-written state).
- Helper restart kid stability — preserved (stateless helper, keystore is source of truth).
- Wire protocol / nonces / leases / epochs / receipt chains — untouched by the swap.
- Per-caller rate-limit independence at token-bucket layer — preserved.
- `/resolve` allow-list applies to all six schemes (not just the original three) — preserved.

**Related:**
- ADR-0020 — adversarial-team charter
- `docs/security/adversarial-cycles/2026-05-13-nono-swap.md` — full cycle report
- `docs/adr/0019-sign-only-helper-protocol.md` — §"Implementation pins" updated for the supply-chain expansion
- Beads: `cloister-2a0faa` (this swap) + `cloister-1f249f` (rotation parent) + follow-ups listed in §17.7 / §17.8 / §17.11

## 18. Credential-isolation production-readiness (2026-05-18 cycle)

Cycle report: `docs/security/adversarial-cycles/2026-05-18.md`.

Four specialists ran in parallel against `main` @ `ae917f2` against
the just-shipped DO saga (PRs #40–#42 + #44 + #47). 31 findings;
synthesis identified three load-bearing cross-cuts (X-1, X-2, X-3)
that broke / eroded three of cred-iso/v1's five master claims (#3
audit-by-receipt FALSE; #4 constant-time-404 eroded; #5 per-bundle
isolation held only by accident of single-bundle deploy).

**All three cross-cuts shipped in this cycle's follow-up PRs:**
PR #50 + #51 + #52 + #53 + #54 + #55 + #56.

### Row 18.1 — X-1: forward path emits zero receipts/metrics/logs (CLOSED this cycle)

**Pre-fix:** `VaultProxyRoute.handle`'s forward branch returned vault
DO's Response verbatim, bypassing the only `ProxyCallReceipt` emit
site. `runtime.ts` also instantiated the route with NO emitters at
all, so even the resolve+inject path was silent. Six emit obligations
collapsed onto a single bypassed return statement.

**Master-claim impact:** #3 ("audit by receipt") was FALSE in
production. Disclosure endpoint returned empty receipt sets for every
peer for every outcome — silence ceased to be evidence, became the
default.

**Closed by:** PR #52 `forwardWithReceipt` shim mirrors
`proxyWithReceipt`'s start-clock + capture-sizes + emit-in-finally
shape. `runtime.ts` wires `consoleReceiptEmitter` + `consoleMetricEmitter`
defaults. PR #53 fails closed on missing `env.VAULT_STORE` binding
(Obs O-OBS-3). PR #54 structured catch-log on RPC throw (Obs O-OBS-4).

**Closed source findings:** Obs O-OBS-1, O-OBS-2, O-OBS-3, O-OBS-4;
Oracle O7; DoS F1 (signal portion only — per-peer denial counter
remains a follow-up design-pass at `cloister-6e6bfb`).

**Conformance test:** `test/routes/vault-proxy.test.ts` § "forwardWithReceipt"
+ § "consoleReceiptEmitter / consoleMetricEmitter" (10 tests).
`test/manifest/vaulted-upstream.test.ts` holds that the runtime gives the
route its emitters (`uses the service for its tools and each of their callers, and gives no caller the service`).
`test/routes/vault-proxy-route.test.ts` "fails CLOSED" + bundleIdName
defaults tests. `test/routes/vault-do-credential-store.test.ts`
structured catch-log tests.

**Superseded 2026-12-21:** the forward path records its receipts through
`proxiedResponse` (`src/routes/vault-proxy.ts`), from what happened to the
call (`VaultOutcome`): one for each call that reached for the upstream, and
none for a refusal, as credential-isolation/v1 orders them (ADR-0082, amended
2026-12-21; row W.10). Held by `test/routes/vault-proxy.test.ts`
§ "proxiedResponse" and `test/routes/vault-upstream-answer.test.ts`.

### Row 18.2 — X-2: error shapes silently encode substrate (CLOSED this cycle)

**Pre-fix:** Three different body shapes + four different status
codes + zero shared header policy across 7 error-emission sites
fractured the constant-time-404 contract. Encoded three secrets onto
the wire: substrate identity (Oracle O1), service-registry
membership (Oracle O4), vault-binding state (Oracle O2 — undocumented
503 `vault_unavailable` shape).

**Master-claim impact:** #4 ("§9.4.b constant-time 404") eroded.
Caching intermediary could amortize any of the three oracles across
millions of probes for zero attacker cost (zero error sites set
`Cache-Control: no-store` despite spec MUST).

**Closed by:** PR #50 `Cache-Control: no-store` + `X-Content-Type-Options:
nosniff` on every error site via shared `errorResponse()` helper.
PR #51 wire-shape collapse at route boundary via `collapseWireShape`:
401/403/404/429 → `CONSTANT_TIME_ERROR_BODY` (Shape R); 502/503 →
`SHAPE_U_ERROR_BODY` (Shape U). Vault DO still emits structured
shapes internally for direct callers; the route boundary rewraps.

**Closed source findings:** Oracle O1, O2, O4, O5; Bundle F2, F5; DoS F4.

**Conformance test:** `test/routes/vault-proxy.test.ts`
§ "errorResponse — required headers" (7 tests) + § "collapseWireShape"
(10 tests). `leyline-schema-spec/credential-isolation/v1/wire/error-responses.md`
rewritten as "Two canonical wire shapes" + "Internal shapes" sections.

**Superseded 2026-12-21:** the collapse is `wireResponse`'s
(`src/routes/vault-proxy.ts`), by what happened to the call: the vault's
and the route's own refusals take the constant shape of their class, and an
upstream's answer keeps its own status and body but for its 502 and 503
(ADR-0082, amended 2026-12-21; row W.10). Held by
`test/routes/vault-proxy.test.ts` § "wireResponse" and
`test/routes/vault-proxy-route.test.ts` § "the route's own refusals".

### Row 18.3 — X-3: bundleIdName hardcoded defeats per-bundle isolation (CLOSED this cycle)

**Pre-fix:** Literal `bundleIdName: "router"` in `VaultProxyRoute`
(`vault-proxy-route.ts:130`). Any second `vaultProxy` route declared
in the manifest collapsed to the same vault DO instance, defeating
ADR-0021's binding-layer isolation seam AND inheriting the shared
MAX_INFLIGHT cap.

**Master-claim impact:** #5 ("per-bundle isolation via `idFromName`")
held only by accident of single-bundle deploy. Severity escalated to
P1 the moment a second cluster-tier bundle declares a `vaultProxy`
route (e.g. notme-as-bundle per cloister-db99cd).

**Closed by:** PR #55 schema bump — new `VaultProxySpec` struct;
`vaultProxy @11 :Void` → `vaultProxy @11 :VaultProxySpec` with
`bundleIdName @0 :Text` field. `runtime.ts` reads + threads through
to route deps. Empty / unset defaults to `DEFAULT_BUNDLE_ID_NAME =
"router"` for back-compat. PR #56 per-peer sharded inflight cap
(DoS F2) — even within a single bundle, one slow-upstream peer can
no longer deny others.

**Closed source findings:** Bundle F4; DoS F2, F6; Obs O-OBS-7;
Oracle O8.

**Conformance test:** `test/routes/vault-proxy-route.test.ts`
manifest-supplied / empty / omitted bundleIdName paths.
`test/vault-store.test.ts` § "per-peer inflight isolation" (2 tests).

### Cycle close-out

**Master claims status post-cycle:**
- #1 (plaintext never crosses response boundary) — preserved ✓
- #2 (identity-scoped access via allowedSubs) — preserved ✓
- #3 (audit by receipt) — **restored** via X-1 ✓
- #4 (§9.4.b constant-time 404) — **restored** via X-2 ✓
- #5 (per-bundle isolation via idFromName) — **restored at the schema layer** via X-3 (operational when notme-as-bundle ships) ✓

**Remaining open as follow-up:**
- DoS F1 per-peer denial counter — design-pass (`cloister-6e6bfb`
  parent tracker stays open until the storage decision lands)
- DoS F5 lease-verify cache — design-pass (`cloister-6f4284`)

Bundle F1 (manifest `defaultAllowedSubs` gate dead on forward path) —
`cloister-6ed9ae` shipped via commit `3093044` / PR #58. The gate now
fires at the route boundary (`src/routes/vault-proxy-route.ts:229-244`)
for BOTH the resolve+inject branch AND the forward branch.

**Related:**
- Cycle report: `docs/security/adversarial-cycles/2026-05-18.md`
- ADR-0020 — adversarial-team charter
- ADRs touched: ADR-0013 (slice-grant), ADR-0021 (per-bundle vault DO),
  ADR-0024 (cred-iso capability)
- Beads (closed this cycle): `cloister-6eba0a`, `cloister-6e888b`,
  `cloister-6f06cc`, `cloister-6f21dc`, `cloister-6ed9ae` (Bundle F1
  forward-path gate)
- Beads (open follow-ups): `cloister-6e6bfb` (X-1 tracker — DoS F1
  counter), `cloister-6f4284` (DoS F5 lease-verify cache design-pass)

## 19. Dev-mode boundary (ADR-0042 — `task harness:dev`)

The turnkey local run relaxes **where the trust anchors come from**, never the
per-request verification. All relaxations are gated by a single
`CLOISTER_MODE=dev` flag and are structurally barred from production by
`lint:no-dev-mode` (fails the strict gate if any committed config enables a dev
seam).

| Seam | What dev relaxes | Why local-only-safe | Prod path |
|---|---|---|---|
| `devCaBundle` | Static CA bundle from `DEV_CA_MASTER` instead of the notme fetch; bundle-signature verify skipped | The dev master is provided locally by the operator — there is no fetch to MITM and no signature to forge. `verifyAndUpsertLease` still runs the **full** cert-chain + Ed25519 request-sig + scope + replay against `keys[active]`. | `notmeBundleFetcher` + signature verify |
| A service's credential (amended 2026-12-31) | In custody the run gives the provider's key as the binding its harness's service names, in the run's own file, and in audit it leaves that binding empty. Another service's is what the checkout's `.env.local` gives | It is the binding a deployment gives, read by the same code; what differs is that a file holds it, which the operator alone reads. The run's own goes with the run. Another service's is sent for a backend that names the service or a peer the declaration admits (R.25). | The deployment's secret of the same name (ADR-0058, §11 W.18) |
| `applyDevRun` (amended 2026-12-31) | The service named by `DEV_RUN_SERVICE` admits `DEV_RUN_PEER` beside the callers it declares, and passes its calls through where `DEV_RUN_MODE` is `audit` | It opens the one service the run's harness uses, for the **run's identity only**; the per-request lease still binds that identity cryptographically. | Committed manifest `defaultAllowedSubs` |
| `devAuthority` (amended 2026-12-23) | The run's certificates come from an authority the run makes, not notme's `SigningAuthority` (§4) | The master is made for the run with a private half Web Crypto cannot export, held by the run's process alone, and trusted by that run's gateway alone, through `DEV_CA_MASTER`. Each certificate is valid from its issue for the gateway's declared maximum, and the lease pipeline verifies it in full. §11 group R. | A program the shim runs that asks notme (`HARNESS_SHIM_CERTIFICATE_COMMAND`, `cloister-c3c7b9`) |
| `serveReceiptSigner` (amended 2026-12-23) | The run's gateway's receipts are signed by the run's authority, through a signer the run serves, not by notme's `ReceiptSigner` | It listens on the host's loopback address, which a confined harness does not dial, and answers the one caller that holds the run's token, which the run writes in the file only the operator reads. It signs a commitment and nothing else, after notme's checks, and a gateway given it in dev mode asks no other signer. §11 group R. | `NOTME_RECEIPTS` (notme's `ReceiptSigner`) |
| `publication` (amended 2026-12-24) | The run's gateway publishes the run's authority as its actor, and its one epoch, in its discovery index and CA bundle, not the declared actor and the epochs TrustStore records | The run's authority signs every receipt of the run, and a peer checks one against what the gateway publishes (RECEIPTS.md §2.2.1 steps 6-8). The values are the run's own, in its own file, and dev mode's, which `lint:no-dev-mode` holds out of every configuration this repository ships. The run writes nothing to TrustStore, whose rows outlive it. §11 R.18. | The declared actor (`[gateway.actor]`, or `INTERLACE_ACTOR_FP`) and TrustStore's epochs (ADR-0007, amended 2026-12-24) |

**Non-weakening invariant.** This is the same discipline as ADR-0007's rejection
of `INTERLACE_DEV_BYPASS`: **no per-request bypass exists.** Dev mode changes the
*source* of the cert, bundle, and credential (local, ephemeral, gitignored) at
deployment-binding granularity. A dev-mode request that passes exercised the
real cert-chain + signature + scope + replay pipeline — a dev *pass* is a real
gate pass, not a skip. Dev key material is made per run and never committed:
the run's master is held in its memory and written nowhere, and each
certificate, with the seed of its key, is made when the shim asks for one and
reaches the shim alone (amended 2026-12-23). `lint:no-dev-mode` guarantees no
committed config can turn a production deployment into a dev one.

**The trees a run is served from lie outside the agent's grants (amended
2026-12-21).** The dev material above is written into the tree `wrangler dev`
serves the gateway from *(since 2026-12-22, outside it: below)*, beside `.env.local` (the vault's key), `.wrangler/`
(the sealed credentials) and the source wrangler reloads when it changes; each
companion Worker's directory holds its own. Confinement is what keeps them from
the agent, so no grant of a confined run is one of those trees, lies inside one
or holds one, whether a command names the grant or every run is given it.
Grants are compared as the kernel resolves them, every link followed and each
directory known by its device and inode, so a link to a tree is the tree. A
root a command names that reaches one is refused as the command's error; any
other grant that reaches one refuses the run before it mints. The agent's
scratch directory is the run's own, beneath the system's temporary directory,
and is removed once the agent has ended, without following a link inside it.
What a path lies beneath is read along its own ancestors, so a tree mounted a
second time beneath a grant is not seen there.

**What a confined run's identity commits to is what its sandbox applies
(amended 2026-12-22).** A run's dev identity commits to a confinement/v1
document (§8), and the sandbox checks the commitment before it confines. The
document is the policy: the sandbox compiles it into the kernel's rules
itself, as LLO's runtime compiles one, and is given no other list of grants,
so the document it checked is the one it applies. The document states every
grant the run is given, by the path the kernel resolves (the sandbox refuses
a path written any other way), a directory with a trailing slash and a file
without, read-only or read-write, and the one loopback port the agent may
dial and may not bind, the shim's (`connectLocal`). A dimension the sandbox
does not apply (`allowHosts` §3, `port` §4, `credentialSource` §5,
`unixSocket` §6), or a second loopback port, refuses the run. A run mints its identity once its document is built, so the digest
names that run's own directories, its scratch directory among them; a run
with `--no-sandbox` confines nothing, and its identity commits to no
document. No grant holds or lies inside the operator's credential directories
(`~/.ssh`, `~/.aws`, `~/.config/gcloud`), each held as the trees a run is
served from are: nono builds its rules from grants alone, its deny lists
being its command line's, so a grant is refused rather than narrowed.

**A confined harness's environment is what its policy names, and the harness
holds no capability (amended 2026-12-22).** The sandbox starts the harness
from an empty environment and gives it the variables the policy keeps from
the operator's, by name, and the values the run sets: what sudo's `env_reset`
keeps, the subscription token in audit, the shim's address and the scratch
directory (ADR-0064, amended 2026-12-22). A variable the target reads a
credential from, and the one that moves its state, is never among them, and a
declaration that would give one is refused where it is read. On Linux the
sandbox empties the harness's capability sets and sets `no_new_privs` before
it execs it: a run grants `/proc` read-only, where Landlock keeps a confined
process from the environment of each process outside its domain, the run's
own among them, and lets one through that holds `CAP_SYS_ADMIN` or
`CAP_PERFMON` (measured on Linux 6.18). Open: whether Seatbelt keeps a
confined process on macOS from another process's environment.

**What a run gives the gateway is the run's own, and is bound as written
(amended 2026-12-22).** The dev material (dev mode, the dev CA's master, the
peer the cert names, and in custody the provider's key, as the binding its
service names) is
written in a file readable by the operator alone, in a directory of the
run's own beneath cloister's state directory, outside every tree the run is
served from, and removed with the directory when the run ends or its setup
fails. No grant of a confined run reaches the directory runs keep it in, as
none reaches those trees, and a `--repo` that holds it is refused. Every
launch names the files `wrangler dev` binds, `.env.local` and then the run's
own, with wrangler's settings that it bind those alone and no variable of its
process, so which values the gateway binds does not turn on which files
exist; a `.dev.vars` in the checkout, which a `wrangler dev` started by hand
binds instead, refuses the launch and the gate. The run writes every dev-mode
name the gateway reads and each binding a service names for its credential,
an unused one empty, so `.env.local` sets none of
them for a run, and writes each value as wrangler's reader reads it back,
refusing before the mint, by the variable's name alone, one it would read as
another. wrangler loads each file it is named into its own environment, which
it starts workerd with.

**Each process a run starts on the host is given the environment the run
states for it (amended 2026-12-23).** The shim is given its settings alone,
and `cloister-harness` the variables its policy keeps, as the operator's
environment holds them, which are the only variables each reads. Each
`wrangler dev`, the gateway's and each companion's, is given what every
harness keeps, wrangler's configuration directory, the certificate variables
workerd reads when the operator sets them, a temporary directory and a dev
registry in the run's own directory, and settings for no usage metrics, no
error report, no `cf` fetch, no banner and no log file; the gateway's is also
given the settings that it bind the files the run names. No other variable of
the operator's environment reaches a run's process, or the workerd Miniflare
starts with wrangler's: a credential the operator exported reaches none but
the subscription token audit gives the harness (ADR-0064). Each `wrangler dev`
is the one installed for its directory, run by its bin with the Node that runs
cloister, so no package manager runs between them; a companion directory with
none is reported `[not connected]` and not started.

**Each wrangler a run starts reads the config it is named (amended
2026-12-24).** Named none, wrangler reads a config from the directory it runs
in or from one above it, and follows a redirect file a build leaves there. A
run names the gateway's wrangler the checkout's `wrangler.toml`, and each
companion's the config its directory holds, so each serves the Worker the run
starts it for; it starts no companion whose directory holds none.

**A run's gateway signs its receipts with the run's authority (amended
2026-12-23).** A receipt is signed with the master of the authority the
gateway trusts (RECEIPTS.md §2.1), which in a run is the run's. The run
serves a signer on the host's loopback address, which answers the run's
gateway by a token made for the run and written in the run's own file, and
in dev mode the gateway the run gives it to asks it by notme's contract,
read over HTTP. The signer signs a commitment and nothing else, so a holder
of the token can have the master sign what the gateway would, and no
certificate. That gateway asks no other signer: a receipt another key
signed would name another authority than the one whose certificates it
admits.

**A run's gateway publishes the run's authority (amended 2026-12-24).** A
peer checks a receipt against the actor the gateway's discovery index names
and the key its CA bundle gives the receipt's epoch (RECEIPTS.md §2.2.1 steps
6-8). In a run those are the run's authority: its master's fingerprint and
key, and one epoch, issued when the run made it and never retired, read from
the run's variables as the lease gate reads its trust from them. The run
reads and writes none of TrustStore's epochs, which outlive it in the
checkout, and the gateway holds the facts of the run's signer to the
authority it publishes: a signer that names another actor or epoch signs
nothing. A run whose variables name no authority publishes nothing, each
publishing route answering 503 and logging the setting by its name. The
disclosure page's header names the key the gate verifies a lease's
certificate chain under (`certificateAuthorityKey`), the dev master in dev
mode, and the identity bridge, whose key is the token signer's, is unchanged:
the run's authority signs no token.

**Related:** ADR-0042; `lint/no-dev-mode.mjs`; `cli/lib/harness/run-filesystem.mjs`
(`cli/test/harness/checkout-roots.test.mjs`, `cli/test/harness/run-scratch.test.mjs`);
`confinementManifest` (`cli/lib/harness/launch.mjs`) and `capabilities_from_manifest`
(`tools/harness-sandbox/src/main.rs`), held by `cli/test/harness/confinement-shape.test.mjs`
and the crate's own tests; `environmentNames` (`cli/lib/harness/environment.mjs`,
`cli/test/harness/environment.test.mjs`), and `harness_environment` and
`drop_capabilities` (`tools/harness-sandbox/src/main.rs`), held by
the binary's own tests, which CI runs unprivileged (`test:harness-binary`,
`tools/harness-sandbox/Taskfile.yml`) and as root (`test:harness-binary:root`); `test/routes/vault-proxy-dev-mode.test.ts`;
`cli/lib/dev/wrangler-env-files.mjs` (`cli/test/dev/wrangler-env-files.test.mjs`,
`cli/test/harness/run-variables.test.mjs`); `devAuthority`
(`cli/lib/harness/dev-authority.mjs`; `cli/test/harness/dev-authority.test.mjs`,
`test/wire/run-certificate.test.ts`), `serveCertificates`
(`cli/lib/harness/launch.mjs`; `cli/test/harness/shim-certificates.test.mjs`) and
the shim's certificate source (`src/harness-shim/certificate-source.ts`;
`lint/test/harness-shim-cert-source.test.mjs`,
`lint/test/harness-shim-lifeline.test.mjs`); `shimEnvironment` (`cli/lib/harness/launch.mjs`),
`keptVariables` and `wranglerEnvironment` (`cli/lib/harness/environment.mjs`;
`cli/test/harness/environment.test.mjs`, `cli/test/harness/run-ends.test.mjs`,
`cli/test/harness/run-wrangler.test.mjs`) and `wranglerBin`
(`cli/lib/dev/wrangler-bin.mjs`; `cli/test/dev/wrangler-bin.test.mjs`);
`serveReceiptSigner` (`cli/lib/harness/receipt-signer.mjs`;
`cli/test/harness/receipt-signer.test.mjs`), the authority's `signReceipt`
(`cli/test/harness/dev-authority.test.mjs`), and `runReceiptSigner`
(`src/routes/receipt-emitter.ts`; `test/routes/receipt-emitter.test.ts`) with
`httpReceiptSigner` (`src/wire/receipt-delegated-signer.ts`;
`test/wire/receipt-delegated-signer.test.ts`); `runAuthority`
(`src/routes/receipt-emitter.ts`) and `publication`
(`src/routes/published-actor.ts`; `test/routes/well-known.test.ts`,
`test/routes/ca-bundle.test.ts`), and `devCa` and `certificateAuthorityKey`
(`src/storage/ca-bundle-source.ts`; `test/storage/ca-bundle-source.test.ts`,
`test/routes/disclosure.test.ts`). Open: a
certificate program that asks notme (`cloister-c3c7b9`); prod
credential-ingestion surface (own ADR).

## 20. Bundle→vault identity: DPoP-token verify (ADR-0047)

The open question in §18's lineage: the vault DO takes a positional `subjectFp`
and **trusts what's passed** (`src/vault-store.ts`, whose one caller today is
the gateway). ADR-0047 answers it for the first tool-bundle: the vault
**verifies a scoped notme DPoP access token** and derives `subjectFp` from the
*verified* `sub`, never a passed argument. Structural isolation (per-bundle DO,
ADR-0021) stays the primary gate; this is the per-call cryptographic layer. The
decision is built and tested (`authenticateBundleRequest`,
`src/routes/bundle-auth.ts`), and nothing calls it yet: what would, the vault's
entry point for a bundle, notme's keys fetched by their `kid`, and the ledger of
the proofs it has seen, is `cloister-2b98c0`. The token is a standard `at+jwt` EdDSA
JWT (`{sub, iss, aud, iat, nbf, exp, jti, scope, cnf.jkt}`), Ed25519-signed by
notme, DPoP-bound via `cnf.jkt`, revocable (notme `RevocationAuthority`).

The verify **is** the seam. Every failure mode is fail-closed:

| # | Attack | Defense | Test |
|---|---|---|---|
| 20.1 | Forged token (attacker self-signs) | Verify the signature as Ed25519 under notme's JWK for the token's `kid`, whatever `alg` the header names; reject an unknown `kid`, and a `typ` that is not at+jwt | `test/routes/bundle-dpop-auth.test.ts` (`a token another key signed denies, though it says all a valid one does (§20.1)`, `a token's signature is checked as notme's Ed25519, whatever algorithm its header names (§20.1)`, `wrong token typ denies (cross-token-type confusion)`, `missing kid denies (revocation must not no-op on undefined)`, `header kid != the kid that resolved notmePub denies (cloister-9fbec8 revocation binding)` and `malformed kid shape denies (ADR-012 R4 — not a jkt / full hash / case-variant)`) |
| 20.2 | Replay of a captured token | DPoP proof-of-possession: the presented proof MUST be signed by the key whose thumbprint == `cnf.jkt`; bind proof to method+URI (`htm`/`htu`) + `jti`/nonce in a seen-ledger (mirror lease-middleware replay), short window | `test/routes/bundle-dpop-auth.test.ts` (`a proof that names the token's key and is signed by another denies (§20.2 proof-of-possession)`, `proof key not bound to the token's cnf.jkt denies (§20.2 proof-of-possession)`, `htu mismatch denies (RFC 9449 request binding)`, `keeps HTTP method tokens case-sensitive`, `requires ath bound to the exact compact access-token bytes`, `rejects a proof whose ath was computed from another valid token`, `rejects proof iat outside the fixed 60-second freshness window`, `replayed proof jti denies`, `atomically records a fresh proof and rejects concurrent reuse` and `does not record a proof jti until stateless validation succeeds`). **OPEN**: the vault keeps no ledger of proofs yet (`cloister-2b98c0`) |
| 20.3 | Audience confusion (token for another RS presented to vault) | Re-check `aud` == the vault audience at verify time (notme also allowlists at mint) | `test/routes/bundle-dpop-auth.test.ts` (`audience mismatch denies (confused-deputy defense)` and `multi-audience token denies even when it CONTAINS the expected aud`) |
| 20.4 | Scope over-grant (token scope broader than the call) | Each scope the token carries is read by the lease scope grammar, and one covers the need `vault:proxy:<service>` component by component (`scopeGrants`, interlace-spec 0.2.0-draft SCOPES.md §3, §5); one the grammar does not read grants nothing | `test/routes/bundle-dpop-auth.test.ts` (`insufficient scope denies`, `wildcard '*' admin scope on a bundle token denies (specific guard, not generic scope-miss)`, `scopeGrants: a granted scope covers the need by the lease scope grammar, component by component` and `grantedScopes reads each scope-token by the grammar and leaves out another vocabulary's`) |
| 20.5 | Expired / not-yet-valid | `exp` / `nbf` checked against the clock with a skew bound | `test/routes/bundle-dpop-auth.test.ts` (`expired token denies`, `nbf in the future denies (not-yet-valid)`, `nbf inside the clock-skew window is ACCEPTED (60s tolerance restored)` and `nbf beyond the tolerance window still denies`) |
| 20.6 | notme CA-key rotation / stale JWK | Fetch JWK by `kid` (cache w/ TTL); a token signed by a retired `kid` fails, a rotated key is refetched | A key is taken for the `kid` it was fetched by: `test/routes/bundle-dpop-auth.test.ts` (`header kid != the kid that resolved notmePub denies (cloister-9fbec8 revocation binding)`). **OPEN**: nothing fetches one yet (`cloister-2b98c0`) |
| 20.7 | Revoked token | Check notme `RevocationAuthority` (epoch/keyId/seqno) — reject `epoch_mismatch` / `unknown_key` / `rollback_attack` | `test/routes/bundle-dpop-auth.test.ts` (`revoked signing key denies`). **OPEN**: nothing asks notme whether a key is revoked yet (`cloister-2b98c0`) |
| 20.8 | JWKS unavailable (fail-open risk) | On JWK-fetch failure, **deny** (fail-closed); never fall back to the trusted-positional path | **OPEN**: nothing fetches a key yet, so no fetch can fail (`cloister-2b98c0`) |
| 20.9 | **Mode-selection bypass** — a bundle omits the token to land on the router's trusted-positional path | The bundle-facing entrypoint is **token-or-deny by topology** (which caller/binding reaches which code path), NEVER by token presence/absence in request content. A bundle-reachable path has **no** branch that trusts a positional `subjectFp`. | `test/routes/bundle-dpop-auth.test.ts` (`§20.9 — no token denies (token-or-deny, no positional fallthrough)` and `no dpop proof denies`). **OPEN**: the vault has no entry point for a bundle yet (`cloister-2b98c0`) |
| 20.10 | **Cross-bundle token substitution** — bundle A's valid token presented to a mis-shared DO | The DO pins its **expected `sub`** at construction (from `idFromName`/manifest); verify asserts `token.sub == expectedSub`, fail-closed on mismatch. This makes the per-bundle-DO layer (ADR-0021) and the token layer *cross-check* rather than silently mask a manifest misconfig. | `test/routes/bundle-dpop-auth.test.ts` (`§20.10 — token.sub != expectedSub denies (cross-bundle substitution)`). **OPEN**: no vault pins the `sub` it expects yet (`cloister-2b98c0`) |

**Fail-closed invariant.** Same discipline as §19 and ADR-0007's rejection of
`INTERLACE_DEV_BYPASS`: **no per-request bypass exists.** A vault call from a
bundle either presents a token that passes the *full* verify (sig + `aud` +
`scope` + `exp`/`nbf` + DPoP proof + revocation) — from which `subjectFp` is
derived — or it is denied. The router-threaded `subjectFp` path is unchanged and
stays gated by the existing lease pipeline; the DPoP path is deployment-binding-
gated (off until a bundle presents a token), never a per-request fallback.

**Composition + deferred-increment criteria (math-friend review 2026-07-14).**

- **Scope/tenant grammar (20.4).** Reconciled 2026-12-23: a token's scopes are
  read by the lease scope grammar (interlace-spec 0.2.0-draft SCOPES.md), in
  which a vault scope has two components, so `vault:proxy:openai:admin` is no
  scope and grants nothing, and `vault:proxy:*` covers the need of every service
  and nothing else. A tenant enters the grammar as a kind, or a component, that a
  revision of SCOPES.md names with its arity (§10), never as a segment a prefix
  match reads. `"*"` is still rejected on bundle tokens (finding #7; tested).
- **DPoP proof (20.2) is a conjunction, not a disjunction.** The proof step MUST
  (a) recompute the RFC 7638 SHA-256 thumbprint of the JWK in the proof header and
  check `== cnf.jkt`, **and** (b) verify the proof signature with that same JWK.
  Either alone is a proof-key-substitution bypass. Pin the thumbprint alg; normalize
  `htu` (RFC 9449); the `jti` ledger is per-DO, memory-bounded, TTL ≥ `exp + skew`.
- **96-bit `subjectFp` (finding #9).** `sha256(sub)[:12]` is adequate **only because**
  `sub` is notme-authority-assigned, not self-asserted — the attack needs a 2⁹⁶
  second-preimage **and** notme to issue the colliding `sub`. If bundle identities
  ever become self-asserted, the bound drops to 2⁴⁸ and 96 bits is weak.
- **`aud` coarseness (finding #3).** `aud` names "a cloister vault," not a specific
  DO/bundle, so a token is portable across vaults sharing the audience — contained
  today only by DO reachability + `subject_fp`-partitioned storage. Treat
  `subject_fp`-partitioned storage as **load-bearing authorization**, not "layered
  protection"; consider a per-vault/cluster `aud`.

**Related:** ADR-0047; ADR-0021 (structural isolation); notme
`worker/src/auth/token.ts` (`verifyAccessToken` — cloister reimplements the
`at+jwt` EdDSA verify with its existing Ed25519 / base64url primitives; factoring
notme's verify into a shared package is a future DRY step); `cloister-2b98c0`.

## 21. Content-origin ingress (ADR-0065 phase 2)

ADR-0065 gave cloister a vocabulary for the trust of **data**, having previously
had one only for the trust of **executors**. Phase 1 recorded caller-declared
origins on `peer_attestations`. Phase 2 is the ingress seam: what cloister
writes of content **it fetched itself**, the endpoint it asked being the only
origin it can stand behind. Per CLAUDE.md, the model is extended before the seam
ships.

### What cloister may vouch for, exactly

`upstreamOrigins(endpoint)` writes two origins of what an upstream answers. The
first asserts one thing: *cloister asks this endpoint, and the endpoint was
named by an operator-declared binding rather than by the caller.*
The URL comes from `env[urlBinding]` / `serviceBinding`, names the operator's
declaration gives (`gateway/gateway.json`) and no tool argument reaches, so a
caller cannot steer it. A backend that names a vault service is asked at the
base that service declares, which is as far from a caller's reach (W.21).
`lint:binding-parity` holds each name the declaration gives on each deployment
path that binds it, as the kind it is read as: a backend's `urlBinding` on
Cloudflare, and its `serviceBinding` on workerd. It refuses a name that reaches
the reader from anywhere but the declaration (ADR-0090 §8, amended 2026-12-09).
A name no path binds resolves to no endpoint, and the backend refuses the call;
it never dials one the caller chose.

It asserts nothing about the bytes that came back. The second origin says so:
they may derive from sources the set does not name, and nobody vouches for
those (`interlace:unnamed-origin`; ADR-0065, amended 2026-12-26).

### 21.0 The category error this seam invites (and phase 1 already made once)

Phase 1 shipped with the SUBMITTER in the content-origin set, which made
`declares nothing → origin-attested` while `declares an untrusted source →
origin-asserted`. Silence outranked honesty (`cloister-16f81c`, fixed in
`f1ea09d`). The identical error is available here, one level up:

> "cloister dialled endpoint E" is a fact about the **channel**. If E is itself
> a proxy — mache serving a file it read, an MCP server relaying a web fetch —
> then E's content has origins of its own, and cloister vouching for the channel
> does not vouch for them.

So `origin-attested` means **an authority the reader trusts vouches for every
source, and the set names them all**, not "the content is trustworthy." Where an
upstream does not propagate its own origins, cloister's set is *incomplete*, not
*wrong* — and incompleteness must present as `origin-asserted`/`origin-unknown`,
never as attestation of the missing part. So the set holds an origin nobody
vouches for in place of the ones it cannot name, and one with no origin at all
derives `origin-unknown`.

| # | Attack | Defense | Test |
|---|---|---|---|
| 21.1 | **Channel-as-content laundering** — attacker gets content in through a declared upstream, and the endpoint's origin reads as provenance for bytes cloister never saw the source of | The set of what an upstream answers holds the ENDPOINT, never a source the endpoint relayed, and beside it `interlace:unnamed-origin`, which nobody vouches for (`upstreamOrigins`, `src/wire/origin.ts`). So the set, and every union with it, derives `origin-asserted`, whichever authorities its reader trusts. One module writes every origin entry, so no stage writes the endpoint alone. A peer that names that origin among the sources it declares says the same of them, and nobody vouches for it there either | What the set holds and derives: `test/wire/origin.test.ts` (`holds the endpoint, which cloister vouches for, and an origin nobody vouches for`, `derives origin-asserted, whichever authorities its reader trusts` and `keeps a set united with it from origin-attested, whatever else that set names`). A peer's own list: the same file (`a peer that says its sources are not all named has nobody vouch for the rest`). What a proxy states of its upstream: `test/manifest/mcp-proxy-dynamic.test.ts` (`are the binding a call goes through, else the URL it goes to, and with either an origin nobody vouches for`). What the receipt commits to: `test/spec/interlace-receipts.test.ts` (`the receipt for a proxied call commits to the endpoint asked and to an origin nobody vouches for`). The one writer: `task lint:origin-derivation` |
| 21.2 | **Caller-steered ingress** — caller induces cloister to dial an attacker host so the fetch is cloister-vouched | URL comes from an operator-declared binding, never from tool args. `lint:binding-parity` holds the declared name on each path that binds it (see "What cloister may vouch for, exactly"); an unbound name refuses the call rather than dialling anything | `test/manifest/mcp-proxy-dynamic.test.ts` (`a call whose arguments name another place goes to the upstream the declaration names, by its URL or its binding` and `a call to an upstream whose declared names nothing binds is refused by those names, and asks nothing`) and `task lint:binding-parity` |
| 21.3 | **Origin-set as a read-oracle** — source URIs in an attestation reveal what an agent read, on the surface where peer existence was already an oracle (§9) | A record has no field for its row's origins. What a page holds of them is in the request the peer signed: the ones that peer declared. The page is answered under §9's rules: its own scope, one constant-time 404, HMAC-signed cursors, and no question that names a URI. A receipt commits to the set by its digest alone (`origins_hash`), which does not hide a set that can be guessed: whoever holds the receipt can hash a guess and compare (interlace-spec 0.2.0-draft ORIGINS.md §7). The sets committed today name the endpoint asked, and nothing it read | A page is answered under its scope, and refused in one shape: `test/routes/disclosure.test.ts` (`indistinguishability: gate-on auth-fail body == gate-off not-found body` and `returns the SAME constant-time body for not_found vs bad_cursor (no oracle)`). A record's fields, its origins not among them: `test/routes/disclosure.test.ts` (`an attestation record carries the request its row names: the bytes the store holds under that digest`). A receipt holds a digest of the set: `test/wire/origin.test.ts` (`originsDigest: what a receipt commits to (§21.3)`) and `test/spec/interlace-receipts.test.ts` (`the receipt for a proxied call commits to the endpoint asked and to an origin nobody vouches for` and `omits originsHash entirely when no backend declares an origin`). **OPEN**: keeping a guess from being checked, before a receipt commits to sources that were read (`cloister-16f81c`) |
| 21.4 | **Volume/pattern side channel** — origin-set SIZE leaks how many sources a run consulted even when URIs are withheld | Size is metadata about the run, not about a peer. Treated as in-scope for the same lease gate that governs the attestation row; not separately padded — recorded here so the decision is deliberate rather than absent | **OPEN**: not padded, by decision: a set's size is read where its row is, under the page's scope (ADR-0065) |
| 21.5 | **Unbounded origin growth** — a caller declares thousands of origins to bloat the attestation row / DO storage | Declared origins are caller input, bounded by `bead_create`'s schema (`src/tool-schemas/beads.ts`): at most `MAX_DECLARED_ORIGINS` (64), each a non-empty string of at most `MAX_ORIGIN_URI_LENGTH` (2048) characters. The orchestrator reads the call by that schema before anything is written, and a declaration it refuses refuses the call whole (`-32602`), never truncated or filtered: keeping part of it would record a provenance claim narrower than the one made. The schema counts the list before it reads an entry, so a declaration over the bound is one problem whatever it holds | `test/wire/origin.test.ts` (`§21.5 — declared origins are bounded, and REFUSED not truncated`), and the call refused before any store is reached: `test/routes/bead-create-orchestrator.test.ts` (`refuses arguments its schema refuses, -32602, before any store is reached`) |
| 21.6 | **Origin-label denotation drift** — cloister and a federated peer disagree on what `origin-attested` means, so a peer over-trusts | The label is derived by whoever reads a set, against the authorities it trusts, and is never sent (ADR-0065 §2, §3). What it denotes is a published rule with vectors (interlace-spec 0.2.0-draft ORIGINS.md §5), NOT a governing authority's word. A set has one text, so a digest names one set, and a text in any other form makes no claim. Trust of the *authority* stays separate from denotation of the *label* | cloister's module reproduces every vector, each text that is no set's among them: `test/spec/interlace-origins.test.ts` (`the origin set's vectors (ORIGINS.md §6)`) |
| 21.7 | **Ingress that states no origin** — content reaches a caller through a stage that writes no set for it, so nothing says that it came from outside | An absent set derives `origin-unknown`, the weakest word, so it reads as no claim and never as a vouched one. An `mcpProxy` backend states a set. The backends of the other kinds that ask a peer, the catalogues `tools/list` merges, and the vault's upstreams each owe one (ADR-0065 §4) | Absent reads as no claim: `test/wire/origin.test.ts` (`an absent origin set is origin-unknown, never something stronger`) and `test/spec/interlace-receipts.test.ts` (`omits originsHash entirely when no backend declares an origin`). **OPEN**: a set for each stage that states none (`cloister-16f81c`) |

### Open, and deliberately named

- **Attribution through the model stays unsolved.** cloister observes what
  enters and leaves an isolate, never what the model did with it in between. An
  origin set bounds what *could* have informed an output; it cannot say what
  did.
- **Corroboration stays Sybil-able.** `allowHosts` governs hosts, not
  identities. N cooperating peers vouching for each other is not defended
  against by anything in this section.

**Related:** ADR-0065; ADR-0013 (slice grants — what a compromised tool may
reach, the mirror of this section's "what a correct tool was told"); §9
(disclosure oracles); `cloister-16f81c`.

## 22. Execution grant issuance (ADR-0079)

ADR-0079 moves a microVM run from cloister's direct backend call to
ley-line-open's execution daemon, on a RunSpec (intent) and a RunGrant
(authority bound to the spec's digest) that cloister issues. The host
runtime's `issue` module builds both, the evidence statement the grant cites,
and the catalog entry the daemon resolves the executable through. The issuing
key is held by the sign-only helper (ADR-0019, §17), under a key URL used for
nothing but execution grants and their evidence. The daemon verifies with that
key's public half (`--trust-key`) and the DSSE evidence in its CAS evidence
store. Verification is ley-line-open's (`authorize_with_verifier`,
`CasDsseEvidenceVerifier`, `CatalogResolver`); what is asked for is
cloister's.

**What a grant is worth.** Whoever holds a valid one starts one run of one
executable in one rootfs, with the channels, ceilings and confinement document
it names, until it expires. A grant cloister should not have issued is a run
the operator did not declare.

**Not live yet.** No run takes this path until ley-line-open#603 lands (the
helper cannot yet sign the evidence envelope) and the daemon path reaches
parity with the direct one (ADR-0079 §6). These rows are written before the
seam opens, as this document requires.

**What tests it.** ley-line-open's own checks, run over what `issue` writes, by
Rust tests (`rs/crates/host-runtime/tests/issue.rs`). They need the
`llo-execution` feature, which `task lint` builds nothing with, so CI's
`verify` job runs them (`rs:host-runtime:llo`): on every push to main, and for
a pull request that changes more than documents. That Rust has its exit
(ADR-0084), and each row is open in the gate until then.

| # | Attack | Defense | Test |
|---|---|---|---|
| 22.1 | A grant from an issuer the daemon does not trust | The daemon checks the grant's signature against its trust keys only. The `keyId` is a hint and selects nothing. cloister never passes `--allow-unverified-evidence`, in development either (ADR-0079 §5) | `a_grant_signed_by_a_key_the_daemon_does_not_trust_is_refused`, in CI's `verify` job. **OPEN** in the gate (ADR-0084) |
| 22.2 | Evidence issued for one run, presented for another | The statement binds each of the three evidence roles to the run id, which `derive_run_id` takes over the spec digest, the grant id and the replay key. LLO's verifier requires the role's subject to name this run | `evidence_bound_to_another_run_does_not_authorize_this_one`, in CI's `verify` job. **OPEN** in the gate (ADR-0084) |
| 22.3 | Another executable run under the grant's name | The artifact digest is the entry point's `blake3`, read from the rootfs manifest after the manifest's bytes are checked against the rootfs digest the lock pins. The backend verifies the tree against the manifest when the run starts | `a_manifest_that_does_not_hash_to_its_rootfs_digest_names_no_executable`, in CI's `verify` job. **OPEN** in the gate (ADR-0084) |
| 22.4 | A wider policy than the plan's | The grant always carries the confinement document with its digest, including when the plan adds no §6 grant, and the worker compares the policy it will apply before the workload starts (ley-line-open `7a3109`) | `an_issued_run_is_authorized_by_llo_and_resolves_to_the_request_the_direct_path_builds`, in CI's `verify` job. **OPEN** in the gate (ADR-0084) |
| 22.5 | Arbitrary bytes signed with the issuer key | The helper signs whatever it is given, so separation is by key: the issuer key URL signs nothing else, and only the host runtime is to be listed as its caller (§17 Row 17.2's allow-list). A process that can call the helper as the host runtime can still have any bytes signed with that key, as for every helper key | **OPEN**: a caller the helper takes for the host runtime can have any bytes signed with the issuer key, as with every helper key (ADR-0079; §17 Row 17.2) |
| 22.6 | A catalog naming a rootfs the lock does not pin | The catalog is generated at each daemon start, from the lock's rootfs rows, and LLO's own reader validates it before it is written | The shape: `a_catalog_llo_would_refuse_is_refused_when_it_is_written`, in CI's `verify` job. **OPEN** in the gate (ADR-0084), and nothing generates the catalog from the lock yet (ADR-0079) |
| 22.7 | A captured grant replayed | `expiresAtUnixMs` and the replay key, held by the daemon's replay protection | **OPEN**: the daemon's replay protection is ley-line-open's, and no run takes this path yet (ADR-0079 §6) |

### Open, and deliberately named

- **ley-line-open#603.** The evidence envelope can be signed only by an
  in-process key, so the helper can sign a grant but not its evidence. cloister
  will not write a second encoder of LLO's envelope.
- **ley-line-open#602.** A workspace is named by its tree root, which the
  daemon reports only once it is running, while its catalog must name the root
  at start. A plan that declares a workspace is refused by name until then.
- **The daemon's state directory.** The catalog and the evidence store live
  there. Who may write it is stated when `cluster up` starts the daemon
  (ADR-0079 §1), not before.

**Related:** ADR-0079; ADR-0063 (execution/v1 is LLO's, in three structs);
ADR-0019 and §17 (the helper); ADR-0007 (no auth bypass).
