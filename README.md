# cloister

Cloister checks that a set of services may only reach what you said they may,
and runs them that way.

You write the intent in one file, `cluster.toml`: what services there are,
which ports they open, and which of them may connect to which. Cloister holds
your existing deployment to that file, and it can run the same services
locally with everything else blocked.

It does the same for an AI coding tool: the tool gets the folders and services
you name, and nothing else.

## Contents

- [What you can do with it](#what-you-can-do-with-it)
- [Start from what you already have](#start-from-what-you-already-have)
- [Install](#install)
- [Run a coding tool inside it](#run-a-coding-tool-inside-it)
- [Serve your tools to an editor](#serve-your-tools-to-an-editor)
- [Describe a cluster](#describe-a-cluster)
- [What a run leaves behind](#what-a-run-leaves-behind)
- [Things that will bite you](#things-that-will-bite-you)
- [How it fits together](#how-it-fits-together)
- [What it is not](#what-it-is-not)
- [The rest of the family](#the-rest-of-the-family)
- [Where to go next](#where-to-go-next)
- [Development](#development)

## What you can do with it

| You have | You want | Command |
|---|---|---|
| A Terraform or OpenTofu plan | To see which service calls which, and who may invoke it | `cloister inspect --terraform` |
| A Terraform or OpenTofu plan | A first `cluster.toml` without writing it | `cloister inspect --terraform --draft` |
| A Terraform or OpenTofu plan | The same services on a local cluster | `inspect --draft --local`, then `cloister cluster lower` |
| A `cluster.toml` | A Kubernetes manifest per service | `cloister cluster lower` |
| That plan and a `cluster.toml` | To know where the two disagree | `cloister inspect --terraform --dir` |
| Kubernetes or Knative manifests | Each service held to its declared connections, plus network policies | `cloister cluster k8s` |
| A `cluster.toml` | Every declared edge, and what actually stops an undeclared caller | `cloister cluster graph` |
| A repository and a coding tool | The tool confined to that repository | `cloister run --harness` |
| Tools that speak MCP | One local address for all of them | `cloister dev serve` |

None of these needs the others. Start with the row that matches what you have.

## Start from what you already have

Most people arrive with infrastructure that already works. Cloister reads what
your tools render. It does not read templates, and it does not run your tools.

### A Terraform or OpenTofu plan

> **Only want this?** The plan checker also builds as one file that needs
> only Node 22, with nothing else from cloister installed. See
> [Check a Terraform plan](docs/plan-checker.md): a sample to try, and a
> guide to this one job.

```sh
terraform show -json plan.out > plan.json
cloister inspect --terraform plan.json
```

The report lists each service, what it is started with, the other services it
dials, and who may invoke it. A plan is enough: nothing has to be deployed.
When a value is marked sensitive, the report says which environment variable
the edge comes from and does not print the value.

Add `--dir` to compare the plan with a `cluster.toml`:

```sh
cloister inspect --terraform plan.json --dir . --env prod
```

Each declared connection is reported as `evidenced` or `unknown`. An edge the
plan implies with no connection declared for it is reported as `undeclared`.
A port you declared internal on a service the plan leaves reachable from
outside is reported as `contradicted`.

You do not have to write that `cluster.toml` yourself. `--draft` prints one
from the plan:

```sh
cloister inspect --terraform plan.json --draft --env prod > cluster.toml
```

Each service becomes a bundle and each edge becomes a connection. The top of
the draft lists what the plan did not show, so read that first. Nothing is
adopted until you commit the file.

What it reads today: Cloud Run services and jobs, their IAM invoker rows, and
Cloudflare resources. A resource type it does not read is listed as skipped.
An address that arrives through a secret reference is not in the plan, so that
edge shows as `unknown`. `inspect` reports and never changes anything.

### Kubernetes or Knative manifests

```sh
cloister cluster k8s --env local --out ./out
```

For each service placed on Kubernetes, cloister checks the rendered manifest
against the ports you declared, copies it unchanged, and writes a namespace
with a default-deny `NetworkPolicy` and one policy per declared connection.

It also reads the addresses each container is started with: environment
(through `envFrom`, `valueFrom` and `$(VAR)` references), args and command. An
address that names another service with no declared connection fails the
build. So do a cluster address no connection declares and a cluster
address in a service's own namespace that is not that service.

A Service cloister does not place, such as one another team runs, is
declared as a connection's target by its name, namespace and port:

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

Cloister writes no policy in that namespace, so `cluster graph` says the
edge's strength is `none`: who else may reach that Service is up to policies
cluster.toml does not state.

A service's manifest may be several files. A ConfigMap or Secret kept in a
file of its own is read when the placement row lists the file:

```toml
[[bundles.placements]]
env = "local"
kind = "kubernetes"
manifest = "orders.yaml"
extraManifests = ["orders-config.yaml"]
```

The files are read as one manifest, and each is copied unchanged under a name
that keeps the order to apply them in: a file that declares a Namespace, then
the listed files as written, then `manifest`. A value is never printed, only
the host and port recognised in it.

What the check could not read is printed as a note that starts with its
kind, and the run still exits 0. `unknown` is a ConfigMap or Secret no file
read defines, or a connection no value names. To refuse them in CI:

```sh
cloister cluster k8s --env local --out ./out --fail-on unknown
```

It prints each one, exits 3 and writes nothing.

A Knative Service is checked the same way. Its manifest is copied, and no
policy is written for it.

Beside the directories it writes `apply.sh`, which applies each one in its
namespace, and `kind.conf`, a kind cluster to apply them to. It prints how to
run them, and runs neither:

```sh
kind create cluster --name cloister --config ./out/kind.conf
sh ./out/apply.sh --context kind-cloister
```

The script gives its arguments to every `kubectl apply`, so it applies to any
cluster you name. Loading a locally built image into the cluster, and
installing Knative Serving, are yours.

### Run the same services on a local cluster

```sh
cloister inspect --terraform plan.json --draft --env prod --local local > cluster.toml
cloister cluster lower --env local
cloister cluster k8s --env local --out k8s
```

1. **Draft.** `cluster.toml` now describes each service once: its image, args
   and environment, placed `cloudRun` for `prod` and `kubernetes` for `local`.
2. **Lower.** Writes one Kubernetes manifest per service from `cluster.toml`.
3. **Check.** Holds those manifests to the declared connections, adds the
   network policies, and writes `k8s/kind.conf` and `k8s/apply.sh`. Create
   the cluster from the one and apply with the other, as it prints.

`cluster.toml` is the only thing step 2 reads, so it works the same on a file
you wrote by hand.

An environment variable is declared as what it is, because only one kind is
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
name = "DB_PASSWORD"
secret = "orders-db"        # a reference: the value is never in this file
```

A value the plan takes from a variable cannot be drafted. It is listed at the
top of the draft with where it comes from. Nothing is applied for you, and a
manifest that already exists is never overwritten.

### What is not built yet

Both outputs are applied to a real cluster in CI. For a microVM, an address is written into the
launch plan and a secret is refused: the credential path into a microVM is the vault. Probes, resource limits,
volumes and service accounts are not carried. [ADR-0074](docs/adr/0074-the-graph-is-derived-cluster-toml-holds-intent.md)
records the direction and what exists.

## Install

You need a Node.js release that `engines.node` in [package.json](package.json)
admits (the install refuses another, and names the range), Rust,
[Task](https://taskfile.dev) 3.55 or newer,
and the Cap'n Proto compiler with its standard schemas (`brew install capnp` on macOS;
`apt-get install capnproto libcapnp-dev` on Debian/Ubuntu, where the compiler
and the schemas are separate packages). On Linux the install also links
libdbus (`libdbus-1-dev pkg-config`). The gate, `task lint`, also runs
[ShellCheck](https://www.shellcheck.net) (`brew install shellcheck`,
`apt-get install shellcheck`).

```sh
task install             # dependencies + the `cloister` command
cloister dev bootstrap   # one-time local setup
```

## Run a coding tool inside it

```sh
cloister run --harness claude-code --repo /abs/path/to/repo
```

That command can read and write the repository you name. Everything else is
blocked: other repositories, SSH keys, cloud credentials, the open internet.

Add `--dry-run` to see what would be allowed, and whether each declared skill
is where a run needs it, without starting anything.

It works with Claude Code, Codex, and anything else that speaks MCP.

Credentials work two ways. **Custody** vaults your API key: the tool never
sees it, cloister makes the call and returns the result. **Audit** lets a
Claude subscription through and records what it did, because a subscription
token cannot be vaulted. Set `ANTHROPIC_API_KEY` for custody; see
[docs/RUNNING.md](docs/RUNNING.md) for audit.

## Serve your tools to an editor

```sh
cloister dev serve       # http://localhost:8787/mcp
```

Point any MCP client at that URL. Every tool in `cluster.toml` is there.

## Describe a cluster

`cluster.toml` is the one file you edit. A service is a *bundle*. An allowed
edge between two bundles is a *connection*. Where a bundle runs in a given
environment is its *placement*.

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

The file has a published schema,
[`schema/cluster.toml.schema.json`](schema/cluster.toml.schema.json), so an
editor can complete and check it as you type. A key the schema does not define
is refused, not dropped.
[docs/reference/cluster-toml-schema.md](docs/reference/cluster-toml-schema.md)
explains how to turn that on.

### Placements

A connection is only as strong as the weaker of its two ends. If you set
`minStrength` and the placements cannot meet it, the build fails.

| Placement | What holds a connection | Strength |
|---|---|---|
| `microvm` | The service has only the sockets it was granted | `capability` |
| `kubernetes` | A `NetworkPolicy` per connection | `policy` |
| `knative` | Knative's own label keeps it off outside routes. Which in-cluster caller may reach it is not enforced | `none` |
| `cloudRun` | Checked against a plan by `inspect`; nothing enforces it | `none` |

A `NetworkPolicy` holds for callers inside the cluster's network. A microVM
dials a Kubernetes service from the host, through a node port its Service
publishes, and a policy cannot tell that caller from any other. So every
connection into a service a microVM dials reads `none`. Any other service
must keep its ports inside the cluster: `cluster k8s` refuses `NodePort`,
`LoadBalancer`, `externalIPs` and a container `hostPort` there. A pod with
`hostNetwork` is refused in every service, because what it sends comes from
its node, and a policy admits the node
([ADR-0070 §3](docs/adr/0070-placements-and-channel-strength.md)).

`workerd` is not a placement. It is a program that a placed bundle's process
runs: the gateway is such a bundle. A bundle of kind `workerd` is a Worker
inside another bundle's workerd. It names that bundle in
`[bundles.workerd] host`, has no placement row, and runs wherever its host is
placed. A connection between two bundles of one host is a service binding
inside that workerd. To a Worker the gateway's host runs for another bundle
it reads `capability`: the binding is in the config `cloister cluster
generate` renders for that host, which every placement of it serves, and
which the host starts workerd on with nothing that opens another way in. To
the host's own Worker it reads `none`, because the host's ports serve that
Worker. Inside any other host it reads `none` as well: nothing renders that
host's config, so nothing holds the binding
([ADR-0089](docs/adr/0089-workerd-is-a-runtime-inside-a-placed-bundle.md) §4).

A port can be a unix socket instead of a number: `socket = "/run/app/app.sock"`
in place of `port`. Only `compose` carries one. It mounts the socket's
directory into the bundle and into each bundle with a connection to the port,
and into nothing else
([ADR-0075 §11](docs/adr/0075-one-graph.md#11-amendment-2026-12-03-only-compose-carries-a-port-served-on-a-unix-socket)).

### Commands

```sh
cloister init --recipe <name> --out <dir>   # start from a known-good example
cloister add <ref>                          # add a tool to cluster.toml
cloister cluster generate                   # validate, then write the generated files
cloister cluster up --env local             # start the microVM-placed bundles
cloister cluster k8s --env local --out out  # check and write the Kubernetes side
```

Every command is in [docs/reference/cli.md](docs/reference/cli.md).

## What a run leaves behind

A coding-tool run writes `.harness-skills.json` in the first repo you named:
which skills loaded, their fingerprints, and whether they matched
`cluster.toml`.

It does not yet record every file, process, or network attempt. The operating
system still blocks them, and your tool reports the failure its own way. A
recorder is tracked as `cloister-879a5a`. The docs will not claim that coverage
before the runtime can prove it.

## Things that will bite you

**The allow-list was built by hitting errors.** It covers `git` and Claude Code.
A tool needing something else will fail, and on macOS that can look like a
developer-tools install prompt and not like "permission denied".

**Isolation differs by platform.** macOS uses Seatbelt, Linux uses Landlock.
What each can enforce is not the same, and the differences are written down.
See [docs/security/threat-model.md](docs/security/threat-model.md).

**Local databases are not encrypted at rest.** Beads, trust state, and blob
digests sit in plain SQLite files wherever you point the runtime. Vault
ciphertexts inside those files are encrypted; the rest is not. Don't put
production-sensitive data in a dev install.

**Names must match exactly.** A bundle and a resource in a plan are the same
thing only when they have the same name. A service named differently in the
cloud and locally shows up as not found.

**A checked placement is not an enforced one.** Nothing cloister writes stops
one in-cluster caller reaching a `knative` bundle, and `cloudRun` is only read
and compared.

## How it fits together

Cloister declares, checks and routes. It does not own a sandbox.

Its router and built-in tools run on `workerd`. External tools are reached as
native processes, OCI services, UDS peers, or HTTP services.

For isolated execution, cloister writes a signed plan and hands it to
[ley-line-open](https://github.com/agentic-research/ley-line-open), which owns
the sandbox: rootfs, confinement, lifecycle, receipts. `cloister cluster up
--env` starts each microVM-placed bundle that way, in connection order.

For Kubernetes, cloister writes policy and your cluster enforces it. For a
cloud deployment, it reads the rendered plan and reports.

Identity, credential vaulting, and the signed audit trail sit below the tool
layer, so a new tool inherits them without asking.

## What it is not

**Not an MCP server.** MCP is the most visible thing it serves, not what it is.
Other protocols plug into the same router.

**Not a deployment tool.** It runs no `terraform` and no `kubectl`. It reads
what they render, and writes files for you to apply.

**Not a template parser.** It reads a rendered plan or manifest. It does not
read HCL or Helm charts.

**Not a sandbox you can forget about.** It blocks what it says it blocks, on the
platforms it says, and the gaps are written down.

## The rest of the family

| Repo | Role |
|---|---|
| cloister | Declared connections, checks, edge router (this repo) |
| [ley-line-open](https://github.com/agentic-research/ley-line-open) | Execution, confinement, content addressing |
| [notme](https://github.com/agentic-research/notme) | Identity authority |
| [mache](https://github.com/agentic-research/mache) | Code intelligence |
| rosary | Orchestration and work tracking |
| signet | Key exchange |

## Where to go next

- **Set it up**: [GETTING-STARTED.md](GETTING-STARTED.md)
- **Run a coding tool, in full**: [docs/RUNNING.md](docs/RUNNING.md)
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

## Development

```sh
task lint      # the gate, run before every commit
task test      # workerd integration, real DOs
task verify    # strict CI gate
```

Three ways to start the server locally: `task dev` (hot reload),
`task serve:local` (raw workerd), `task cluster:dev` (native topology). Same
code, different hosts. [GETTING-STARTED.md](GETTING-STARTED.md) has the details
and the one macOS path caveat.

Where things are:

| Directory | Holds |
|---|---|
| `src/` | The router that runs on `workerd` (tests in `test/`) |
| `cli/` | The `cloister` command (tests in `cli/test/`) |
| `manifest/`, `schema/` | The `cluster.toml` schema and what is published from it |
| `lint/` | The checks `task lint` runs |
| `gen/` | Code generators and build steps |
| `dev/` | Local launchers, smoke tests, benchmarks, git hooks |
| `rs/` | Rust: wasm verifiers and the host runtime |
| `recipes/` | Starter clusters for `cloister init` |

Contributions: read [CLAUDE.md](CLAUDE.md) first. It is short, and it is the
house style.
