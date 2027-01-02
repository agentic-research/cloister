---
title: "ADR-0074: The graph is derived from rendered output; cluster.toml holds intent"
status: Accepted (2026-12-30)
date: 2026-11-18
tags: [cluster-toml, importer, terraform, opentofu, cloud-run, knative, facts, connections, authority, dx]
tracking-bead: cloister-ca2582
relates_to:
  - 0025-bidi-toml-pipeline.md
  - 0069-declared-connections.md
  - 0070-placements-and-channel-strength.md
  - 0072-placements-are-realizers.md
  - 0073-resource-facts-are-imported-never-granted.md
---

# ADR-0074: The graph is derived from rendered output; cluster.toml holds intent

Tracking bead: `cloister-ca2582`. Builds on
[ADR-0073](0073-resource-facts-are-imported-never-granted.md).

## Context

Most people who try cloister already have infrastructure that works. They did
not come looking for a new place to describe it. So the first thing cloister
asks of them cannot be "write your system down again in our format". It has to
be useful on what they already have, and ask for more only where that buys
something.

Picture a monorepo with many services that call each other. Nobody wrote the
graph down. It is implied: one service's environment holds another's address,
and an IAM row says who may invoke whom. The services are deployed to a cloud
by Terraform, and the same services are wanted on a local Kubernetes cluster
for development.

Two things are wanted from cloister:

1. **Make it runnable locally.** Each service needs the right configuration
   for where it runs. Mostly that is addresses: a service that calls a cloud
   URL in production must call an in-cluster name locally.
2. **Make sure it does what was intended.** Who calls whom, on what port and
   protocol, and who is allowed to.

Today both start from `cluster.toml`, and `cluster.toml` is written by hand.
The operator restates every service as a bundle and every edge as a
connection, from manifests exported out of a running cluster. That is three
problems:

- It is a second copy of what the deployment tool already knows, so it drifts.
- It needs a live cluster to export from.
- It asks the operator to discover the implied graph by reading env vars,
  which is the work a tool should do.

ADR-0073 already settled how cloister may read someone else's infrastructure:
from a rendered document, as facts, never as authority. Since then the
readers have grown to the point where the graph can be read out:

- `inspect --terraform` reads Cloud Run services and jobs, what each is
  started with, and what each dials, from a rendered plan. It names the env
  var an edge comes from even when the values are withheld as sensitive.
- `cluster k8s` reads the addresses in a Kubernetes or Knative manifest's
  containers and holds them to the declared connections.
- `inspect` compares a hand-written `cluster.toml`'s connections with the
  edges a plan implies.

What is undecided is what `cluster.toml` is *for* once the graph can be read.

## Decision

### 1. Rendered output is the only input. Cloister parses no template

Cloister reads what a tool renders: `terraform show -json`, a rendered
Kubernetes manifest. It does not read HCL, Helm charts, or any template, and
it runs no tool. This is ADR-0073 §2 and ADR-0070 §2, restated because it is
what makes the rest tractable: a rendered document has one shape per tool,
with values resolved and sensitivity marked. A template has as many shapes as
there are authors.

A plan is preferred to a state. A plan can be produced offline, before
anything exists, and its `configuration` section records which resource a
value is taken from. That is how an edge is found when the address is not
known until apply.

### 2. The graph is derived: nodes and edges are facts

- A **node** is a workload the rendered output describes: a Cloud Run service
  or job, a Kubernetes Deployment with its Service, a Knative Service.
- An **edge** is found two ways, both exact: a string the workload is started
  with holds another node's address, or the configuration says a value is
  taken from another node. *Amended 2027-01-01:* a value taken from a namespace
  makes none. An address in a cluster has its Service's namespace in it, and
  nothing answers at the namespace itself. A mapping says which resources are so
  (`report.dialled`). *Amended 2027-01-02:* nor does one taken from a job. A job
  serves nothing (§7), and its name is what an API starts it by. Which workload
  may start one is in its access rows.
- **Who may call** is read from access rows (an invoker IAM member), and
  **who can reach** from the exposure setting (Cloud Run `ingress`).

All of these are facts in ADR-0073's sense. A derived edge authorizes nothing.

### 3. cluster.toml holds intent, and may stop restating the graph

`cluster.toml` is where the operator says what must be true. It is not where
they copy out what is true.

An operator may still declare bundles and connections by hand, and everything
that works today keeps working. What changes is that they should not have to:

- **A bundle may be drafted from a node.** Name, ports and the workload's
  placement come from the rendered output.
- **A connection may be drafted from an edge.** The operator reviews it and
  commits it. Committing is the act that turns an observation into a
  declaration.
- **Intent is what only the operator knows**: the minimum strength an edge
  must have, that a service must not be reachable from outside, that nothing
  but one caller may reach a datastore.

The draft is a file the operator reads and commits. Nothing derived is ever
adopted on its own. That keeps ADR-0073's rule intact: a loose deployment
cannot grant itself access by being imported.

### 4. The same name is the same thing

A bundle and a derived node are the same workload when they have the same
name, exactly. Nothing else joins them: not an image, not a label, not a
similar name. Two nodes with one name resolve to neither. This is the rule
`inspect` already uses to compare declared connections with derived edges.

It is deliberately strict. A naming convention that differs between the cloud
and the local cluster will show up as "no workload named X", and the answer
is a declared alias on the bundle, added when a real case needs it, not a
looser match.

**Amendment (2026-11-19): the alias, per environment.** The real case came: a
service is `orders` on a developer's cluster and `orders-api-prod` in the
cloud, and the comparison could not be told they are one thing. A placement
row may now say what the bundle is called there:

```toml
[[bundles.placements]]
env = "prod"
kind = "cloudRun"
name = "orders-api-prod"
```

`inspect --env prod` matches a rendered resource to the bundle by that name,
and reports in bundle names. The rule of this section is unchanged: a name
still means one thing, and nothing is matched by likeness. What changed is
that the name is the one the operator stated for that environment.

- It is per environment because that is where names differ. Without `--env`
  there is no one name to take, and the report says so instead of picking.
- Within one environment a name means one bundle. Two bundles that would go
  by the same name there are refused when `cluster.toml` is read.
- It is for forwarded placements. A constructed one is named by cloister,
  after the bundle.
- It does not rename what cloister writes. A lowered manifest still names
  its objects after the bundle.

**Amendment (2026-12-01): a name that does not join is reported.** One system
deployed to two environments that name its workloads differently was checked
against a `cluster.toml` drafted from the other one. Nothing joined: every
workload was listed as having no bundle, and with no connection declared
there the report had no findings, so a clean report said nothing about
whether the two matched (#389). The alias above was the answer, but nothing
pointed to it. Now, with `--env`:

- **A bundle placed there that no workload is named for is unknown.** That is a
  bundle with a forwarded placement row for the environment and no workload of
  the name it goes by there. The finding names the bundle, the environment and
  that name, and says how to state another (`name` on the row). A constructed
  placement is not looked for, since cloister builds it and no input describes
  it. `inspect --json` carries it as a finding about a placement
  (`FindingSubject.placement`, InspectReport 1.3). *Amended 2027-01-01:*
  anything of that name had counted as the bundle: a Kubernetes Service, a
  namespace, a database. None of them runs anything, so only a workload counts
  now. A connection to a bundle whose workload is not in the inputs says so, and
  who a caller runs as is read from its workload alone. Nor is a dial to a
  database that has a bundle's name one to the bundle: a target may name a
  database that Cloud SQL runs ([ADR-0069](0069-declared-connections.md) §1).
- **An environment `cluster.toml` places nothing in is unchecked.** No bundle
  has a row for it and no connection a target, so no workload could be
  matched to one. The report says so, instead of listing every workload as
  having no bundle and finding nothing.

Nothing is matched by likeness: the report names what it looked for, and
the operator states the name.

**Amendment (2026-12-04): a name is per environment; what runs is the
bundle's.** A system that lives in GCP is also started on a kind cluster. Its
workloads are called one thing in GCP (`server-prod`) and another on kind
(`server`), and nothing derives one name from the other. What each one runs
(its image, command, arguments, env and ports) is the same in both, and that
is the bundle, declared once. Four decisions follow.

1. **A join stays a declared name. A value is never a key.** Two workloads
   that run the same image with the same arguments are not one workload: a
   canary, a replica in another region, or a second job on one image share
   every value. Joining by values would be the likeness match this section
   refuses. So a resource is still matched to a bundle by the name the bundle
   goes by in that environment, and that name is the one its placement row
   states (amendment of 2026-11-19). Two things were wrong at that join, and
   are fixed:
   - **Where a bundle goes by another name, its own name is not it.** A
     resource called `orders` in an environment where the bundle `orders`
     goes by `orders-api-prod` was still matched to the bundle, so in that
     environment one name meant two things. It is now a workload with no
     bundle, and the report says the name the bundle goes by there.
   - **A connection end that is not found is named both ways**: `no resource
     named "payments-prod" (what "payments" is called in "prod")`.
2. **The draft is told the names: `--bundle <workload>=<name>`.** A draft
   named each bundle after the workload, so a bundle drafted from GCP was
   called `server-prod` on kind as well, or was renamed by hand, which lost
   the join. Now the operator says what a workload is drafted as, as
   `--container` names a container:
   - The bundle takes that name, and everything the draft writes uses it:
     connections, env bindings, the second placement's manifest.
   - The workload's own name is written as `name` on the bundle's `--env`
     placement row, so the draft checks clean against the plan it came from.
   - It is repeatable, once per workload, and taken only with `--draft`. It is
     refused, never ignored, when it names a workload the inputs do not draft
     (with the reason it is not drafted), a name that is not a DNS label, or a
     name another workload is drafted as. Every refusal is listed at once,
     with `--container`'s, and nothing is printed.
   - A workload whose own name is not a DNS label was left out of a draft.
     It can now be drafted under a name the operator gives, and the header
     says so.
   - Nothing derives a name. A naming rule per environment (a prefix or a
     suffix, as Kustomize's `namePrefix`) is the convenience this section
     declines. It is not decided here, and waits for a case that a name per
     workload does not serve.
3. **What a workload runs is the bundle's, in every placement.** *Built.*
   With `--env`, the workload a bundle joins there is compared with it by
   field, exactly. Each finding names the bundle, the workload, the
   environment and the field:
   - **`placement` and `runs`**: the kind the placement row names, against
     the kind the inputs describe, and whether each runs as a service or a
     job.
   - **`image`**: by digest where both sides give one, wherever each side's
     registry is, since a registry path is per environment and a digest is
     not. A digest the lock pins (ADR-0083) is the bundle's. Without a
     digest on both sides, the same reference is evidence and a different one
     is `unknown`, never `contradicted`.
   - **`command`**: the command and arguments, as the two would start on the
     workload's platform from the same image. A start that sets both is the
     whole argv: `command = ["/app", "serve"]` with `args = ["--x"]` is
     `command = ["/app"]` with `args = ["serve", "--x"]`. The rest take
     something from the image: arguments alone follow the image's
     entrypoint, neither runs its entrypoint and arguments, and a command
     alone is followed by nothing or by the image's own arguments, by the
     platform. Cloud Run's reference says the image's CMD "is used if this is
     not provided" of `args`, and does not say what a `command` without them
     runs ([v2](https://docs.cloud.google.com/run/docs/reference/rest/v2/Container)).
     The image's entrypoint and arguments are not in these inputs, so two
     starts are `evidenced` only where they are the same for any image and
     either reading, `contradicted` only where they differ for every one, and
     `unknown` otherwise. A command of two words and no arguments is then not
     known to be a command of one and an argument; a bundle's `entryPoint` is
     one word, so the draft writes it that way and says so. On cloister's
     side, every placement lowers a bundle's start the same way (`startOf`):
     `entryPoint` replaces the image's entrypoint and its arguments, and
     `args` follow it, or, with none, replace the image's arguments.
   - **`env`**, row by row, by name: the same text; the same secret, by name
     and by the key or version it reads; or, for a row bound to a
     connection, the whole address of the workload that connection's target
     is in that environment, with the same path. A row that names no key or
     version of its secret reads `latest`, as every placement lowers it; a
     workload that names none reads its platform's, which Cloud Run's
     reference does not state, so that is `unknown`, and the draft says so
     where it writes such a row. A variable the workload sets and the bundle
     does not is `undeclared`. One the bundle sets and the workload does not
     is `contradicted` only where the mapping says a container's env list is
     the only place a variable is set (`env.only`). Cloud Run's reference
     says so: its v2 Container has no field but `env` that sets one, and its
     v1 Container's `envFrom` is "Not supported by Cloud Run"
     ([v2](https://docs.cloud.google.com/run/docs/reference/rest/v2/Container),
     [v1](https://docs.cloud.google.com/run/docs/reference/rest/v1/Container)).
     A Kubernetes container may set one from a ConfigMap or a Secret as a
     whole, so there it is `unknown`. So is one the platform sets itself,
     which no plan lists: the mapping names those (`env.platform`) from
     [Cloud Run's container contract](https://docs.cloud.google.com/run/docs/container-contract),
     `PORT`, `K_SERVICE`, `K_REVISION` and `K_CONFIGURATION` for a service,
     and `CLOUD_RUN_JOB`, `CLOUD_RUN_EXECUTION`, `CLOUD_RUN_TASK_INDEX`,
     `CLOUD_RUN_TASK_ATTEMPT` and `CLOUD_RUN_TASK_COUNT` for a job. The
     contract adds `PORT` to a service's ingress container only, and a
     service's bundle is that container (decision 4). *(Since 2027-01-01 a
     declared `PORT` is held to the port the workload is served on: the
     amendment of that date.)* A variable set twice in one container is
     `unknown`.
   - **`port`**, by number, and by protocol where the inputs declare one.
     *(Since 2027-01-01 by what carries it: Cloud Run and Knative say which
     version of HTTP a port is served as, `http1` or `h2c`, and gRPC and MCP
     are spoken over HTTP.)* A provider's default port, where the workload
     declares none, is said to be assumed. A port the bundle listens on and
     the workload does not declare is `contradicted` only where the mapping
     says the platform serves a container on the ports it declares and no
     other (`ports.only`).
     Cloud Run's reference says of a container's ports, "Only a single port
     can be specified" (v2 and v1). Elsewhere a container may serve a port it
     does not declare, so it is `unknown`.

   A difference is `contradicted`, a value the bundle does not hold is
   `undeclared`, and anything the inputs do not show exactly is `unknown`: a
   value known only after apply (ADR-0073), one marked sensitive, a secret
   whose name or key is taken from elsewhere, or a row bound to a connection
   that has no target there, or whose target has no workload in these inputs.
   *(Since 2027-01-01 a secret is the one the document names, wherever its name
   is taken from: the amendment of that date.)*
   A finding names the field, never the value: an argument or an env value
   may hold an address or worse, and the report is printed. Tests hold that
   no value reaches the text or the JSON.

   **The draft and the check read env once.** One function reads a
   workload's env for both, so a draft checks clean against the plan it came
   from, except for what its notes name. The draft writes a constant the
   configuration writes as `value`; the whole address of one workload,
   wherever it came from, as a connection (and `path`); a secret reference as
   `secret`; and a reference to exactly one workload whose value the plan
   does not show as a binding to it, without a path. It writes nothing else.
   A value taken from a variable may differ by environment, so it is left
   out, with the reason, and the check reports it `undeclared` until the
   operator declares it.

   **A configuration that cannot be paired with its containers is not read
   for env.** The plan gives each container's values, and the configuration
   how each was written. They are paired only where every list on the way
   holds as many rows in both, in an order both keep. A `dynamic` block,
   which a plan's configuration does not show, breaks that, and a configured
   row in the same place may then be another container's. So env is read from
   the plan's values alone, and the draft says so.
4. **Which container is the bundle is per placement.** *Built.* A value check
   compares a bundle with one container, so its placement row says which:
   `container = "main"`. The draft writes it when the operator names one
   (`--container`), and nothing for a workload of one container, which needs
   no name. Where the platform says which container serves, the row may name
   only that one. A workload of several containers and a row that names
   none leaves the container `unknown`, and nothing else is compared; a name
   the workload runs no container of, or not the one that serves, is
   `contradicted`. Containers the plan withholds leave it `unknown`. Only a
   placement something else builds takes the field: a placement cloister
   constructs runs the bundle as its only container, and refuses a
   `container`. This amends the line in §7 (amendment of 2026-12-03) that
   the check does not need the choice: edges do not, and values do.

Two fields were not decided here, because the bundle did not hold them. A
secret named differently in each environment is decided by the amendment of
2026-12-05 below. CPU and memory limits are decided by ADR-0088: the bundle
declares them once, and the check holds each workload to them. A variable the
platform sets is the platform's, not the bundle's, so it is reported
`unknown` (decision 3) and not compared. *(Since 2027-01-01 a declared `PORT` is
compared: the amendment of that date.)*

A bundle that runs workerd is not started with variables for its Workers'
connections: a Worker reads none. Each binding that leaves the bundle's
workerd is given its address on workerd's command line, and the check
holds each address under the field `binding`
([ADR-0075](0075-one-graph.md) §15, 2026-12-08).

The drafted kind smoke runs all four (`task smoke:lowered-drafted`). GCP
calls four of its workloads `<name>-prod`, and the fifth what kind calls it.
The draft names each and names batch's container, and the check joins by
GCP's names and fails on any `undeclared` or `contradicted` finding. Every
edge and every field it compares is evidenced, except the server's URL in
each of its three callers, which the plan knows only after apply. The test
that runs in `task lint` (`cli/test/cluster/lower.test.mjs`) pins exactly
those three unknowns. Everything lowered for kind is named after the bundle.

**Amendment (2026-12-05): a secret's name is per environment too.** A secret
is named by what holds it, and two platforms may not share a name. Cloud
Run's reference names a secret in another project
`projects/{project}/secrets/{secretName}`
([v2](https://docs.cloud.google.com/run/docs/reference/rest/v2/Container#SecretKeySelector)),
and a Secret Manager ID "can contain uppercase and lowercase letters,
numerals, and the hyphen (`-`) and underscore (`_`) characters"
([Secret Manager](https://docs.cloud.google.com/secret-manager/docs/reference/rest/v1/projects.secrets/create)).
Lowering for Kubernetes writes a Secret's name only where it is a DNS
subdomain, so it refuses the first form, and the second wherever it holds an
uppercase letter or an underscore. What is read differs as well: Cloud Run
reads a version, which "Can be 'latest' for the latest version, an integer for
a specific version, or a version alias" (v2), and a Kubernetes Secret is read
at a key. Where the two differ, one name and one key on the env row could not
hold in both: a system in GCP and on kind was either contradicted by
`inspect --env` in GCP or refused when lowered for kind.

A secret is now named per environment as a bundle is (amendment of
2026-11-19). The env row says what the bundle reads wherever its placement
says nothing, and a placement row may say, per variable, what the secret is
called there and which key or version is read:

```toml
[[bundles.placements]]
env = "prod"
kind = "cloudRun"
name = "orders-prod"

[[bundles.placements.secrets]]
variable = "DB_PASSWORD"
secret = "projects/shop-prod/secrets/DB_PASSWORD"
secretKey = "3"
```

What the row leaves empty is the env row's. Each row names one of its
bundle's env rows that reads a secret, once per placement, and changes the
name, the key, or both. Any other row is refused when `cluster.toml` is read,
and the refusal names it: one that names no variable, a variable the bundle
does not declare or that reads no secret, one named twice, or one that
changes nothing. Only a forwarded placement takes these rows, since compose,
a microVM and a Worker each refuse a secret row. (Compose takes them for the
gateway's host, by the amendment of 2026-12-09. A forwarded placement's may
name a variable that reads no secret elsewhere, by that of 2026-12-31.)

Lowering for Kubernetes and Knative, the placements that lower a secret row,
and `inspect --env` read a secret's name and key through one function
(`secretIn`), so a name means one thing in an environment wherever it is
read. A key the placement does not name is the env row's, or `latest` where
the row names none (`secretKeyOf`). `inspect` says whether it held the
workload to the env row or to its placement, and a value finding names the
variable, never its secret. A row whose secret holds a connection's address
is named the same way, so the report of that declared edge names the secret
as the environment calls it.

The draft writes the name and version the plan gives on the env row, so a
draft checks clean against the plan it came from. Where that name or version
cannot be a Kubernetes Secret's name and key, lowering for Kubernetes refuses
it, and the refusal says that a `[[bundles.placements.secrets]]` row gives
what the secret is called in that environment.

**Amendment (2026-12-09): compose gives the gateway's host a secret.** The
gateway's configuration holds the platform's own keys. Two are secrets,
`RECEIPT_SIGNING_KEY` and `INTERLACE_DISCLOSURE_HMAC_KEY` (gone since
2026-12-27: [ADR-0007](0007-interlace-substrate.md)), and its config takes
each from its host's environment
([ADR-0090](0090-the-gateway-runs-what-its-cluster-directory-declares.md)
§5). Compose refused every secret row, so under compose such a key was a
literal, written into `cluster.toml` and the compose file, or absent.

Compose now takes a secret of the gateway's host from a variable of the
environment it runs in. The env row is written `NAME=${VARIABLE:?message}`:
the file names the variable and holds no value, and compose takes the value
from the environment `compose` runs in or the `.env` file beside the compose
file, and refuses to start while the variable is unset or empty
([Compose spec](https://github.com/compose-spec/compose-spec/blob/main/spec.md),
Interpolation). The file's header names each variable, the secret it holds,
and the rows that read it.

- **The variable is what compose calls the secret** (`secretIn`): the env
  row's `secret`, or the one a `[[bundles.placements.secrets]]` row on the
  compose placement gives. A variable holds one value, with no key or
  version. So a compose placement's row that sets `secretKey` is refused when
  `cluster.toml` is read, and the emitter refuses, naming the row, an env row
  that reads another key than the default with no placement row naming its
  variable, a name that is not a variable's, and one variable read for two
  secrets or for one at two keys.
- **Only the gateway's host.** Any other bundle's secret row is still refused
  under compose. A bundle holds no credential: the vault injects one on its
  way out ([ADR-0081](0081-cloister-is-a-core-drivers-and-features.md) §2,
  [ADR-0082](0082-one-credential-injection-applied-by-the-vault-as-declared.md)).
  The gateway's host runs that boundary, and its keys are its configuration.
  `task serve:local` and a Cloudflare deployment already give them to it from
  its environment.
- **`down` needs no secret.** Compose reads the whole file before every
  command, `down` among them, and refuses while a variable it requires is
  unset. Taking the cluster down starts nothing, so `cloister cluster down`
  gives compose each such variable as a text that says it is not read. The
  file writes a required variable only in a service's environment, and
  `requiredVariables` refuses one anywhere else, so what compose builds for
  `down` does not depend on the value. Before it starts compose,
  `cluster up` reads only each service's image and the project's name from
  the file, which hold no variable.
- **What it does not give.** The value is a variable of the container, so
  the engine records it, and `docker inspect` shows it to whoever may ask the
  engine. Compose's own `secrets` element mounts the value as a file instead,
  but the gateway's config reads a variable (ADR-0090 §5), and reading a file
  is a change to that section.
- A microVM still refuses a secret row: a launch plan carries none, and the
  only credential path into a guest is the vault (confinement/v1 §5).

`task smoke:compose-up-images` runs it against a real engine: `up` without
the variable is refused by compose and starts nothing; the container is
given the value from the shell, or from the `.env` file, with a `$` in it
kept as written; and `down --destroy` takes the cluster down without it.

**Amendment (2026-12-19): a run on this host reads the variable compose
reads.** Two launchers run the compose env's bundles as processes of this
host, outside a placement (`hostTarget`,
[ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md)
§5). Neither read a secret as compose does.

- `task serve:local` gave workerd a secret from the shell's variable of the
  env row's name. Compose reads the variable the secret names. So a row `KEY`
  that reads the secret `GATEWAY_KEY` was read from `KEY` by one and from
  `GATEWAY_KEY` by the other, and a `[[bundles.placements.secrets]]` row that
  names the variable was read by compose alone. With the variable unset, the
  gateway started without a key it declares, where compose refuses to start.
- `task cluster:dev` set a row that reads a secret to no value: its plan
  printed `NAME=undefined`, and the process was started without it. A row
  compose refuses, a secret on any bundle but the gateway's host, started
  that bundle all the same.

One function now names the variable, `secretVariables`
(`cli/lib/cluster/compose-placement.mjs`). It is the rule of the amendment of
2026-12-09, moved out of the emitter, which reads it as before.

- **`task serve:local` reads it.** Each secret of the gateway's host is the
  value of that variable in the shell, set in workerd's environment under the
  row's name, which the config reads (ADR-0090 §5). The run stops while one
  is unset or empty and names each, in the line the compose file's header
  gives it, because compose refuses that shell too. It reads the shell alone.
  The `.env` file beside the compose file is compose's own, in a format its
  parser defines, so this run does not read it: a second reader would be a
  second dialect. A contributor who keeps one exports it.
- **`task cluster:dev` stops where `cloister cluster generate` does**, at a
  row the rule refuses, with the same refusal. It runs the gateway's host
  through `wrangler dev`, which gives a Worker no variable of its own
  process and takes a secret from `.dev.vars`, under the row's name
  ([config sources](../reference/config-sources.md)) *(amended 2026-12-22,
  [ADR-0042](0042-turnkey-harness-dev-run.md): from `.env.local`, the one
  file the launcher names it)*. So the launcher gives
  no secret and reads no secret's value, and its plan names each such row
  with the variable compose reads. That is still a second source for the
  value. Running the gateway there on the rendered config, as
  `task serve:local` does, ends it
  ([ADR-0075](0075-one-graph.md), "Not done").
- **What a process of this host has beneath its rows.** workerd on the
  rendered config is given nothing else of the shell's, because that config
  reads its environment as configuration
  ([ADR-0013](0013-slice-grant-enforcement.md)). Every other program the dev
  launcher starts (`wrangler`, `mache`, `rsry`) is a program of this host,
  found on its `PATH`, and keeps the host's environment beneath its declared
  rows, as a container keeps its image's. A list of the variables such a
  program may keep would be a guess at each program. A declared row is set
  over the shell's variable of its name.

`dev/test/serve-local.test.mjs` gives one cluster and one shell to
`serveEnvironment` and to the compose file, read back by compose's own
interpolation, and holds the two to the same values and to the same
refusals. `dev/test/cluster-dev.test.mjs` starts the launcher: each process
holds its declared rows over the shell's, the gateway's host holds no secret
row, the plan holds no value, and a row compose refuses stops the run.

**Amendment (2026-12-31): a variable may be a secret in one environment alone.**
A secrets row could name only a variable whose env row reads a secret. A
password is often text on a developer's machine and a secret in the cloud, and
compose and a microVM give an ordinary bundle no secret. So no declaration could
say both. With `secret` on the env row, compose refused the cluster. With
`value`, lowering wrote the text into the Kubernetes manifest, and
`inspect --env` found a workload that reads the secret `contradicted`.

On a forwarded placement a secrets row may now name any of its bundle's
variables:

```toml
[[bundles.external.env]]
name = "DB_PASSWORD"
value = "postgres"          # wherever a placement says nothing

[[bundles.placements]]
env = "prod"
kind = "kubernetes"
manifest = "orders.yaml"

[[bundles.placements.secrets]]
variable = "DB_PASSWORD"    # here it is read from a secret
secret = "orders-db"
secretKey = "password"
```

- **The env row says what the variable is wherever its placement says nothing**,
  as it does for a secret's name. The placement's row must name the secret,
  since the env row has no name for it.
- **One function says where a variable's value comes from in an environment**
  (`envSource`). Lowering, `cluster k8s` and `inspect --env` each ask it. A
  workload that reads a secret where the declaration has text is still
  `contradicted`, and the report says that no row declares it.
- **A variable bound to a connection may be read from a secret too.** The secret
  then holds that connection's address, as `secret` beside `connection` says on
  an env row (§7).
- **No text differs by environment.** A variable is given the text its env row
  declares, or a secret, and what a secret holds is its environment's own.
- **Compose and a microVM take no such row.** Compose gives a secret to the
  gateway's host alone, whose env row says that it is one. A Worker's binding is
  no variable: its address is on workerd's command line
  ([ADR-0075](0075-one-graph.md) §14), so a row that names one is refused.

A value on the placement row was the other way to say it. It would let any text
differ between a kind cluster and the cloud, and finding such a difference is
what the comparison is for (decision 3 above).

**Amendment (2027-01-01): what a manifest starts its bundle with is held too.**
Decision 3 above says that what a workload runs is its bundle's in every
placement. `inspect --env` holds a plan to that, and nothing held a manifest.
`cluster lower` never overwrites one. So what `cluster.toml` gained after a
manifest was written, an argument, a variable or a limit, reached no manifest,
and no command said so.

`cluster k8s` now makes, of each bundle's manifest, the comparison that
`inspect --env` makes of a plan's workload. **What `cluster.toml` declares a
bundle is started with, its manifest states. What a manifest adds is its
operator's.**

- **Which workload and which container.** The rule is decision 4's. A manifest's
  only workload is its bundle's, whatever it is called, and of several it is the
  one with the name that the bundle has there. Its container is the only one,
  the one that the placement row names, or on Knative the one with a port. Where
  that leaves more than one, or none, a note says so and what to write.
- **Refused, by the field and before anything is written.** A workload that runs
  to completion where its bundle does not, or the other way round. An image of
  another digest than its bundle's, whatever registry each names. A command, an
  argument, a variable or a limit that is declared and is not there, or is there
  and differs. A secret read from another Secret or key. An address that is not
  the one its connection is dialled at.
- **A note, which `--fail-on unknown` refuses.** Whatever a manifest does not
  show: a variable that a field of the pod gives, text that kubelet fills in
  from one that is not shown, which image a tag names. A command or arguments
  that `cluster.toml` does not declare are a note too, since they take the place
  of the image's own.
- **Not said.** A variable, a limit or a container that the manifest adds.
  ADR-0070 §2 leaves those to its operator.
- **What differs by environment has a name in `cluster.toml`**: a secret by a
  row of the placement, and an address by its connection (§7). Where a manifest
  reads a secret, or holds an address, that `cluster.toml` has otherwise, the
  refusal prints the row or the token to write there. A text that is to differ
  for another reason is not the bundle's. Its row comes out of `cluster.toml`,
  and each manifest states its own.
- **Less than a bundle needs is said, and not refused.** A manifest that keeps
  back what `needsRoot` asks for
  ([ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md)
  §11) loosens nothing. What it keeps back is printed, with the
  `securityContext` that gives it.

One module makes the comparison for both commands
(`cli/lib/cluster/bundle-start.mjs`), so each says of a workload what the other
does. As in a report of `inspect`'s, no argument and no variable's text is
printed.

Rejected:

- **Write the manifest again.** It is its operator's file, and may hold what no
  bundle declares. One that nobody has edited is removed and lowered again.
- **Compare it with what `cluster lower` would write now.** An operator's
  manifest says the same in other ways: a ConfigMap in place of a text, another
  name of the same Service, `0.25` for `250m`.
- **Note each difference, and write the files.** A bundle would then start
  otherwise in one environment, with a line of output to say it. A need that a
  placement does not meet is refused by name
  ([ADR-0081](0081-cloister-is-a-core-drivers-and-features.md) §2).

Held by `cli/test/cluster/manifest-starts.test.mjs`. It takes each field of the
schema that a bundle may gain, so a new one is decided there.

**Amendment (2027-01-01): a variable is held to what a document shows of it.**
Decision 3 left a secret `unknown` where the configuration takes its name from
elsewhere, since another environment may give another. What a secret is called
in each environment is declared now (amendments of 2026-12-05 and 2026-12-31),
and a report is of one environment. So a variable is held to the secret that the
plan or the state names, and not to how the configuration writes it.

What the two show was recorded for each way a variable may be given
(`test/fixtures/terraform/google-variables`, `kubernetes-variables.tf`), with
OpenTofu 1.10.7: a plan made before anything was, and the state after it. The
Google provider (6.50.0) applied it to a program that answers as Google's API
does, and the Kubernetes provider (2.38.0) to a cluster.

- **A row names its secret, wherever the configuration takes that name from**: a
  variable, a local value, another resource. So it does in a module and in a
  `dynamic` block, of which a plan's configuration shows nothing, and in a
  state, which has no configuration. *(Since 2027-01-02 what a module writes is
  read: ADR-0073, the last amendment of that date.)* The variable is held to
  that secret, at its key or version. A name known only after apply, or marked
  sensitive, is `unknown`, and the finding says what it is taken from.
- **A row with no text is empty, unless something else gives its value.** A
  provider writes an empty text for `value = ""`, for `value = null`, for a row
  with its name alone, and for a value read from a secret. What tells the last
  from the others is the block that names the secret. A value that a ConfigMap
  or a field of the pod gives is `unknown`, as it was.
- **A secret of the workload's own project has two names**: its ID, and
  `projects/{project}/secrets/{secretName}`
  ([v2](https://docs.cloud.google.com/run/docs/reference/rest/v2/Container#SecretKeySelector)).
  Terraform has the second as the `id` of a secret it makes. The two are one
  secret's, and a name in another project is another's. A project may be given
  by its number as well. Where the inputs do not show whose number that is (the
  next amendment), such a name is `unknown` beside one that has a project's ID,
  or no project.
- **A service of the API's first version may give a secret a name of its own.**
  "If the secret is in another project, you must define an alias", in the
  annotation `run.googleapis.com/secrets`
  ([v1](https://docs.cloud.google.com/run/docs/reference/rest/v1/Container)).
  The variable is held to the secret that the alias stands for, so
  `cluster.toml` names that secret and never the alias. Where the annotation is
  withheld, any name may be an alias, and the variable is `unknown`. Where the
  configuration has no block for annotations, the plan knows that whole block
  only after apply. That there is no alias is then assumed, and the finding says
  so, as one on a default port does. A `dynamic` block whose rows are not known
  yet looks the same.
- **A declared `PORT` is held to the port the workload is served on.** "Cloud
  Run injects the PORT environment variable into the ingress container"
  ([container
  contract](https://docs.cloud.google.com/run/docs/container-contract)). It is
  the one port the workload declares, or the provider's default, which the
  finding says is assumed. The other variables that the platform sets are in no
  document, and stay `unknown`.
- **The draft writes the name that a secret has in the document.** A secret of
  the workload's own project is written by its ID. Where the configuration does
  not write the name out, another environment may give another. A note says so,
  and names the row that declares it, `[[bundles.placements.secrets]]`. A text
  that is taken from a variable is still left out. No placement row gives a
  variable another text, so one that differs by environment is not the bundle's.

Rejected:

- **Draft no name that may differ.** The plan shows it, and the operator would
  look each one up. Where it differs, one row says so.
- **Compare the names as text.** A secret taken from the resource that makes it
  goes by its full name in the plan. A `cluster.toml` that names it by its ID
  would be contradicted.

Held by `cli/test/facts/variables.test.mjs` over the recorded documents, and in
CI by the `lowered-cloud-run` job, over a state that the provider has just
written.

Not built: reading what the secret's own resource shows, in the same plan. Its
ID is known before it is made.

**Amendment (2027-01-01): an address says which Cloud Run service it is of.** A
first plan has no address of a service that it makes, so a connection given by
one was `unknown` until the first apply. Google gives a service two. One has a
part that Google chooses. The other "lets you predict the service URL before the
service is created" ([HTTPS
requests](https://docs.cloud.google.com/run/docs/triggering/https-request)), and
`cluster lower` writes it for two services that call each other
([ADR-0070](0070-placements-and-channel-strength.md) §2):

```
https://[TAG---]SERVICE_NAME-PROJECT_NUMBER.REGION.run.app
```

So that address says which service is meant: the one of that name, in that
region, of that project. A plan shows all three of each service in it. But it
names the project by its ID, and the address has its number.

What a plan and a state show of the two was recorded
(`test/fixtures/terraform/google-addresses`, `google-project`), with OpenTofu
1.10.7 and Terraform 1.17.3, each with versions 6.50.0 and 8.12.0 of the Google
provider. They applied it to a program that answers as Google's API does.

- **A number is a project's where the inputs show both of its names.** A
  `google_project` has its ID and its number: one that the configuration looks
  up (`data "google_project"`) in the first plan, and one that it makes once
  that is made. So does a service that is made: it gives its project's ID, and
  its own address has the number. Nothing else is taken for one: a variable that
  is called `project_number` does not say whose number it is.
- **A service of these inputs is found by that address before it is made**, as
  it is by the ones that it has after. The connection is `evidenced`, the
  variable or the argument is held to it, and a draft connects the two.
- **What the inputs do not show is said.** Where they do not give the number of
  a service's project, or its region, an address may be that service's or
  another's. Then the connection and the variable are `unknown`, and the finding
  says what is missing. A service of several regions has none of its own: its
  location is `global` ([multiple
  regions](https://docs.cloud.google.com/run/docs/multiple-regions)).
- **An address of another service is another's, though that one has the same
  name**, in another region or another project. A variable that is bound to the
  bundle is then `contradicted`.
- **A service that is not in these inputs is listed, and not judged.** The
  report says which one is dialled, and by what. Another configuration may make
  it, and `cluster.toml` has no way to declare it yet. A database has one
  ([ADR-0069](0069-declared-connections.md) §1), so a call to one that is not
  declared is `undeclared`. *(Since 2027-01-02 a service has one too, and a call
  to it is judged: the second amendment of that date.)*
- **The two names of a secret are compared by the same knowledge.** One of them
  may have the number of its project in it. Where the inputs show whose number
  that is, the two are one secret's or they are not.

Rejected:

- **Take the service of that name and region for the one that is dialled.**
  Another project may have one too, as in the recorded configuration.
- **A field of `cluster.toml` for the number of a project.** The plan shows it
  where the configuration has the project, and a number that is written by hand
  may be another's.

Not read:

- an address with a traffic tag, which leads to the revision that has the tag.
  Google's rule for a name does not keep `---` out of one
  ([services.create](https://docs.cloud.google.com/run/docs/reference/rest/v2/projects.locations.services/create)),
  so where the tag ends is not always known;
- that a service has its addresses turned off (`default_uri_disabled`), or which
  regions one of several has (`multi_region_settings`). Version 6.50.0 of the
  provider, whose schema cloister keeps, has neither.

Held by `cli/test/facts/cloud-run-addresses.test.mjs` over the recorded
documents.

**Amendment (2027-01-02): a connection is `evidenced` where a call gets there.**
Until now the document only had to give the caller its target's address, which
does not say that a call gets to it. A Cloud Run service whose `ingress` is
internal takes only what comes by its project's network: "When calling from
Cloud Run or App Engine to a Cloud Run service that's set to "Internal" or
"Internal and Cloud Load Balancers", traffic must route through a VPC network
that's considered internal"
([ingress](https://docs.cloud.google.com/run/docs/securing/ingress)). A
database's private address is in a network too. What a program sends goes by one
only where its own `vpc_access` says so. On a kind cluster each such call gets
there, so nothing shows before the system is in Google Cloud that the setting is
missing.

Now such a connection is `unknown`, and the finding says what is missing:

| What the caller sends by a network | To a service that keeps to its network | To a database's private address |
|---|---|---|
| nothing: it is in none | `unknown` | `unknown` |
| what goes to a private address | `unknown` | `evidenced` |
| all of it | `evidenced` | `evidenced` |
| the inputs withhold it | `unknown` | `unknown`, or `evidenced` where they show that it is in one |

What a plan and a state show of the setting was recorded
(`test/fixtures/terraform/google-networks`), in each way that a service, a job
and a service of the first API version may write it, with OpenTofu 1.10.7 and
Terraform 1.17.3, each with versions 6.50.0 and 8.12.0 of the Google provider.
They applied it to a program that answers as Google's API does. The findings are
the same for all four.

- **The mapping says what puts a workload in a network**
  (`report.bundle.network`), what each value of its setting sends by it, and
  what the setting is where it is not written: "If not provided, it defaults to
  PRIVATE_RANGES_ONLY"
  ([VpcAccess](https://docs.cloud.google.com/run/docs/reference/rest/v2/VpcAccess)).
  The first API version has the same in annotations.
- **What the target takes is read already.** A service's exposure says that it
  is not reached from outside, or that cloister does not read how it is. Where
  the inputs do not state it, or withhold it, no call is held to it. Of a
  database the mapping says which address is a private one. A program that is
  given the database in another way too, by its public address, its socket or
  its connection name, is not held to that one.
- **It is `unknown`, and never `contradicted`.** A program may be given an
  address that something else calls for it: what Cloud Tasks and Cloud Scheduler
  send, in the service's own project, is taken as internal. And where the
  network's name server gives a service's name a private address, what goes to
  private addresses gets there ([private
  networking](https://docs.cloud.google.com/run/docs/securing/private-networking)).
- **A first plan says what the state does.** It has no address of a database
  that it makes. Its configuration names the attribute that a text is taken
  from, and that is read now.

Not read: whether the two are in one network; whether the caller's subnetwork
has Private Google Access; the network's firewall rules and its name server; and
what a workload on Kubernetes sends.

Rejected:

- **`contradicted` for a caller that is in no network.** It would stop a plan
  that is right, as above.
- **A field of `cluster.toml` for it.** What a caller needs follows from what it
  calls, and `cluster lower` writes it
  ([ADR-0070](0070-placements-and-channel-strength.md) §2).

Held by `cli/test/facts/networks.test.mjs` over the recorded documents.

**Amendment (2027-01-02): a call to a service that another configuration makes
is judged.** A connection may reach such a service now
([ADR-0069](0069-declared-connections.md) §1, amendment of this date), so a call
to one is held to `cluster.toml` as any other is. Until now it was listed.

What a plan and a state show of a service that the configuration looks up was
recorded (`test/fixtures/terraform/google-looked-up-services`), with OpenTofu
1.10.7 and Terraform 1.17.3, each with versions 6.50.0 and 8.12.0 of the Google
provider. They applied it to a program that answers as Google's API does. The
findings are the same for all four.

- **A program calls such a service where it is given an address of it:** the one
  that has its project's number, either one where the configuration looks the
  service up, or, in a plan, what the configuration takes of such a lookup. The
  service is known by its name, its region and its project.
- **The connection that names it is `evidenced`, if the call gets there.** A
  lookup shows the service's ingress too, so the amendment above holds of it.
  Where the inputs do not give one of the three parts, the service may be
  another. Then the connection is `unknown`, and the finding says what is
  missing. So it is where `cluster.toml` has the ID of a project, and an address
  with its number is all that the inputs show. `cluster.toml` can have the
  number too.
- **A call that no connection reaches is `undeclared`.** It is not where a
  connection may reach it: one to a service, or to a bundle that has the
  service's name here, that these inputs do not show to be another. A service of
  that name in another region or another project is another one. Where a plan
  does not have the name yet, the region and the project are compared alone.
- **Two calls are still listed alone:** one from a program that does not run on
  Cloud Run, which has no way to declare it, and one that may be to the caller's
  own address.
- **What is given for the connection is held to the service.** The address of
  another one is `contradicted`, whichever of the two is made here.
- **A service that is made here is that one, looked up or not.** One file may
  make it, and another look it up.

Rejected:

- **Take a service that is looked up for the bundle of its name.** Another
  team's service may have a bundle's name, in another project.
- **List each service that is looked up**, as the configuration's own are. It is
  none of its workloads: nothing places it, and no bundle describes it.

Held by `cli/test/facts/looked-up-services.test.mjs`,
`drafted-services.test.mjs` and `cloud-run-addresses.test.mjs`, over the
recorded documents.

**Amendment (2026-11-19): who may call a target is compared too.** A provider
enforces an edge with an access row: "this principal may invoke that
service". The report already listed those rows. It now holds them beside the
declared connections, matching a row to a caller by the caller's OWN
identity (the service account the plan says it runs as), never by a name
that looks alike.

One limit decides how far this goes. A document shows who is granted. It
cannot show that nobody else is: a grant may be made in another module, at a
wider scope, or by hand. So:

- a row naming the caller's identity is **evidence** for the connection;
- a row granting everyone **contradicts** a private connection. *Amended
  2027-01-01:* it is evidence for one into a port that `cluster.toml` lets
  callers of any kind reach (`expose = "edge"`), since that is what it says;
- a row for a workload with no declared connection is **undeclared**. *Amended
  2027-01-02:* where the target is a job, the finding says that `cluster.toml`
  has no way to declare it yet, since a connection reaches a port and a job
  serves none;
- no row is **unknown**. It is never read as "refused".

For the same reason an evidenced row does not raise the edge's strength. A
strength is what stops an undeclared caller, and a plan cannot show that.
The edge stays `none` in `cluster graph`, with this as the reason a reader
can check for themselves.

**Amendment (2026-11-26): a grant is read with its condition, and a binding
grants each member.** A provider's grant may be made under a condition: an
IAM condition holds only while its expression is true, a deadline for
instance. Member rows were read without it, so a grant that holds until next
week was evidence that the caller may call the target. Now:

- **A grant made under a condition is not evidence that it holds.** Cloister
  does not evaluate a condition, so a connection whose caller is granted only
  under one is unknown, and says so. A public grant under a condition still
  opens the target, and is reported as contradicting, with its condition
  named. A condition whose fields the document withholds is still a
  condition.
- **A binding grants its role to each of its members**, as a member row does
  to its one. Its members are read whole or not at all.
- **The report shows a grant's condition**, and `inspect --json` carries it
  (`AccessRow.conditional`, InspectReport 1.2).

A mapping says where a grant's condition is (`access.condition`, a block the
entry reads the presence of) and where a binding's members are
(`access.principals`).

### 5. Checking comes before drafting, and drafting before lowering

In order, each useful without the next:

1. **Check.** Compare a hand-written `cluster.toml` with the derived graph:
   each declared connection is evidenced or unknown, each derived edge is
   declared or undeclared, and workloads with no bundle are listed. *Built.*
2. **Draft.** Write a `cluster.toml` from the derived graph for the operator
   to review. *Built: `inspect --terraform <file> --draft --env <name>` prints
   one. It is never written to disk, and an existing `cluster.toml` is not
   read. Its header lists what the inputs did not show.*
3. **Lower.** From the declared graph, write each workload's configuration
   for a placement: the addresses it should dial there. This is the env
   lowering ADR-0070 lists as not built, and it is what "runnable locally"
   needs. *Built: `cluster lower`, for Kubernetes, Knative and Cloud Run (§7).*

### 6. A placement that is only checked is still a placement

ADR-0070 already sorts placements into two kinds. A **constructed** placement
is one cloister builds and starts (`microvm`, `workerd`). A **forwarded**
placement is one cloister does not own: it reads what the operator rendered
and checks the edges.

Today a connection end must be placed `microvm`, `kubernetes` or `knative`.
That list is written out in code, and `cloudRun` is not on it, so the
production side of a Cloud Run deployment cannot be declared at all. Adding
`cloudRun` to the list would fix one provider and repeat the problem for the
next. The rule is stated on the kind of placement instead:

1. **Any forwarded placement may be a connection end.** It is checked and not
   lowered, the way `knative` is (ADR-0070 §2 amendment).
2. **Its strength is `none` unless something cloister writes enforces it.**
   For `kubernetes` that is the `NetworkPolicy`, so it is `policy`. A
   connection that demands more than its ends provide fails the build.
3. **What checks it is whichever reader has evidence.** A rendered manifest
   for Kubernetes and Knative. A rendered plan for anything a provider mapping
   describes (ADR-0073).
4. **A provider mapping declares the placement kind its workloads satisfy.**
   The mapping already says which resource types are workloads and what they
   dial. It also names the kind. A new provider is then a new mapping file: no
   change to cloister's code and none to the schema. A kind that is neither
   built in nor declared by a loaded mapping is still refused by name.

`kubernetes` and `knative` stay named in code. Cloister parses those manifests
itself, and they are a format, not a vendor.

*Partly built.* Points 1 to 3 are built: every forwarded kind may be a
connection end, with strength `none` unless an emitter enforces it. Of point
4, the mapping now declares the placement kind its workloads satisfy
(`report.bundle.placement`), and that is what a draft writes. The list of
kinds is still closed in code: a mapping may only name a forwarded kind
cloister already knows, so a new provider still needs one line there.

When a forwarded placement gains enforcement, its strength is whatever
ADR-0070 §3 says for it. For Cloud Run that is `policy`, from the invoker IAM
row plus the ingress setting. Both are read today. Neither is compared with
intent yet.

### 7. cluster.toml is what every placement is lowered from

Most people have one description of their system: the one their deployment
tool renders. Running it somewhere else means writing it again by hand, for
Kubernetes or for Docker, and working out which parts change. That is the
struggle this section is for, and it is not specific to any one cloud.

There are two ways to build that. One is a converter per pair: plan to
Kubernetes, plan to Knative, plan to a microVM, each re-deriving the workload
from the plan. The other is one description in the middle that every placement
is lowered from. `cluster.toml` is already that description for the microVM
placement. This section makes it so for all of them:

```
rendered plan ──draft──▶ cluster.toml ──lower──▶ kubernetes manifest
                          (a bundle)  ──lower──▶ (knative, microvm: same bundle)
```

- **Drafting** (`inspect --draft`) reads the plan and writes the bundle.
- **Lowering** (`cluster lower`) reads only `cluster.toml`. It works the same
  on a hand-written file as on a drafted one, and a new placement is a new
  emitter over the same bundle, with nothing to re-derive.

#### What a bundle had to gain

A bundle already held an image, an entry point, arguments and a list of
`name = value` env rows. Three things had nowhere to go. All three are
appended fields; nothing existing changes meaning.

**An env row takes its value from exactly one of three places:**

| Field | Meaning | Same in every placement? |
|---|---|---|
| `value` | A literal. | Yes, but for each address that it names: of a port of the bundle's own (ADR-0078 §5, amended 2026-12-27), or of one of its connections (amended 2026-12-31, below). |
| `connection` (and `path`) | The address of one of this bundle's connections, with optional text appended. | No. A cluster DNS name on Kubernetes, a route on Knative, a socket in a microVM. The bundle holds the binding and each emitter writes the address. |
| `secret` (and `secretKey`) | A reference to a named secret. | The reference, yes. The value is never in the file. |

A row that sets more than one is refused, and so is a `connection` that names
no connection the bundle declares.

**`runs`** says whether a bundle runs until stopped (`service`, the default)
or to completion (`job`). An emitter picks the object from it. A job may not
expose a port: nothing can depend on reaching something that exits.

#### What the draft does with a plan

Everything a workload is started with is sorted by what it is:

| In the plan | In the draft |
|---|---|
| Image, command, args | The bundle's image, entry point, args. |
| An env value that is a constant in the configuration | An env row with `value`. |
| An env value taken from another workload | An env row with `connection`. |
| An env value from a secret reference | An env row with `secret`. |
| An env value taken from a variable, or anything else unresolved | **Not drafted.** Named at the top of the draft, with where it comes from. |

*Amended 2027-01-01:* an address in an argument, or among other text in a value,
is drafted as the name of the connection to it (below).

**Env is read from the plan's configuration, not its planned values.** A
provider may mark a whole env block sensitive because one variable in it is.
The planned values are then withheld, all of them. The configuration still
says, per variable, whether the value is a constant, taken from another
resource, or taken from a variable. Only a constant is copied, and only for a
field the provider's schema does not mark sensitive
([ADR-0073](0073-resource-facts-are-imported-never-granted.md) amendment). A
state document has no configuration, so its env is not drafted.

*Amended 2027-01-01:* the secret that a variable is read from is drafted as the
document names it, from a state too (§4).

*Amended 2027-01-02:* a value that the document shows is drafted wherever it is
taken from, where `--with-values` asks for that (below).

*Amended 2027-01-02:* a variable of a module is followed to what the module is
given (ADR-0073, the last amendment of that date). Text that it is given, or has
by default, is drafted, and a note says to check it: another environment may
give the module another.

#### What lowering does

`cloister cluster lower --env <name>` writes, for each bundle placed
`kubernetes` or `knative` in that environment, the manifest its placement row
names: a Deployment and a Service, a Job, or a Knative Service. A `connection` row becomes
`<scheme>://<bundle>.<bundle>.svc.cluster.local:<port>` plus its path. A
`secret` row becomes a `secretKeyRef`, and the manifest says which Secret to
create. *Since 2027-01-01* it writes Terraform for one placed `cloudRun`
([ADR-0070](0070-placements-and-channel-strength.md) §2).

**This changes a rule.** ADR-0070 §2 says cloister owns only the edges of a
forwarded workload, never its spec. That stays true for a manifest the
operator renders. Where there is none, cloister may write one **as a file for
the operator to read, edit and commit, when asked to**. It never applies one,
and it never overwrites one: a manifest that exists is left alone, whoever wrote
it. *Amended 2027-01-01:* `cluster k8s` holds what such a manifest starts its
bundle with to `cluster.toml` (§4).

**What it writes is checked like anything else.** The lowered manifests are
ordinary input to `cluster k8s`, which holds the addresses in them to the
declared connections and writes the NetworkPolicies. An address that did not
match a declared connection would fail there, by the rule an operator's
manifest is held to.

**Each value reaches the container as declared** (amendment 2026-12-09).
kubelet expands `$(NAME)` in a container's command, args and env values from
the container's environment, and reads `$$` as one `$`. kubectl and kind read
the file with Go's YAML 1.1 reader, which takes `no` or `0X1F` written plain
for a boolean or a number. So the lowering doubles every `$`
(`cli/lib/cluster/kubelet-values.mjs`), and writes the file so that every
reader reads each string as a string (`cli/lib/yaml-text.mjs`), reading it
back with a YAML 1.1 and a 1.2 reader before it returns it. `cluster k8s`
reads an operator's manifest with kubelet's own pass. *Since 2027-01-01*, in the
Terraform written for Cloud Run each `${` and `%{` is doubled, since either
begins an expression there (`cli/lib/cluster/terraform-text.mjs`).

`inspect` reads a workload with the same pass where kubelet starts its
containers (`cli/lib/facts/report.mjs`): on `kubernetes`, and on `knative`,
whose revisions run as pods. A reference in an env value is expanded from the
rows before it, and one in the command or args from the whole list. Where
these inputs do not show what kubelet gives for a reference (a row after it,
a Secret's value, a ConfigMap or Secret read whole, a variable kubelet sets
for a Service), the value is `unknown` and is not drafted. Neither is text
built from a value that may differ by environment, unless that value is a
workload's address. Cloud Run expands no reference: its API reference says
"Variable references are not supported in Cloud Run" of a container's command,
args and env values, so its values are read as written. Which pass each
forwarded kind's values go through is one table (`VALUE_PASS`), and a test holds
it to every forwarded kind, so a kind added later is decided there.

An address whose port is given through a reference that is not shown
(`http://ledger.ops.svc:$(LEDGER_PORT)`) names no known port, and never the
one its scheme implies (`cli/lib/cluster/manifest-addresses.mjs`). `cluster
k8s` holds it to the declared connection at whatever port that reaches, and
`inspect` reads it as a dial at no port the text gives. A reference after
`host:` does not by itself say that the token is a host, since a path list
has the same shape (`/usr/local/bin:$PATH`).

**Who may call it is translated, not copied.** In a plan that is an access
row: a principal with an invoker role. Locally it is a declared connection,
which `cluster k8s` turns into a NetworkPolicy. A caller that authenticates
with a cloud identity token will still fail locally: that is in the
application, and no manifest changes it.

#### A port is listened on, and it is dialled

A bundle's port had one number. That is two different facts that happen to be
equal most of the time: the number the workload **listens** on, and the number
a peer **dials**. Whatever sits in front of the workload decides the second. A
Knative Service is dialled on 80 whatever its container binds. A Kubernetes
Service maps a `port` to a `targetPort`.

So a bundle's port is the number the workload listens on, and a placement row
may say what it is dialled on there:

```toml
[[bundles.ports]]
name = "http"
port = 8080              # what the workload listens on, everywhere

[[bundles.placements]]
env = "local"
kind = "knative"
manifest = "payments.yaml"

[[bundles.placements.ports]]
name = "http"
port = 80                # what a peer dials in this placement
```

A port with no row is dialled on its own number, so every existing file means
what it meant. A row is allowed only on a forwarded placement: on a
constructed one nothing sits in front of the workload. Every check that is
about what a peer dials uses the dialled number: the address `cluster k8s`
holds to a connection, the Service port, the Knative rule that it is 80. The
NetworkPolicy uses the listened number, because it selects pods.

A constructed placement's row may say one thing (amendment 2026-12-09):
`hostPort`, the port on the host that compose or `cluster up` publishes an
`edge` port on. No peer dials it. The workload listens on the bundle port's
own number, and peers in the placement dial it there. Its `port` and `expose`
are still refused. [ADR-0069 §2](0069-declared-connections.md)'s amendment of
that date says why the host port belongs to the placement.

**The same row says whether the port can be reached from outside there.** A
service that is public in production is usually internal on a developer's
cluster. `expose` on the bundle's port is one word for every placement, so
that could not be said: a port drafted `edge` from a public deployment was
refused by the local Kubernetes step. A placement row may now set `expose`
for that placement only:

```toml
[[bundles.ports]]
name = "http"
port = 8080
expose = "edge"          # as deployed: reachable from outside

[[bundles.placements]]
env = "local"
kind = "kubernetes"
manifest = "payments.yaml"

[[bundles.placements.ports]]
name = "http"
expose = "cluster"       # on this cluster: internal
```

A row may set the number, the exposure, or both. It may not open a port the
bundle keeps to itself (`expose = "none"`): a placement narrows or widens how
a reachable port is reached, and does not make one. `inspect --env <name>`
compares the plan with the port as that environment's placement declares it.
`inspect --draft --local <env>` writes the row when the plan says a service
can be reached from outside.

This is what the Knative emitter needed. The same bundle lowers to a
Deployment and Service (`port: 80, targetPort: 8080` when a row says so) or to
a Knative Service (`containerPort: 8080`, dialled on 80). `inspect --draft
--local <env> --local-kind knative` writes the row for each port.

#### A bundle is one container (amendment 2026-11-26)

A workload may run several containers: a Cloud Run service or a Knative
Service with a sidecar beside the one that serves, a pod with a proxy. A
bundle is one process. The draft read its image from the first container and
its args and env from all of them, so a service with a sidecar was drafted as
one process holding both containers' arguments, and an env name twice.

- **What a bundle is started with is read from one container**: its image,
  command, args, env and ports. With one container, that one.
- **With several, the one the platform says serves.** Cloud Run and Knative
  let only that container have a port, so the container with a port is the
  one. A mapping says where its platform states this (`container.serving`).
  The other containers are named in the draft's header, and not drafted.
- **Kubernetes says no container serves.** A pod of several is not drafted,
  whichever container has a port, and the header names its containers.
  Several Cloud Run containers with no single one holding a port are not
  drafted either.
- **What the workload dials is still the workload's.** Its containers share
  its network and its identity, so an edge from a sidecar is an edge from the
  service, and is reported as one.

Each list row the facts reader keeps records where it sits in the document,
as no field of the row, so a container's env and ports are told from its
sidecar's. A mapping that drafts a bundle must name the list of the
workload's containers (`container.list`), and its validator refuses one that
does not, so the merge cannot come back through a new entry.

#### A container the operator names (amendment 2026-12-03)

A Cloud Run job may run sidecars beside its main container (#390). A job
serves no requests, so no container has a port to tell the main one from the
others, and the draft left every such job out. Cloud Run states no rule for
which container is a job's main one. Its page on configuring a job's
containers says "the main job container" only in its console steps and in
the placeholder for the first container's name in its `gcloud` example, and
its API reference still describes a task's `containers` as holding "the
single container that defines the unit of execution for this task". A pod of
several containers is not drafted either (above). So cloister still does not
choose. For a draft, the operator does:

- **`--container <workload>=<container>`** names the container a workload is
  drafted from. It is repeatable, once per workload, and taken only with
  `--draft`. A container with no name is named by its place, `#1`, `#2`, as
  the header names it.
- **It is refused, never ignored**, when it names a workload these inputs do
  not draft, a container the workload does not run (or runs twice, by one
  name), or a container other than the one the platform says serves. A typo
  would otherwise draft nothing and say nothing, or contradict the inputs.
  Every refusal is listed at once, and nothing is printed.
- **The header says the container was named, not read**, and names the
  containers that run beside it, which are not drafted.

The check does not need the choice. What a workload dials is the workload's,
whichever of its containers dials it (above), so nothing the check compares
depends on which container the bundle is. *Amended 2026-12-04 (§4, decision
4): that holds for edges. What a workload runs is compared with one
container, and the placement row names it.*

#### An address kept in a secret (amendment 2026-11-19)

A database URL holds a password, so it lives in a secret. The edge it
carries is then in a value cloister never reads, and the graph had no way to
show it: a connection to the database was "nothing names it" for ever.

An env row may set `secret` and `connection` together:

```toml
[[bundles.external.env]]
name = "DATABASE_URL"
secret = "orders-db-url"
connection = "orders-db"
```

It means: the value comes from that secret, and what the secret holds is the
address of that connection. It is still one source for the value. Three
things follow.

- **Nothing is written as the address.** The row lowers to a secret
  reference, as any secret row does. The manifest's header says which
  connection's address to put in the secret for that placement. `path` is
  refused beside it: the secret holds the whole address.
- **The edge is enforced the same.** A NetworkPolicy comes from the
  connection, not from where its address is kept.
- **The edge is declared, not observed.** `cluster k8s` and `inspect` cannot
  see a secret's value, and say so in those words. The finding stays
  `unknown`. It is not `evidenced`, because nothing was.

*Amended 2026-12-08: `cluster k8s` reads a Secret that is in a file the
placement row lists.* A Secret that holds only an address may be kept in a
file. When the row lists that file in `extraManifests`
([ADR-0070](0070-placements-and-channel-strength.md) §2, amendment of
2026-12-08), the address in it is read, held to the connection and never
printed, and the edge is `evidenced`. The header of the lowered manifest
says so beside the Secret it asks for. A secret that is in no file read stays
as this section leaves it, and so does every secret in a plan.

*Amended 2026-12-31:* a row that sets `connection` alone says the same in an
environment whose placement reads its variable from a secret (§4). Its `path`
is then part of what the secret holds, and the manifest's header gives it.

A microVM is still given no secret (above), whatever the secret holds.

#### An address inside a text (amendment 2026-12-31)

A row bound to a connection holds one URL. A program may take the address in
another form: a host and a port apart, in an argument, or inside a text of its
own. An argument and a row's `value` name the connection there, and each
placement writes its own address in ([ADR-0078
§5](0078-needs-are-declared-once-every-placement-provides-them.md), amendment of
2026-12-31):

```toml
[bundles.external]
args = ["--upstream", "${CLOISTER_CONNECTION_ADDR_payments}"]

[[bundles.external.env]]
name = "DB_HOST"
value = "${CLOISTER_CONNECTION_HOST_orders-db}"

[[bundles.external.env]]
name = "DB_DSN"
value = "app@tcp(${CLOISTER_CONNECTION_ADDR_orders-db})/shop"
```

- **The bundle still holds a binding, and no address.** The text is the same in
  every environment. The header of a lowered manifest says which arguments and
  variables were given an address for that placement.
- **`inspect` compares the text, and asks about each address in it.** The text
  around an address is the bundle's, or the value is `contradicted`. The address
  is held to the connection: `evidenced` where it is that of the workload or the
  Service the connection reaches there, `contradicted` where it is another's,
  and `unknown` where these inputs do not show whose it is. A number beside a
  host, or by itself, that is not the one a peer dials there is `contradicted`
  too, and a URL is held as a row bound to the connection is.
  *Amended 2027-01-01:* where nothing between two addresses says where the first
  one ends, the text reads in more than one way. It is the bundle's if one of
  those gives each connection its own address, and `contradicted` if none could.
- **A text that holds a credential is a secret, whole.** Where a placement reads
  the variable from one (§4), the manifest's header says which connection's
  address its text is to name there.
- **A draft writes no such text.** `inspect --draft` copies an argument as the
  plan has it, and binds a variable whose whole value is a workload's address to
  the connection. It leaves out one whose port speaks a protocol with no URL
  form, and says what to write. *Amended 2027-01-01:* it writes them, as the next
  section says.

#### A draft names a connection where a text has its address (amendment 2027-01-01)

A draft copied an argument, and a value that has an address among other text, as
the plan has them. That address is one environment's: a bundle drafted from
production and lowered for a second cluster was started with production's host.
So a draft writes what stands for each (above), and each placement writes its
own in.

| In an argument or an env value of the plan | In the draft |
|---|---|
| The address of a drafted workload that it has a connection to | The connection's token in its place: its URL where the text has that, else its host, with the port where the text states one. The text around it is kept. |
| A variable that is such a URL and a path, and nothing else | An env row with `connection`, as before. |
| Its own address; one of a workload that is not drafted, or of a Service where the plan does not show which workload answers; one at another port than the connection is dialled at | **The text as it is**, which is right in this environment alone. The header says whose it is, and where. |
| A host with no port beside it | The host's token. The header says that the port is given elsewhere, or that the scheme before it states one for every environment. |
| A variable taken from elsewhere that is a host, or a host and a port, and nothing else | An env row with the token: wherever it is taken from, it is that address. |
| A variable taken from elsewhere that has more in its text | Not drafted, as before. The header says which token stands for the address. |

- **A draft still checks clean against the plan it was drafted from.** The check
  reads each text around its tokens, and holds the address the plan has there to
  the connection (above).
- **Where a peer dials another number than the program listens on, the
  placement's `ports` row says so.** It is 80 for a Knative Service, and for
  another workload of one port the number that the plan's texts give, where they
  give one (443 for a Cloud Run service that listens on 8080). Without the row
  the check would hold an address to the number the program listens on.
- **Which port an address reaches is not read.** A plan's Service says which
  number leads to which port, and the mapping reads neither. So a connection
  goes to the first port a workload declares, as before, and the header says so
  where it declares several, or where its one port is dialled at two numbers.
- **Any other host is copied, and the header does not name it.** A public API's
  is the same in every environment, and a database's private address may not be.
  Nothing in a plan's text tells the two apart.

#### A draft may keep the values it is shown (amendment 2027-01-02)

A draft copies the text of a variable only where the configuration shows that it
is written out there. A `dynamic` block is not in a plan's configuration, and a
state has no configuration at all (ADR-0073). *Counted on 2027-01-02*, in the
Terraform of 19 public repositories: 42 of the 57 resources that run a program
on Cloud Run write variables of it in a `dynamic` block. A draft names each of
those in its header and leaves its text out, though the document shows it. Its
operator copied it over by hand, and until then the check reports it
`undeclared`.

So `--draft --with-values` also writes each value that the document shows, as it
is in `--env`.

- **It is asked for.** Without it a draft leaves them out, as before, and the
  header says what the flag would add. Two things about such a text are its
  operator's to judge: whether it is the same in every environment, since
  `cluster.toml` gives it in each (ADR-0078 §5), and whether it is a secret that
  the document does not mark as one.
- **The draft says which they are.** A note for each bundle names them. One that
  is another in a second environment is `contradicted` where that environment's
  plan is checked.
- **What cloister does not read stays out.** A value marked sensitive, or known
  only after apply, is not read (ADR-0073), so the flag writes none. The draft's
  notes say so.
- **An address in such a text is the connection's**, as in any other text
  (above). One that the draft has no connection for stays as it is, and is
  named.
- **The variables that one reason leaves out are named together**, in one note.

Rejected:

- **Writing them unasked, with a note.** A draft is made to be committed, and a
  password in one would be committed with it.
- **Telling by a variable's name** whether its value may be a secret, or another
  environment's. That is a guess.
- **Reading the configuration's files.** Cloister parses no template (§1).

Held by `cli/test/facts/drafted-values.test.mjs`, over every recorded document.

#### What it does not do

- **A secret binding is not lowered to a microVM.** `runtime plan` refuses a
  `secret` row by name. A launch plan carries no secret, and the credential
  path into a guest is the vault (confinement/v1 §5).

  *Amended 2026-11-19: a `connection` row is lowered.* This list used to say
  neither binding was, because writing an address into a guest was thought to
  need a change to LLO's plan contract. It does not. confinement/v1 §6
  already presents a dial grant on the guest's loopback at the grant's
  `guestPort`, and says a workload learns that address from its
  configuration. The launch plan already carries env. So the row is set to
  `<scheme>://127.0.0.1:<guestPort>` plus its path, with the port taken from
  the same pass that builds the grant. A protocol with no URL form is
  refused, and the refusal says where the channel is presented. *(Since
  2026-12-31 it is refused when cluster.toml is read, and the bundle's text
  names the host and the port instead, above.)*
- **An address into another network is refused.** `kubernetes` and `knative`
  share a cluster network, so a bundle on one may be bound to a connection
  into the other (a job is a Kubernetes Job wherever it runs, and may call a
  Knative Service). A target placed anywhere else needs LLO's broker.
- **A path the plan appends to an address is not read** (`"${uri}/sweep"`).
  The configuration lists what a value references, not the text around it.
  The draft says so for each such row, and `path` is where to put it back.
  *Amended 2027-01-01:* that is where the address is known only after apply.
  Where the plan has the text, what is around the address is read from that.
- A probe, a resource limit, a volume, a service account: not in the bundle,
  so not written. (*Amended 2026-12-31:* a bundle's CPU and memory limits are
  written since [ADR-0088](0088-a-bundles-cpu-and-memory-are-declared-once-and-applied-exactly.md),
  and what its container keeps of root's rights since
  [ADR-0078 §11](0078-needs-are-declared-once-every-placement-provides-them.md).)
- The Kubernetes lowering is run on a real cluster in CI (`lowered-kind`):
  a declared caller reaches the server, a declared Job completes, a bundle
  whose address is in a Secret kept in a file of its own reaches it too, an
  undeclared pod is refused, and a process holds every argument and variable
  its bundle declares, read back from `/proc`. The Knative lowering is too (`lowered-knative`), on a
  cluster with Knative Serving and Kourier: the Service has no outside route,
  a kubernetes pod reaches it over HTTP, its pod reaches a kubernetes
  Service, and an undeclared pod is refused there.

## Consequences

- **One source of truth for what exists.** The deployment tool's rendered
  output. `cluster.toml` stops being a second copy that drifts.
- **No live cluster is needed** to see the graph. An offline plan is enough.
- **The readers become load-bearing.** A resource type the mapping does not
  read is a node the graph does not have. The report already lists skipped
  types; a draft must say what it could not see, or an operator will take a
  partial graph for the whole one.
- **An address that arrives by a secret is invisible.** A value that comes
  from a secret reference, a mounted file, or a config service is not in the
  rendered output. Such an edge has to be declared by hand. The check reports
  it as unknown, never as absent.
- **Strict naming will bite.** Section 4 trades convenience for never joining
  the wrong two things.
- **cluster.toml gets smaller, and what remains is the part worth reviewing.**

## What exists today

| | State |
|---|---|
| Read a rendered Terraform plan or state | built (ADR-0073) |
| Cloud Run services and jobs, their containers, env, args and ports | built; v1 services (`google_cloud_run_service`) too, their ingress from the `run.googleapis.com/ingress` annotation |
| A Cloud Run service dialled at any URL it answers on (`urls`) | built, in a state document: a plan does not know a service's URLs until apply, but for the one that can be predicted (§4, amendment of 2027-01-01) |
| A bundle drafted from one container: the only one, or the one that serves where the platform says (amendment of 2026-11-26) | built |
| A container the operator names, where the inputs do not say which is a workload's main one (`inspect --draft --container`, amendment of 2026-12-03) | built |
| Edges from addresses and from configuration references | built for Cloud Run |
| `ingress` beside a port's `expose` | built (`inspect --terraform --dir`) |
| Access rows (invoker) | compared with declared connections: `evidenced` when the row names the caller's own service account, or is public where the port is too (`expose`), `contradicted` when the row is public and the port is not, `undeclared` when a workload is granted with no connection, otherwise `unknown`. Never raises an edge's strength |
| Access from member and binding rows, each read with its condition (amendment of 2026-11-26) | built: a conditional grant is `unknown`, never `evidenced` |
| Declaring that one workload starts another, which is a job | not built: a grant that lets one do so is `undeclared`, and the finding says so |
| Addresses in Kubernetes and Knative manifests, held to declared connections | built (`cluster k8s`) |
| §5.1 Check a hand-written `cluster.toml` against the derived graph | built (`inspect --terraform --dir`) |
| §5.2 Draft a `cluster.toml` | built (`inspect --terraform --draft --env`) |
| §7 A bundle carries what a workload is started with: env as literal, connection binding or secret reference; `runs` | built |
| §7 Draft fills it from a plan (`inspect --draft`, `--local`) | built |
| §5.3, §7 Lower a bundle to a Kubernetes manifest (`cluster lower`) | built; applied to a kind cluster in CI (`task smoke:lowered-kind`) |
| §5, §6 One system in GCP and on Kubernetes, held to one `cluster.toml` | run in CI (`task smoke:lowered-drafted`): drafted from a Cloud Run plan, the plan checked against the draft and failing on any `undeclared` or `contradicted` finding (each edge evidenced by its address and by an invoker grant to its source's own account, and each workload running what its bundle declares; the server's URL, known only after apply, is the one `unknown`, pinned in `task lint`), then lowered and applied to kind, where the same graph is observed |
| §7 A port's dialled number and `expose` per placement (`[[bundles.placements.ports]]`) | built |
| §7 Lower a bundle to a Knative Service | built; applied to a kind cluster with Knative in CI (`task smoke:lowered-knative`) |
| §7 Lower a bundle to a Cloud Run service or job ([ADR-0070](0070-placements-and-channel-strength.md) §2, amendment of 2027-01-01) | built, as Terraform; applied to a stand-in for Google's API in CI (`task smoke:lowered-cloud-run`) |
| §7 Lower a connection binding to a microVM | built (`runtime plan`): the address the grant presents in the guest, `127.0.0.1:<guestPort>`, as a variable, or for a Worker's binding on workerd's command line (ADR-0075 §15). Not run on a live microVM in CI |
| §7 Lower a secret binding to a microVM | refused: a launch plan carries no secret, and the credential path into a guest is the vault |
| §7 An address inside a text (`${CLOISTER_CONNECTION_ADDR_<connection>}` and its like in `args` and an env row's `value`, amendment of 2026-12-31) | built: written for compose, Kubernetes, Knative, a microVM and a run on this host by one function (`rowValue`), for Cloud Run from the same pieces (`addressPieces`), and read back by `inspect --env` |
| §7 A draft that names a connection where a text of the plan has its address (amendment of 2027-01-01) | built (`inspect --draft`, `cli/lib/facts/drafted-texts.mjs`); drafted from a plan on Cloud Run, Kubernetes and Knative, and lowered for a second environment, in a test |
| §7 A draft that keeps each env value it is shown, where asked (`inspect --draft --with-values`, amendment of 2027-01-02) | built, over recorded documents |
| §4 A bundle's name per environment (`[[bundles.placements]] name`) | built: used by `inspect --env`, which reports a bundle placed there under a name no resource has, and an environment `cluster.toml` places nothing in (amendment 2026-12-01). Where a bundle goes by another name, a resource of its own name is not it (amendment 2026-12-04) |
| §4 A workload drafted under the bundle name the operator gives, with its own name on the `--env` row (`inspect --draft --bundle`, amendment of 2026-12-04) | built; run in CI (`task smoke:lowered-drafted`), where GCP's names differ from kind's |
| §4 What a workload runs held to its bundle in each environment, and which container is the bundle per placement (amendment of 2026-12-04, decisions 3 and 4) | built (`inspect --env`): placement, runs, container, image, command, env and ports, and a host's addresses on workerd's command line (ADR-0075 §15), each found `evidenced`, `contradicted`, `undeclared` or `unknown` by name, never by value; the draft reads env as the check does. Run in CI (`task smoke:lowered-drafted`) |
| §4 A secret's name and key per environment (`[[bundles.placements.secrets]]`, amendment of 2026-12-05) | built: lowered for Kubernetes, Knative and Cloud Run, and held by `inspect --env`, through one function (`secretIn`) |
| §4 A variable that is a secret in one environment alone (`[[bundles.placements.secrets]]`, amendment of 2026-12-31) | built: lowered for Kubernetes, Knative and Cloud Run, and read by `cluster k8s` and `inspect --env`, through one function (`envSource`) |
| §4 A variable held to what a document shows of it: its secret, wherever the name is taken from, an empty text, and the port that the platform sets (amendment of 2027-01-01) | built (`inspect --env`, `inspect --draft`); held over a state that the provider wrote in CI (`task smoke:lowered-cloud-run`) |
| §4 Which Cloud Run service an address is of, in a plan made before the service is, and a project's ID and number (amendment of 2027-01-01) | built (`inspect`, `cli/lib/facts/cloud-run.mjs`), over recorded documents |
| §4 Whether what a caller sends gets to an address that only a network reaches (amendment of 2027-01-02) | built for Cloud Run (`inspect`), over recorded documents |
| §4 A call to a service on Cloud Run that another configuration makes (amendment of 2027-01-02) | built (`inspect`, `inspect --draft`), over recorded documents |
| §4 What a manifest starts its bundle with, held to `cluster.toml` (amendment of 2027-01-01) | built (`cluster k8s`), by the comparison `inspect --env` makes (`bundle-start.mjs`) |
| §4 A secret of the gateway's host under compose, from compose's environment (amendment of 2026-12-09) | built: written `${VARIABLE:?…}` and named in the file's header; any other bundle's secret row is refused. Run against a real engine (`task smoke:compose-up-images`) |
| §4 A run on this host reads a secret from the variable compose reads (amendment of 2026-12-19) | built: `task serve:local` reads it from its shell and stops without it; `task cluster:dev` stops at a row compose refuses and names each secret row of the gateway's host, which `wrangler dev` reads from `.env.local`, the one file the launcher names it (ADR-0042, amended 2026-12-22) |
| §6 Any forwarded placement as a checked connection end | built |
| §6 A mapping names the placement kind its workloads satisfy | built; the list of kinds is still closed in code |
| Nodes from Kubernetes resources declared in Terraform | built (a mapping; ADR-0073 amendment 2026-11-19) |
| Edges that arrive by a secret reference | not read from a plan. From a manifest, read when a file the placement row names holds the Secret (amendment of 2026-12-08). An operator may DECLARE one that is not read: an env row with `secret` and `connection`. Reports show it as declared, not observed |

## Open questions

- **Aliases: settled.** A bundle's name in an environment is declared on its
  placement row for that environment (§4, amendment of 2026-11-19), the draft
  writes it when told (`--bundle`, amendment of 2026-12-04), and a name means
  one bundle in one environment. A secret's name per environment is declared
  on the same row (amendment of 2026-12-05). A naming rule per environment is
  not decided.
- **What a draft does with an existing file.** Merge, or only ever write a
  new file beside it? Section 3 says the operator commits; it does not say how
  a re-draft meets hand edits.
- **Protocols per placement.** The number a port is dialled on is now per
  placement (§7). The scheme is not: a Cloud Run service is reached over
  `https` on 443 by its URL, and `https` to a Knative Service is refused
  today. *Since 2027-01-01* `cluster lower` writes a URL with the scheme of the
  placement it is for, and no operator can declare another.
- **Reachability as intent: settled for what exists.** `expose` on a port is
  where an operator says "internal only" once. It is held to Knative's route
  visibility when a manifest is checked (ADR-0070 amendment), and compared
  with the plan's own setting by `inspect` (Cloud Run's `ingress`): evidenced,
  unknown, or `contradicted`. A provider mapping names the setting and sorts
  its values into "cluster" and "edge" (`report.bundle.exposure`), so the
  comparison names no provider. A draft takes `expose` from it, and a
  placement row may set `expose` for one placement (§7), so a service that is
  public in production can be declared internal on a local cluster.
- **Sub-files.** Whether `cluster.toml` may include other files, so a large
  graph's connections live apart. Not decided here.

## Out of scope

- Applying anything. Cloister still runs no deployment tool.
- Reading templates, in any language.
- Deciding what enforcement Knative gets (ADR-0070 §2 amendment leaves it
  open).
