# cloister

Cloister makes the services you run reach only what you said they may.

You declare the services in one file, `cluster.toml`: the ports each one
opens, which of them may call which, and where each runs. The `cloister`
command then does three things with it:

- It writes the files each place reads to run them: a Docker Compose file,
  Kubernetes manifests with `NetworkPolicies` that admit each declared call, and
  a launch plan for each microVM.
- It checks what you already deploy against the file: a Terraform plan,
  wrangler configs, or the Kubernetes manifests you render.
- It runs a coding agent (Claude Code or Codex) that the kernel confines to
  the repositories you name. The agent reaches its model provider only
  through cloister, which can hold the API key for it.

Cloister is also a gateway, a Worker that runs under `workerd` and on
Cloudflare Workers. It serves your MCP tools at one endpoint and keeps API
keys in a vault. It refuses a call to either unless the call is signed with a
certificate from the authority the gateway trusts.

## Contents

- [What is in this repository](#what-is-in-this-repository)
- [What each command does](#what-each-command-does)
- [Check what you already deploy](#check-what-you-already-deploy)
- [Run the same services locally](#run-the-same-services-locally)
- [Describe a cluster](#describe-a-cluster)
- [What holds a connection](#what-holds-a-connection)
- [The gateway](#the-gateway)
- [Run a coding agent inside it](#run-a-coding-agent-inside-it)
- [Install](#install)
- [What is not built yet](#what-is-not-built-yet)
- [Things that will bite you](#things-that-will-bite-you)
- [Where things are](#where-things-are)
- [The rest of the family](#the-rest-of-the-family)
- [Where to go next](#where-to-go-next)

## What is in this repository

| Part | What it is | Where |
|---|---|---|
| The declaration | `cluster.toml`. A *bundle* is a service: its image or command, its ports and its environment. A *connection* says a bundle may call a port of another. A *placement* says where a bundle runs in one environment: `compose`, `microvm`, `kubernetes`, `knative` or `cloudRun` | Schema in [`manifest/cluster.capnp`](manifest/cluster.capnp), published for editors as [`schema/cluster.toml.schema.json`](schema/cluster.toml.schema.json) |
| The command | `cloister`, a Node program. It reads `cluster.toml`, writes what each placement runs from, checks plans and manifests against it, starts the two local placements, and runs a confined coding agent | [`cli/`](cli/), started by [`bin/cloister.mjs`](bin/cloister.mjs) |
| The gateway | A Worker written in TypeScript. It runs under `workerd`, locally and in an OCI image, and on Cloudflare Workers. It serves MCP at `/mcp` and a vault at `/vault/proxy`, and checks a lease on each call to either | [`src/`](src/), with the vault's injection and sealing in [`vault/src/`](vault/src/) |

The gateway is a bundle like any other. This repository's own
[`cluster.toml`](cluster.toml) declares it as `cloister-router`, beside
mache, rosary, notme and ley-line-open.

## What each command does

| Command | Reads | Writes or does |
|---|---|---|
| `cloister cluster generate` | `cluster.toml`, `cluster.lock.toml` | `gateway/gateway.json`, `gateway/config.capnp` and `cluster.compose.yaml`. Refuses a lock that is not that `cluster.toml`'s. With `--check` it writes nothing and reports drift |
| `cloister cluster resolve` | `[inputs.*]` in `cluster.toml` | Records each input's content digest, and each image's registry digest, in `cluster.lock.toml` |
| `cloister cluster graph --env <env>` | `cluster.toml` | Each connection, what carries it, and its strength (`none`, `policy` or `capability`) with the reason, and which bundles can call a host outside the cluster |
| `cloister cluster up` | `cluster.compose.yaml` | Starts the bundles placed `compose`, with Podman, or with Docker where there is no Podman. Refuses a compose file, or a file of `gateway/`, that `cluster generate` would not write now. Each image runs by its digest, or by the ID of the copy the engine holds |
| `cloister cluster up --env <env>` | `cluster.toml`, `cluster.lock.toml` | Starts each bundle placed `microvm`, each connection's target before its caller, from a root filesystem `cloister runtime import` made from its image. macOS on arm64 only |
| `cloister cluster lower --env <env>` | `cluster.toml` | A Deployment and a Service (or a Job) for each bundle placed `kubernetes`, with a claim for the state it declares, a Knative Service for each placed `knative`, and for each placed `cloudRun` [Terraform](docs/deployment/cloud-run.md): its service or job, its account and its grants. Never overwrites a file |
| `cloister cluster k8s --env <env> --out <dir>` | The manifests those placements name | Checks what each manifest starts its bundle with, and where it keeps its state, against `cluster.toml`, every address in it against the connections, and that no pod asks for more than its bundle declares, then writes what holds each bundle's pods, a namespace with its `NetworkPolicies` and a quota, and `apply.sh`, `leftovers.sh` and `kind.conf`. Applies nothing |
| `cloister inspect --terraform <plan.json>` | A Terraform or OpenTofu JSON document (plan or state), and wrangler configs with `--wrangler` | A report of each service, what it dials and who may invoke it. With `--dir` and `--env` it compares them with `cluster.toml`; with `--draft --env` it prints a `cluster.toml` |
| `cloister run --harness <name> --repo <abs>` | The harness rows in `cluster.toml` | Runs the agent confined to the repositories, reaching its provider through the gateway's vault |
| `cloister receipts verify <log> --key <key>` | A log of receipts, as a run's shim keeps | Checks each receipt again, against the key you name or, with `--index`, a saved copy of the gateway's discovery index, and names each that does not verify. Asks no network |
| `cloister init --recipe <name> --out <dir>` | [`recipes/`](recipes/) | A cluster directory to start from |
| `cloister add <ref>` | An MCP `server.json` reference | An `[inputs.*]` row in `cluster.toml`, resolved into `cluster.lock.toml` |

A command that reads `cluster.toml` reads the current directory's, or that of
the directory `--dir` names. `cloister run` takes no `--dir`: it starts this
checkout's gateway, and reads the checkout's.

`inspect` and `cluster k8s` run no `terraform` and no `kubectl`, and no
command applies a Kubernetes manifest. Two of these commands start processes:
`cluster up` starts the services of the two local placements, and `run` starts
the gateway, its signer and the agent. Every
command and flag is in [docs/reference/cli.md](docs/reference/cli.md),
generated from the declaration the command reads its flags from.

## Check what you already deploy

### A Terraform or OpenTofu plan

> **Only want this?** The plan checker also builds as one file that needs
> only Node, with nothing else from cloister installed. See
> [Check a Terraform plan](docs/plan-checker.md).

```sh
terraform show -json plan.out > plan.json
cloister inspect --terraform plan.json
```

The report lists each service, what it is started with, the other services it
dials, and who may invoke it. It reads the rendered JSON, not HCL, and a plan
is enough: nothing has to be deployed. Only an allowlist of attributes that
hold no secret is read. The file must not be tracked by git, since a rendered
plan prints secrets in plain text.

Add `--dir` and `--env` to compare the plan with a `cluster.toml`:

```sh
cloister inspect --terraform plan.json --dir . --env prod
```

Each declared connection is reported as `evidenced` or `unknown`. An edge the
plan implies with no connection declared for it is `undeclared`. A port you
declared internal on a service the plan leaves reachable from outside is
`contradicted`. `--fail-on undeclared,contradicted` exits 3 when one is found.

`--draft` prints a `cluster.toml` from the plan, for you to read and commit:

```sh
cloister inspect --terraform plan.json --draft --env prod > cluster.toml
```

Each service becomes a bundle and each edge a connection. The draft's header
lists what the plan did not show: an env block marked sensitive, a port that
was assumed, an edge whose target is not a service, a resource type no mapping
reads.

The resource types `inspect` reads are in
[`cli/lib/facts/mappings/`](cli/lib/facts/mappings/): Cloudflare Workers,
routes, KV namespaces, R2 buckets, D1 databases, tunnels, Access applications
and DNS records; Cloud Run services and jobs with their invoker IAM rows,
Cloud SQL instances and Cloud Tasks queues; and Kubernetes workloads, Services
and namespaces, as the Kubernetes provider's resources or in a
`kubernetes_manifest`, Knative Services included. The report counts each type
it does not read as skipped. An address that arrives through a secret
reference is not in the plan, so that edge shows as `unknown`.

A system may run its database in a container on a local cluster, and use Cloud
SQL in Google Cloud. That is one connection with a target for each environment:
a bundle's port in one, and the instance's connection name in the other. The
program's settings name the connection, so they are the same in both ([an
example](docs/plan-checker.md#a-database-that-cloud-sql-runs)). So is a call to
a service on Cloud Run that another team's Terraform makes: a stand-in on the
local cluster, and that service in Google Cloud ([an
example](docs/plan-checker.md#a-service-that-another-configuration-makes)).

### Kubernetes or Knative manifests

```sh
cloister cluster k8s --env local --out ./out
```

For each bundle placed `kubernetes`, cloister checks the manifest you rendered
against the ports you declared, copies it unchanged, and writes a namespace with
three `NetworkPolicy` objects and a `ResourceQuota`. One policy refuses every
caller but the bundle's own pods, one admits the callers your connections
declare, and one holds the bundle's pods to calling each other and what its
connections name, unless it declares `outside = "any"`. The quota refuses a pod
of a priority that the cluster has for its own. Each object keeps its name
whatever you declare, so once you have taken a connection out of `cluster.toml`,
applying the directory again refuses it. It reads rendered YAML, not Helm
charts.

The bundle that runs the gateway may be one of them. What the gateway serves is
then a ConfigMap that `cluster k8s` writes from `cluster.toml`. After you edit a
route, write the directory again and apply it, and a new pod serves the edit.

The policies that select a pod add up, so a `NetworkPolicy` in your manifest is
read too, and one that admits a caller or a call you have not declared is
refused. A caller that is no bundle, such as an ingress controller, reaches a
port with `expose = "edge"`, and your manifest says which callers those are.

`cluster k8s` reads the addresses each container starts with: its environment
(through `envFrom`, `valueFrom` and `$(VAR)` references), args and command. An
address is any host, in a URL, a DSN or a bare `host:port`. The build fails on an
address that names another bundle with no declared connection, or a port no
connection reaches; on a cluster DNS name no connection declares; and on a
name in a bundle's own namespace that is no Service of its manifest.

It holds the rest of what a bundle is started with to `cluster.toml` too: its
image, command, arguments, variables and limits. One that the manifest lacks, or
has otherwise, is refused by its name. What a manifest adds, such as a sidecar
or a variable of its own, is yours
([ADR-0074](docs/adr/0074-the-graph-is-derived-cluster-toml-holds-intent.md)
§4).

A Service cloister does not place, such as one another team runs, is a
connection's target by its name, namespace and port:

```toml
[[connections]]
from = "orders"
name = "ledger"
appProtocol = "art.http"

[[connections.targets]]
env = "local"

[connections.targets.kubernetesService]
name = "ledger"
namespace = "ops"
port = 8080
```

No policy of cloister's says who may reach that Service, so `cluster graph`
gives the edge the strength `none`. A bundle that declares no connection to it
is refused it by the policy on its own calls. Who else may reach it is up to
policies `cluster.toml` does not state.

A ConfigMap or Secret kept in a file of its own is read when the placement row
lists the file:

```toml
[[bundles.placements]]
env = "local"
kind = "kubernetes"
manifest = "orders.yaml"
extraManifests = ["orders-config.yaml"]
```

A value is never printed, only the host and port found in it. What the check
cannot read is printed as a note that starts with its kind: a reference that
resolves to nothing, or a declared connection that no value names. The run
still exits 0. To refuse those in CI:

```sh
cloister cluster k8s --env local --out ./out --fail-on unknown
```

It prints each one, exits 3 and writes nothing.

A Knative Service is checked the same way, and so are its route's visibility
and port. Its manifest is copied, and a policy holds what its pods may call. No
policy says who may call it, so nothing else in its manifest may lead callers
there from outside the cluster.

`apply.sh` applies each directory in its namespace, and `kind.conf` describes a
kind cluster to apply them to. Cloister prints how to run them and runs
neither:

```sh
kind create cluster --name cloister --config ./out/kind.conf
sh ./out/apply.sh --context kind-cloister
```

The script passes its arguments to every `kubectl apply`, so it applies to any
cluster you name. It deletes nothing: `leftovers.sh`, beside it, lists each bundle
that is still on the cluster and that `cluster.toml` no longer declares. Loading a
locally built image into the cluster, installing Knative Serving and deleting
what is left are yours to do.

## Run the same services locally

```sh
cloister inspect --terraform plan.json --draft --env prod --local local > cluster.toml
cloister cluster lower --env local
cloister cluster k8s --env local --out k8s
```

1. **Draft.** `cluster.toml` describes each service once: its image, args and
   environment, placed `cloudRun` for `prod` and `kubernetes` for `local`. Its
   header names each variable whose text may be another in each environment;
   `--with-values` drafts the ones it leaves out too, as the plan has them.
2. **Lower.** Writes a Kubernetes manifest for each service from
   `cluster.toml`: the image by digest, the entry point, args, literal
   environment, CPU and memory limits, each connection's address for this
   placement, and a `secretKeyRef` for each secret. Its header says which
   Secrets you create.
3. **Check.** Holds those manifests to the declared connections, adds the
   network policies, and writes `k8s/kind.conf` and `k8s/apply.sh`.

Step 2 reads only `cluster.toml`, so it works the same on a file you wrote by
hand.

An environment variable is declared as what it is, because only a literal is
the same everywhere:

```toml
[[bundles.external.env]]
name = "LOG_LEVEL"
value = "info"              # a literal: the same in every placement

[[bundles.external.env]]
name = "PAYMENTS_URL"
connection = "payments"     # an address: written per placement
path = "/v1"

[[bundles.external.env]]
name = "DB_HOST"            # a part of one, in a text: written per placement too
value = "${CLOISTER_CONNECTION_HOST_orders-db}"

[[bundles.external.env]]
name = "DB_PASSWORD"
secret = "orders-db"        # a reference: the value is never in this file
```

Where a text of the plan has another workload's address, in an argument too, the
draft has the connection's name there. A value the plan takes from a variable
cannot be drafted. It is listed at the top of the draft with where it comes
from.

CI applies what `cluster lower` writes to a kind cluster, and to one running
Knative, and reads the values back from inside the running containers. It
applies [what is written for Cloud Run](docs/deployment/cloud-run.md) to a
stand-in for Google's API, and holds what that was asked for to `cluster.toml`.

## Describe a cluster

`cluster.toml` is the one file you edit:

```toml
[metadata]
name = "shop"
version = "0.1.0"

[[bundles]]
name = "orders"
kind = "external"
tier = "cluster"

[bundles.external]
image = "example.com/orders:1"

[[bundles.placements]]
env = "local"
kind = "kubernetes"
manifest = "orders.yaml"

[[bundles]]
name = "payments"
kind = "external"
tier = "cluster"

[bundles.external]
image = "example.com/payments:1"

[[bundles.ports]]
name = "http"
port = 8080
appProtocol = "art.http"
expose = "cluster"

[[bundles.placements]]
env = "local"
kind = "kubernetes"
manifest = "payments.yaml"

[[connections]]
from = "orders"
name = "payments"
appProtocol = "art.http"
minStrength = "policy"

[[connections.targets]]
env = "local"
bundle = "payments"
port = "http"
```

The published schema,
[`schema/cluster.toml.schema.json`](schema/cluster.toml.schema.json), lets an
editor complete and check the file as you type, and the parser refuses a key
the schema does not define.
[docs/reference/cluster-toml-schema.md](docs/reference/cluster-toml-schema.md)
explains how to turn that on.

A port can be a unix socket instead of a number: `socket = "/run/app/app.sock"`
in place of `port`. Only `compose` carries one. It mounts the socket's
directory into the bundle and into each bundle with a connection to the port,
and into nothing else
([ADR-0075 §11](docs/adr/0075-one-graph.md#11-amendment-2026-12-03-only-compose-carries-a-port-served-on-a-unix-socket)).

`workerd` is not a placement. It is a program a placed bundle runs, as the
gateway's bundle does. A bundle of kind `workerd` is a Worker inside another
bundle's `workerd`: it names that bundle in `[bundles.workerd] host`, and runs
wherever its host is placed
([ADR-0089](docs/adr/0089-workerd-is-a-runtime-inside-a-placed-bundle.md)).

## What holds a connection

A connection's *strength* says whether a bundle that is not its declared
caller has any way to reach the target. It is what cloister writes for that
placement today, never what is intended. `cloister cluster graph` prints it
for every connection, with the reason, and the command that writes a
placement's files fails when the placement gives a connection less than its
`minStrength`.

| Placement | What holds a connection | Strength |
|---|---|---|
| `microvm` | The guest holds only the sockets its connections grant | `capability` |
| `compose`, over a port | A network that only the connection's two ends are on. Where the target's program serves on loopback alone (`loopbackOnly`), a relay in its network namespace presents the port there | `capability` |
| `compose`, over a unix socket | The socket's directory, mounted only into the bundle that binds it and its declared callers | `capability` |
| `compose`, sharing a socket directory with another bundle | That bundle can reach the socket too | `none` |
| `kubernetes` | A `NetworkPolicy` on the target, which the cluster's network plugin must enforce | `policy` |
| `kubernetes`, into a port with `expose = "edge"` | The target's manifest says who else calls there | `none` |
| `knative` | Calls into it arrive through Knative's ingress, which no policy describes | `none` |
| `cloudRun` | A grant to each declared caller, in the Terraform that `cluster lower` writes and you apply. `inspect` compares the plan. Nothing holds it after that | `none` |

A compose `capability` rests on the host's kernel, which the containers share;
each microVM has its own. Two placements meet in two places. `kubernetes` and
`knative` share a cluster network: a `knative` caller is admitted by its
`kubernetes` target's policy, and a call the other way is `none`. A `microvm`
bundle may name a `kubernetes` Service's node port, and `cluster up` refuses
that edge until ley-line-open's broker carries it. Every other edge between two
placements is refused by name.

A bundle that calls a host outside the cluster declares it, `outside = "any"`.
`cluster graph` says of each bundle that does not what keeps it in, or that
nothing does
([ADR-0078 §10](docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md)).

A bundle whose program needs root declares that too, `needsRoot = true`. It
keeps root's rights over its own container's files and users. Any other keeps
none of root's rights
([§11](docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md)).
On Kubernetes `cluster k8s` holds a manifest you wrote to that, and refuses one
whose pods ask for what is their node's, such as a `hostPath` volume or a
privileged container (§12). A pod holds a token for its cluster's API server only
where its bundle declares a connection to that server (§14). A manifest holds
nothing that is the whole cluster's, such as a ClusterRole, and gives the
bundle's program no right by which it could undo what holds it (§15).

A `NetworkPolicy` admits whatever comes from a pod's node, so `cluster k8s`
refuses `hostNetwork`. It takes a Service of type `NodePort` or `LoadBalancer`,
or a container's `hostPort`, only for ports with `expose = "edge"` and for those
a `microvm` bundle is declared to dial, through a node port
([ADR-0070](docs/adr/0070-placements-and-channel-strength.md)).
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) has the full table, including
edges between Workers inside one `workerd`.

## The gateway

The gateway serves the routes `cluster.toml` declares. This repository's
cluster declares these:

| Path | What it serves | Lease |
|---|---|---|
| `/mcp` | MCP over Streamable HTTP: one `tools/list` and `tools/call` across every backend the route names | Required |
| `/vault/proxy/<service>/<path>` | A request to the upstream a service declares, with the stored API key added | Required |
| `/interlace/peers/<fp>` | A peer's attestation history, as JSON lines | Required |
| `/oauth/token` | A JWT in the caller's own name, for one scope its lease covers | Required |
| `/v2/` | An OCI registry: blobs from the blob store, tags from the trust store ([how to push](docs/deployment/cluster-in-a-pod.md#push-an-image)) | To push |
| `/identity/*` | notme, the identity authority, through a service binding | notme's own |
| `/interlace/ca-bundle` | The keys the gateway signs receipts with, by epoch, for checking old receipts | None |
| `/.well-known/…` | Discovery: the Interlace index, OpenID configuration and JWKS, WebFinger, NIP-05 and an MCP registry listing | None |
| `/health` | Liveness | None |

**Backends.** `/mcp` merges the tools of the backends its route declares
([the kinds there are](docs/reference/backend-kinds.md)). Here those are the
bead store's `bead_*` tools, ley-line-open's daemon tools (`lsp_*`, `hdc_*`,
`sheaf_*`, `llo_execution_*` and others), mache's `mache_*`, rosary's `rsry_*`,
and canonical-hours. Each input is pinned by its content digest in
`cluster.lock.toml`.

**State.** Four Durable Objects, each a SQLite database: `BeadStore` (work
items, one per repository), `TrustStore` (one per cluster: lease counters,
seen nonces, attestations, the registry's tags and membership, and the
keys the gateway signs receipts with, by epoch), `BlobStore` (content-addressed bytes) and
`CredentialVault` (credentials sealed for one caller, and each caller's rate
limit).

**The lease.** A caller signs each request. It sends its certificate as
`Authorization: Signet <base64url DER>`, and an Ed25519 signature over the
method, URL, timestamp, nonce and body as `X-Signet-Sig`, with `X-Signet-Ts`
and `X-Signet-Nonce`. The gateway checks the certificate chain against the
authority's key (`INTERLACE_ROOT_PUBKEY`), the signature, the clock, the
certificate's scope, and that the nonce is new, then records the call in the
trust store. The check is off in one case only: `CLOISTER_MODE=dev` with no
authority key at all. Every other configuration enforces it, including one
with no key, which then refuses every call
([ADR-0053](docs/adr/0053-lease-gate-authority-resolution.md)).

**The vault.** It implements `cloister/credential-isolation/v1`, which
ley-line-open specifies
([ADR-0024](docs/adr/0024-credential-isolation-capability.md)). A service
names one upstream, the callers it admits, the binding that holds its key, and
how the key is presented: a bearer token, basic auth, a named header, a query
parameter or a JSON body field. The deployment gives that binding as a secret
([GETTING-STARTED §10](GETTING-STARTED.md#10-hardening-for-prod)). The vault
reads it at each call, sends it to that upstream alone, and follows no redirect
([ADR-0058](docs/adr/0058-vault-credential-source.md)). It returns the
upstream's answer as the upstream wrote it, except the cookies set for the
vault's key and the two headers the capability keeps for the proxy, `Server`
and `Interlace-Receipt`. Its own refusals take one of two fixed shapes
([ADR-0082](docs/adr/0082-one-credential-injection-applied-by-the-vault-as-declared.md)).
The vault can also keep a key for one caller, sealed with AES-GCM under a key
it derives from `VAULT_KEK_SOURCE`. Nothing in the gateway stores one yet.
This repository declares two services, `anthropic` and `openai`, which admit no
caller until `defaultAllowedSubs` names one. A `/mcp` backend, or an input that
brings one, can name a service too, for an MCP server that asks for a token: the
vault then makes each of its requests
([ADR-0092](docs/adr/0092-a-backends-credential-is-the-vaults.md)).

**Receipts.** A successful response to a leased call carries an
`Interlace-Receipt` header: a signature over the request and the response, made
with `RECEIPT_SIGNING_KEY` or by notme's receipt signer. With neither
configured, no receipt is written, and the gateway logs that once. A receipt
names the actor the gateway publishes, by the fingerprint its declaration or
`INTERLACE_ACTOR_FP` gives, and the key that signs it where the gateway names
no actor. A receipt setting that is set and malformed writes no receipt either,
and the gateway logs its name, never its value, on each response: a key that is
not a 64-byte Ed25519 keypair (a seed, then that seed's public key), an
`INTERLACE_ACTOR_FP` that is not `sha256:` and 64 lowercase hex digits, or a
`RECEIPT_EPOCH` that is not a whole number in decimal digits. A signer that
states another actor than the gateway's writes none, and the gateway logs both
fingerprints. The gateway records the public half of `RECEIPT_SIGNING_KEY` at
`RECEIPT_EPOCH` before it signs, and `/interlace/ca-bundle` serves it there. An
epoch holds one key, so a rotation sets a new key and a higher epoch together:
a key at an epoch recorded with another, or at an epoch older than the newest
recorded, writes no receipt, and the gateway logs why. A receipt covers the
response's status, body and allowlisted headers as they are sent, its length
among them, so a client that checks one asks for the identity coding
(`Accept-Encoding: identity`): a coding applied after the gateway signs changes
them ([RECEIPTS.md](interlace-spec/0.2.0-draft/RECEIPTS.md) §2.1, §2.2.1). The
harness shim is such a client: on `/mcp`, and for a push to the registry, it
relays a 2xx answer once its receipt verifies against the key and the actor it
is given, and answers one without a valid receipt with 502
([src/harness-shim](src/harness-shim/README.md#what-it-checks)). It keeps each
receipt that verifies, with what it commits to, in the file it is named, and
`cloister run` names its shim a file of the run's own.
`cloister receipts verify` checks that file at any later time
([what it keeps](src/harness-shim/README.md#what-it-keeps)).

The same code runs on Cloudflare Workers (`wrangler.toml`) and under
`workerd` (`gateway/config.capnp`), and `lint:binding-parity` holds the two to
the same bindings.

## Run a coding agent inside it

```sh
cloister run --harness claude-code --repo /abs/path/to/repo
```

What happens, in order:

1. **Choose how the agent authenticates.** The harnesses are the
   `[[gateway.harnessTargets]]` rows in `cluster.toml`: `claude-code` and
   `codex`. In *custody* mode the gateway's vault holds the provider's API key,
   read from `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`, and adds it to each
   request. In *audit* mode the vault forwards the agent's own sign-in, such as
   a Claude subscription. Only `claude-code` declares audit mode, and a run of
   it uses audit when `--audit` is given or no key is set; otherwise a run uses
   custody, and refuses to start without the key. A run takes only a mode its
   harness declares, so `--audit` on `codex` is refused, and it prints which
   mode it chose.
2. **Make the run's authority.** A throwaway authority for this run, held in
   memory; the run's gateway trusts its key for this run alone. It issues a
   certificate each time the shim needs one, valid from that second for the
   gateway's declared maximum (`[gateway.policy].maxCertLifetimeSeconds`, 300
   seconds unless declared). Each commits to the digest of the confinement
   manifest, and the confinement helper checks that digest again before it
   confines.
3. **Start the gateway and a signer.** `wrangler dev` serves the gateway at
   `127.0.0.1:8787`. A small proxy, the shim, listens at `127.0.0.1:8799` and
   signs each request with the run's certificate, asking the run for the next
   before the one it holds expires
   ([src/harness-shim](src/harness-shim/README.md)).
4. **Confine the agent.** The agent runs under
   [nono](https://github.com/always-further/nono): Seatbelt on macOS, Landlock
   on Linux. It may read and write the repositories you name, its own state
   directory and a scratch directory for the run, and read the system's
   program and library directories
   ([`system-grants.mjs`](cli/lib/harness/system-grants.mjs)). `~/.ssh`,
   `~/.aws` and `~/.config/gcloud` are denied by name. Its network is blocked
   except for the shim's port.
5. **Point the agent at the vault.** Its provider base URL (such as
   `ANTHROPIC_BASE_URL`) becomes `http://127.0.0.1:8799/vault/proxy/<service>`,
   and the key variables are removed from its environment.
6. **Clean up.** When the agent exits, the run stops what it started and
   removes the files it wrote for the run. The receipts of the agent's tool
   calls stay, and the run prints the command that checks them.

`--repo` repeats, and the first is the agent's working directory. `--dry-run`
prints what a run would be held to and the state of each declared skill, and
starts nothing.

A run writes `.harness-skills.json` in the cloister checkout: each declared
skill it found, with its digest and whether `cluster.toml` pins it, and each
skill present that `cluster.toml` does not declare. The skills are checked when
the run starts, not while it runs. Nothing records the files, processes or
network calls the agent made: the kernel refuses what is not granted, and the
agent reports the refusal its own way. [docs/RUNNING.md](docs/RUNNING.md) has
the full walkthrough.

## Install

You need:

- Node.js, a release `engines.node` in [package.json](package.json) admits;
- pnpm, the release `packageManager` in package.json names (any pnpm 10 or
  newer switches to it by itself);
- Rust, through `rustup`: the install builds two programs, and a run mints its
  certificate with `cargo`;
- [Task](https://taskfile.dev) 3.55 or newer;
- on macOS, Cap'n Proto (`brew install capnp`), and for a microVM, an arm64
  Mac and libkrunfw (`brew install libkrunfw`);
- on Debian or Ubuntu, `build-essential capnproto libcapnp-dev`, which the
  install test's image adds
  ([test/install-image/Dockerfile](test/install-image/Dockerfile));
- for the gate, `task lint`, also [ShellCheck](https://www.shellcheck.net).

```sh
task install             # dependencies, the runtime, and the `cloister` command
cloister dev bootstrap   # local settings in .env.local
```

`task install` installs the locked Node dependencies, writes the generated
files, builds `cloister-harness` (the confinement helper, in
[`tools/harness-sandbox`](tools/harness-sandbox)) and `cloister-host-runtime`
(the microVM launcher, in [`rs/`](rs/)) and checks their digests, and links
`cloister` into `~/.local/bin` (or `CLOISTER_BIN_DIR`). On macOS arm64 it also
installs ley-line-open's `leyline-krun-worker`, pinned by digest. CI runs it
in a clean image on every pull request.

`cloister dev bootstrap` adds to `.env.local` what the local Worker needs: a
random vault key, and the authority's public key when it can fetch one from a
local notme or from signet. It changes nothing the file sets, so run it again
once notme is up.
`cloister dev serve` then runs the gateway with `wrangler dev` on port 8787.
A client of `/mcp` must sign each request as above; `cloister run` does that
for its agent through the shim.

## What is not built yet

- **A microVM needs macOS on arm64.** ley-line-open publishes its krun worker
  for that platform only.
- **The runtime is a stand-in.** `cloister-host-runtime` and
  `cloister-harness` are cloister's own Rust, installed as an experimental
  compatibility runtime. Each is listed with the ley-line-open work that
  replaces it in [`lint/rust-exits.mjs`](lint/rust-exits.mjs)
  ([ADR-0084](docs/adr/0084-cloister-keeps-no-rust.md)).
- **A microVM cannot call a Kubernetes service yet.** The edge is declared and
  checked, and waits on ley-line-open's broker.
- **A secret reaches a microVM only through the vault.** A launch plan carries
  no secret, so a secret env row on a microVM bundle is refused.
- **Nothing holds who calls a `knative` bundle from inside its cluster.** A
  `cloudRun` one is compared with its plan, and cloister holds nothing once that
  is applied.
- **Launch plans are pinned by digest**, not signed.
- **Receipts go back to the caller.** The gateway keeps no copy.
- **An editor has no signer of its own.** Outside `cloister run`, a client of
  `/mcp` must produce the lease headers itself.

[ADR-0074](docs/adr/0074-the-graph-is-derived-cluster-toml-holds-intent.md)
records the direction, and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) what
exists.

## Things that will bite you

**The allow-list was built by hitting errors.** It covers `git`, Claude Code
and Codex. A tool that needs another path fails, and on macOS that can look
like a developer-tools install prompt rather than "permission denied".

**Isolation differs by platform.** Seatbelt and Landlock cannot enforce the
same things. A Linux kernel whose Landlock ABI is below 4 cannot filter the
network by port, so a run there is refused. See
[docs/reference/confinement-model.md](docs/reference/confinement-model.md).

**Local databases are not encrypted at rest.** Beads, trust state and blobs
sit in plain SQLite files where the runtime keeps them. A key the vault
stores is sealed; the rest is not. On macOS, `task dev:securevol` puts
them on an encrypted volume
([ADR-0039](docs/adr/0039-local-do-sqlite-security.md)).

**Names must match exactly.** A bundle and a resource in a plan are the same
only when their names are. A service named differently in the cloud and
locally shows up as not found, unless `inspect --draft --bundle` names it.

## Where things are

| Directory | Holds |
|---|---|
| `src/` | The gateway: routes, backends, the lease check, the Durable Objects (tests in `test/`) |
| `vault/src/` | The vault's injection and sealing |
| `cli/`, `bin/` | The `cloister` command (tests in `cli/test/`) |
| `manifest/`, `schema/` | The `cluster.toml` schema and what is published from it |
| `gateway/` | The gateway's declaration and `workerd` config, generated from `cluster.toml` |
| `lint/` | The checks `task lint` runs |
| `gen/` | Code generators and build steps |
| `dev/` | Local launchers, smoke tests, benchmarks, git hooks |
| `rs/` | Rust that remains: the wasm bridge to ley-line-open's content hashing, the microVM launcher |
| `tools/` | The confinement helper (Rust), a microVM edge probe (Rust), and a Dolt demo (Go) |
| `recipes/` | Starter clusters for `cloister init` |
| `docs/` | The architecture, the ADRs, the security model, references |

```sh
task lint      # the gate, run before every commit
task test      # the gateway's tests against real Durable Objects
task verify    # the strict CI gate
```

`task dev` runs the gateway with hot reload, `task serve:local` runs it under
the `workerd` binary as its image does, and `task cluster:dev` runs the whole
cluster as native processes. [GETTING-STARTED.md](GETTING-STARTED.md) has the
details. Before contributing, read [CLAUDE.md](CLAUDE.md): it is the house
style.

## The rest of the family

| Repo | Role |
|---|---|
| cloister | Declared connections, the checks, the gateway (this repo) |
| [ley-line-open](https://github.com/agentic-research/ley-line-open) | Execution, confinement, content addressing, the credential-isolation spec |
| [notme](https://github.com/agentic-research/notme) | Identity authority: certificates and receipt signing |
| [mache](https://github.com/agentic-research/mache) | Code intelligence |
| rosary | Orchestration and work tracking |
| signet | Key exchange |

## Where to go next

- **Set it up**: [GETTING-STARTED.md](GETTING-STARTED.md)
- **Run a coding agent, in full**: [docs/RUNNING.md](docs/RUNNING.md)
- **Every command**: [docs/reference/cli.md](docs/reference/cli.md)
- **The `cluster.toml` schema**:
  [docs/reference/cluster-toml-schema.md](docs/reference/cluster-toml-schema.md)
- **How it works inside**: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- **What it defends, and what it doesn't**:
  [docs/security/load-bearing-claims.md](docs/security/load-bearing-claims.md)
  and [docs/security/threat-model.md](docs/security/threat-model.md)
- **Why things are the way they are**: [docs/adr/](docs/adr/), with a
  [generated index](docs/adr/INDEX.md). Start at 0001 → 0002 → 0007 → 0011.
- **Every doc**: [docs/README.md](docs/README.md)
