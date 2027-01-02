# Check a Terraform plan

This page covers one job: point cloister at a Terraform plan, see which of
your services call which, and find out where the plan and your own
description of that disagree. It needs Node 22 and one file. Nothing else
from cloister is installed.

## What it does

From the JSON of a rendered plan (`terraform show -json`), the checker:

- **drafts** a `cluster.toml`: the services the plan creates, and who calls
  whom, read from addresses in their environment, Kubernetes services, and
  the like;
- **checks** the plan against a `cluster.toml`, and reports each call as
  `evidenced` (declared, and the plan shows it), `undeclared` (the plan makes
  it, the file does not say it may), `contradicted` or `unknown`, and, with
  `--env`, whether each workload runs what its bundle declares.

It reads the plan and writes nothing but what you redirect. It never reads a
secret's value: where an address is kept in a secret, it reports where, not
what.

## Get it

Download `cloister.mjs` and `cloister.mjs.sha256` from a
[`cli/v*` release](https://github.com/agentic-research/cloister/releases),
and check one against the other:

```sh
sha256sum --check cloister.mjs.sha256
```

That file is the cloister CLI, built to need nothing but Node. Run it with
`node`, from anywhere. It runs the commands that read nothing from a cloister
checkout, the plan checker (`inspect`) first among them, and says so by name
for the others; `node cloister.mjs --help` lists which.

Or build it from a checkout:

```sh
task bundle        # writes dist/cloister.mjs
```

Either way, it is the same code as the `cloister` command. A test runs every
sample plan in this repository through both, and requires the same output.

## Try it on the sample

The sample is a rendered plan for a small Kubernetes app: a `server`, a
`caller` that dials it, and a `probe` job that does too. It is
`test/fixtures/terraform/kubernetes-plan.show.json`, rendered from
`kubernetes-plan.tf` beside it and trimmed to what the checker reads.

```sh
cp test/fixtures/terraform/kubernetes-plan.show.json plan.json

# Draft the file.
node cloister.mjs inspect --terraform plan.json --draft --env prod --name sample > cluster.toml

# Check the plan against it. Both calls are evidenced.
node cloister.mjs inspect --terraform plan.json --env prod --dir .
```

Now take `probe`'s connection out of `cluster.toml`: the `[[connections]]`
block with `from = "probe"`, and the `[[bundles.external.env]]` row in
`probe` that names it. Check again:

```
Findings:
  evidenced   caller → server (connection "server", env prod): env SERVER_URL
  undeclared  probe dials server (Kubernetes deployments; env SERVER_URL), and cluster.toml declares no such connection
  evidenced   caller in env prod, as declared: placement, runs, image (by reference: no digest), command, env "SERVER_URL", env "LOG_LEVEL", env "DB_PASSWORD"
  evidenced   server in env prod, as declared: placement, runs, image (by reference: no digest), command, port "http" (by number), limit "cpu", limit "memory"
  evidenced   probe in env prod, as declared: placement, runs, image (by reference: no digest), command
  undeclared  probe env "SERVER_URL" in env prod: the workload sets it, and the bundle declares no such variable
```

The second line is the point: the plan makes a call nobody declared. The
last says the same of the variable that carries it. The lines between hold
each workload to its bundle, [below](#what-each-workload-runs).

## On your own plan

```sh
terraform plan -out plan.out
terraform show -json plan.out > plan.json
node cloister.mjs inspect --terraform plan.json --draft --env prod > cluster.toml
```

Keep `plan.json` out of git: a rendered plan can hold values from your
configuration, and the checker refuses a plan git tracks. Read the draft
before you rely on it. Where the plan does not say something, the draft says
so instead of guessing.

A workload's address is another in each environment, so the draft names the
connection that reaches it. A variable that is one URL is bound to the
connection. In an argument, or among other text, the connection's name stands
where the address was, and each environment's placement writes its own in:

```toml
args = [ "--upstream=${CLOISTER_CONNECTION_ADDR_server}" ]
```

An address that no connection gives is left as it is: the workload's own, one of
a workload that is not drafted, one of a Service where the plan does not show
which workload answers, or one at another port than the connection is dialled
at. The header says whose each is and where, since that text is right only in
the environment you drafted from. Any other host, such as a public API's, is
copied, and the header does not name it. What a draft makes of a database is
[below](#a-database-that-cloud-sql-runs).

A variable's text is drafted where the plan's configuration shows that it is
written out there. One that comes from a Terraform variable, or that a `dynamic`
block writes, may be another in each environment. The draft leaves it out, and
its header names it. A program in a module is read the same way: what the module
is given is followed to where that comes from. Text that your configuration
gives the module, or that the module has by default, is drafted, and the header
names it, since another environment may give the module another.

To have each of the texts that are left out too, as this plan shows it:

```sh
node cloister.mjs inspect --terraform plan.json --draft --env prod --with-values > cluster.toml
```

The header then names each variable that is drafted so. `cluster.toml` gives a
text in every environment, so check that it is right in each. Check too that
none is a secret: a plan shows as plain text whatever your configuration does
not mark sensitive.

A plan does not know everything yet. An address, an image or an account made
by the same apply is known only after it, and the plan leaves it out as if it
were not set. The report and the draft say which values those are, and read
none of them as absent. The plan's changes (`resource_changes`) say which
they are, so give the checker the whole output of `terraform show -json`: a
plan without them is refused.

Render a plan only after `terraform plan` succeeded. One that failed renders
too, with what could be planned and no more, and it is refused. A plan made with
`-target` is read, and the report and the draft say that it is not complete. Not
every version writes these two down: Terraform 1.5 writes neither, and OpenTofu
does not write the second.

What it reads today: Google (Cloud Run and the like), Cloudflare and
Kubernetes resources (the provider's typed resources, and Deployments,
StatefulSets, DaemonSets, Jobs, Services, Namespaces and Knative Services
written as `kubernetes_manifest`), and `wrangler.toml` with `--wrangler`. Anything else
is named on the report's "Not read" line.

A bundle is one container. A Cloud Run or Knative service with a sidecar is
drafted from the container that serves (the only one allowed a port), and the
draft names the sidecar. A Kubernetes pod of several containers is not
drafted, since Kubernetes does not say which one serves. Nor is a Cloud Run
job with a sidecar: a job serves nothing, and Cloud Run does not say which
container is its main one. Name it, once per workload, and the draft says it
was named, not read:

```sh
node cloister.mjs inspect --terraform plan.json --draft --env prod --container nightly=app > cluster.toml
```

A container with no name is `#1`, `#2`, by its place. A name that matches no
workload or container, or contradicts the container that serves, is refused
and nothing is printed.

## When another environment names things differently

A draft names each bundle after the workload in the plan it was drafted from,
unless told otherwise (below). Another environment of the same system may
call that workload something else, and a name matches only exactly, so say
what it is called there, on that environment's placement row:

```toml
[[bundles]]
name = "orders"

[[bundles.placements]]
env = "prod"
kind = "cloudRun"

[[bundles.placements]]
env = "staging"
kind = "cloudRun"
name = "orders-staging"
```

```sh
node cloister.mjs inspect --terraform staging.json --env staging --dir .
```

Checked against staging's plan, the report then matches `orders-staging` to
the bundle `orders` and speaks of `orders`. A bundle placed in the
environment that no workload is named for is reported `unknown`, with the
name it was looked for by. An environment `cluster.toml` places nothing in is
reported unchecked. So a check in which nothing joined is never clean.

When the plan you draft from is the one that names things differently, say
what each of its workloads is drafted as. The bundle takes that name, and the
plan's name is written as `name` on the bundle's row for that environment:

```sh
node cloister.mjs inspect --terraform prod.json --draft --env prod --local dev --bundle orders-api-prod=orders
```

The draft then checks clean against `prod.json`, matched by
`orders-api-prod`, and `cluster lower --env dev` writes `orders.yaml`, whose
objects are named `orders`. Nothing derives one name from another: name each
one that differs. A `--bundle` that names a workload the plan does not draft,
a name that is not a DNS label, or a name another workload is drafted as is
refused, and nothing is printed.

A secret may be called something else too. Cloud Run names a secret in
another project `projects/<project>/secrets/<name>`, and a Secret Manager ID
may hold uppercase letters and underscores, none of which a Kubernetes Secret
name may. Cloud Run reads a version, where Kubernetes reads a key. Say what
the secret is called, and which key or version is read, on the placement row
of the environment where it differs:

```toml
[[bundles.placements]]
env = "dev"
kind = "kubernetes"

[[bundles.placements.secrets]]
variable = "DB_PASSWORD"
secret = "orders-db"
secretKey = "password"
```

The env row `DB_PASSWORD` still says what is read everywhere else: as
drafted, the name and version the prod plan gives. `cluster lower --env dev`
then refers to the Secret `orders-db` at key `password`, and
`inspect --env dev` holds a workload there to the same. Each row names one
variable, once per placement, and what it leaves empty is the env row's. A row
that changes nothing is refused.

A variable may also be a secret in one environment alone: a password that is
text under compose, and a secret in the cloud. Its env row gives the text, with
`value`, and the row above, on the placement that reads the secret, names it.

A placement cloister does not build takes these rows. So does compose, for the
gateway's host alone, whose env row says that it reads a secret: its row names
the variable that holds the secret, with no key. A microVM and a Worker each
refuse a secret row.

## The address of a Cloud Run service

Google gives a service two addresses. One has a part that Google chooses, so a
plan has it only once the service is made. The other can be written down before
([HTTPS
requests](https://docs.cloud.google.com/run/docs/triggering/https-request)):

```
https://<service>-<project number>.<region>.run.app
```

The check reads which service that one names, so a connection given by it is
`evidenced` on the first plan, if [its calls get
there](#whether-a-call-gets-there). For that, the plan has to show whose number
it is. It does where the configuration looks the project up:

```hcl
data "google_project" "this" {}
```

A file that `cloister cluster lower` writes for Cloud Run does so, where it has
such an address.

It also does where the configuration has made the project (`google_project`), or
a service in it, already. Otherwise the connection is `unknown` until the first
apply, and the finding says that the number is missing.

An address of another service than a variable is bound to is `contradicted`, and
so is one of a service with the same name in another region or another project.
One of a service that is not in the plan is of [one that another configuration
makes](#a-service-that-another-configuration-makes). An address with a traffic
tag (`<tag>---<service>-…`) is not read.

The full name of a secret may have the number of its project in it too:
`projects/<number>/secrets/<id>`. Where the plan shows whose number it is, that
is the same secret as `projects/<project>/secrets/<id>`.

## A database that Cloud SQL runs

A system may run its database in a container on a local cluster, and use Cloud
SQL in Google Cloud. The container keeps its rows where its bundle declares
`state` ([on Kubernetes](deployment/cluster-in-a-pod.md#a-bundles-state-on-kubernetes)).
The connection is one, with a target for each environment:

```toml
[[connections]]
from = "orders"
name = "db"
appProtocol = "art.postgres"

[[connections.targets]]
env = "dev"
bundle = "postgres"
port = "sql"

[[connections.targets]]
env = "prod"

[connections.targets.cloudSql]
instance = "example-project:us-central1:orders"
port = 5432
```

The instance is named by its connection name, which its Overview page in the
Google Cloud console shows. So far only a bundle placed `cloudRun` in that
environment may have such a target. Its Terraform may be yours, or [written from
`cluster.toml`](deployment/cloud-run.md#a-database-that-cloud-sql-runs). The
connection's `appProtocol` is `art.postgres` or `art.mysql`. Cloister has no
label for SQL Server's, so give it one of the form `x-<vendor>-<protocol>`.

What the program is given names the connection, and is declared once:

```toml
[[bundles.external.env]]
name = "DB_HOST"
value = "${CLOISTER_CONNECTION_HOST_db}"

[[bundles.external.env]]
name = "DB_PORT"
value = "${CLOISTER_CONNECTION_PORT_db}"
```

The connection is `evidenced` where the plan gives the program the instance: one
of its addresses, the directory of its socket (`/cloudsql/<connection name>`),
its connection name, or its socket by the service's own list of Cloud SQL
instances. At the instance's private address, [the calls have to get
there](#whether-a-call-gets-there) too. A plan that looks the instance up
(`data "google_sql_database_instance"`) shows its addresses before anything is
applied. One that makes it knows no address of it yet: the connection is then
`evidenced` by what the configuration refers to, and the variable is `unknown`
until the instance is made. Another instance's address is `contradicted`, and so
is a connection whose protocol the instance does not speak. A database that no
connection reaches is `undeclared`.

A draft writes the connection where the plan gives the instance's whole
connection name and what it runs. Where it writes none, the draft's header says
why, and what to write by hand. That is so of a plan that makes an instance
whose configuration states no region.

## A service that another configuration makes

A program may call a service on Cloud Run that another team's Terraform makes.
No bundle is that service, so the connection names it by its name, its region
and its project. In each other environment the connection names what stands in
for it:

```toml
[[connections]]
from = "orders"
name = "rates"
appProtocol = "art.http"

[[connections.targets]]
env = "dev"
bundle = "rates-stand-in"
port = "http"

[[connections.targets]]
env = "prod"

[connections.targets.cloudRun]
name = "rates"
region = "us-central1"
project = "other-project"
```

The project goes by its ID or its number. So far only a bundle placed `cloudRun`
in that environment may have such a target. `cloister cluster lower` writes the
service's address [into that bundle's
file](deployment/cloud-run.md#a-service-that-another-team-runs).

What the program is given names the connection, and is declared once:

```toml
[[bundles.external.env]]
name = "RATES_URL"
connection = "rates"
```

The connection is `evidenced` where the plan gives the program an address of the
service, if [its calls get there](#whether-a-call-gets-there). The address that
[has its project's number](#the-address-of-a-cloud-run-service) says which
service it is of. The other one does where the configuration looks the service
up:

```hcl
data "google_cloud_run_v2_service" "rates" {
  project  = "other-project"
  name     = "rates"
  location = "us-central1"
}
```

Such a lookup also shows whose number that is, and the service's ingress.
Without it the plan may have the number alone. The connection is `unknown` then,
and the finding gives the number, which `cluster.toml` can name the project by.

A lookup that depends on something the plan makes waits for the apply, and shows
no address before. The connection is `evidenced` by what the configuration takes
of the lookup, where that says its `project`.

Another service's address is `contradicted`, and so is that of a service with
the same name in another region or another project. A call to a service that no
connection reaches is `undeclared`. A draft writes the connection for each such
call, and names it in the program's settings in place of the address. It takes
`art.http` for what the service speaks, and its header says so: check it.

## Whether a call gets there

On Google Cloud a program may have an address that its calls don't reach. A
service that keeps callers from outside out takes only what comes by its
project's network, and a database's private address is in a network too. What a
program on Cloud Run sends goes by one only where its own `vpc_access` says so:

| The program's `vpc_access` | A call to such a service | A call to a database's private address |
|---|---|---|
| none | `unknown` | `unknown` |
| `egress` is `PRIVATE_RANGES_ONLY`, or not set | `unknown` | `evidenced` |
| `egress` is `ALL_TRAFFIC` | `evidenced` | `evidenced` |

The finding says what it read of the program and of the service. It isn't
`contradicted`, since a plan doesn't show every way there: the program may have
Cloud Tasks make the call, or the network's name server may give the service a
private address.

To send a call to such a service by the network, give the program this, and turn
on Private Google Access on the subnetwork, which the check doesn't read
([private
networking](https://docs.cloud.google.com/run/docs/securing/private-networking)):

```hcl
vpc_access {
  egress = "ALL_TRAFFIC"
  network_interfaces {
    subnetwork = var.subnetwork
  }
}
```

A file that [`cloister cluster lower`](deployment/cloud-run.md) writes has it
where a call needs it. A database's public address and its socket need no
network. A service of Cloud Run's first API version says the same in
annotations, which are read too.

## Who may call each service

The plan of a Cloud Run service also says who may call it, and whether callers
from outside reach it. The check holds both to `cluster.toml`, where a draft
writes each port's `expose` from the service's `ingress`:

| In the plan | In `cluster.toml` | Reported |
|---|---|---|
| The invoker role is granted to the service account that a workload runs as | a connection from its bundle | `evidenced` |
| | no connection | `undeclared` |
| The role is granted to anyone (`allUsers`), or the check is off (`invoker_iam_disabled`) | a connection into a port with `expose = "cluster"` | `contradicted` |
| | a connection into a port with `expose = "edge"`, which callers of any kind may reach | `evidenced` |
| No such grant | a connection | `unknown`, since a grant may be made elsewhere |
| `ingress` admits the internet | a port with `expose = "cluster"` | `contradicted` |
| `ingress` keeps callers from outside out | a port with `expose = "edge"` | `contradicted` |

A grant made under a condition is `unknown`, since cloister doesn't evaluate the
condition. So is an `ingress` that admits a load balancer's callers, since it
doesn't read what the load balancer serves. A grant that lets one workload start
a job is `undeclared`, and `cluster.toml` has no way to declare it yet: a
connection reaches a port, and a job serves none.

## What each workload runs

The names differ; what each workload runs does not. That is the bundle,
declared once and lowered for each placement, and with `--env` the workload
that is the bundle there is held to it, field by field:

- the kind its placement row names, and whether it runs as a service or a job;
- which container is the bundle, when the workload runs several. Its
  placement row names it (`container = "main"`, as `--container` drafts it),
  and nothing else decides;
- the image, by digest where both sides give one, wherever each side's
  registry is. The bundle's image is the one every placement runs: its own,
  else the one a producer publishes for it or the inputs that run in it
  name, as the lock records it. A digest the lock pins
  (`cloister cluster resolve`) is the bundle's. Without a digest on both
  sides the same reference is evidence, and a different one is `unknown`,
  not contradicted: a registry path is often per environment. With
  `--locked`, only the bundle's digest is evidence ([In CI](#in-ci));
- the command and arguments, as the two would start from the same image:
  `command = ["/app", "serve"]` with `args = ["--x"]` is the same start as
  `command = ["/app"]` with `args = ["serve", "--x"]`. What the image adds is
  not in the plan: its entrypoint, its own arguments, and on Cloud Run
  perhaps those arguments after a command given none. A start that depends
  on them is `unknown`, unless no image could make the two the same;
- each variable: the same text; the same secret, by name and by the key or
  version it reads, as its placement there names them or else as its env row
  does (a row that names none reads `latest`); or, for one bound to a
  connection, the whole address of the workload that connection reaches
  there, with the same path. The secret is the one that the plan or the state
  names, wherever the configuration takes that name from. One of the workload's
  own Google Cloud project is the same by its ID and by its full name,
  `projects/<project>/secrets/<id>`. A declared `PORT` is held to the port that
  Cloud Run serves the workload on;
- each address that an argument or a variable's text names
  (`${CLOISTER_CONNECTION_ADDR_<connection>}` and its like,
  [ADR-0078](adr/0078-needs-are-declared-once-every-placement-provides-them.md)
  §5): the text around it is the same, and in its place is the address of what
  the connection reaches there. Another workload's or Service's is
  `contradicted`, and so is a port beside a host, or by itself, that is not the
  one `cluster.toml` says a peer dials there. One that these inputs do not show
  to be anybody's is `unknown`;
- for a bundle that runs workerd, each binding of its Workers that leaves
  it. A binding is no variable, since workerd gives it from its config: the
  workload gives each binding's external service its address on workerd's
  command line, after the bundle's arguments
  (`--external-addr=<worker>.<binding>=<host>:<port>`). The last flag for a
  service is the one workerd keeps, and it is held as a variable bound to
  the connection is. The command and arguments are compared up to the end
  of the bundle's. A binding with no flag is `contradicted`, since workerd
  then dials `127.0.0.1:0`, where nothing answers, and so is any other
  argument after the bundle's. A flag for a service no binding declares is
  `undeclared`: workerd stops at it before it serves
  ([ADR-0075](adr/0075-one-graph.md) §15);
- each port, by number, and by protocol where the plan declares one. Cloud
  Run says `http1` or `h2c`, so a gRPC port (`art.grpc`) is `h2c` there, and
  an MCP port (`art.mcp-jsonrpc`) is either. A port the bundle listens on and
  the workload does not declare is `contradicted` on Cloud Run, which serves a
  container on the one port it declares, and `unknown` on Kubernetes, where a
  container may serve a port it does not list;
- each CPU and memory limit, by number: `"1"` and `"1000m"` are the same
  CPU, `"512Mi"` and `"536870912"` the same memory, and `"1G"` is not
  `"1Gi"`. A limit the workload does not state is its platform's default,
  which the plan does not show, so one the bundle declares is `unknown`
  there. So is one the plan shows only as a number, or as a
  quantity cloister refuses to declare, such as a fraction of a millicore
  ([ADR-0088](adr/0088-a-bundles-cpu-and-memory-are-declared-once-and-applied-exactly.md) §2
  says why each is refused).

On Kubernetes and Knative, the command, the arguments and each variable are
compared as kubelet starts the container with them. kubelet expands
`$(NAME)`, in a variable's value from the rows before it and in the command
and arguments from the whole list, and reads `$$` as one `$`. So
`--level=$(LOG_LEVEL)` after a row that sets `LOG_LEVEL` to `info` is
`--level=info`, and a variable built from one that holds a workload's address
is that address. A port an address gives that way is the one kubelet expands
it to. Cloud Run expands no reference, so its values are compared as
written.

A `kubernetes_manifest` may write a value in another type than Kubernetes takes:
`value = 8080`, `cpu = 1`, or `containerPort = "8080"`. The provider gives the
cluster `"8080"`, `"1"` and the number 8080, and the plan, or the state, has
them in the resource's `object`. Each is read from there. Where it has none, the
value is not read, and the finding says so.

A field that differs is `contradicted`, one the bundle does not declare is
`undeclared`, and one the plan does not show exactly is `unknown`: a value, or a
secret's name, known only after apply, a variable the platform sets itself
(`K_SERVICE` on Cloud Run), a value from a ConfigMap, a secret the workload
reads at no key or version, or a reference kubelet expands from what the plan
does not show (a row after it, a secret's value, a ConfigMap read whole, a
variable kubelet sets for a Service). An address whose port is given that way
dials no known port, never the one its scheme implies. A finding names the
field, never the value, except a limit's, of which both are given, and the port
that Cloud Run sets `PORT` to. Each is a number, not a secret. Each bundle's
evidenced fields are one line.

The draft reads the plan the same way, so it checks clean against the plan it
was drafted from, except for what its notes name. A value taken from a variable
of the root module, which may differ by environment, is written only where
`--with-values` asks for it, and so is text that kubelet builds from one. Text
that a module is given is written, and the notes say to check it. A workload's
address is written wherever it is taken from. So is the name that a secret has
here, and the notes say which secrets another environment may call otherwise.
The check reports each that is not written `undeclared` until you declare it. A
value, a command or arguments that kubelet expands from what the plan does not
show are not written either. A limit is written however the plan sets it: a
bundle has one limit for every environment, so one that gives another is
`contradicted` when it is checked. A secret read at no key or version, and a
command of more than one word with no arguments, are written, and the notes say
why the check reports them `unknown`. A limit the plan withholds, shows only as
a number, or states in a form cloister refuses is not written, and the notes say
why.

## Kinds cloister does not ship

A custom resource cloister has no schema for (an operator's own, or a
vendor's) is read once your checkout supplies two things:

- **The CRD**, as your cluster has it (`kubectl get crd <name> -o yaml`, or
  the vendor's release file). Each path an entry reads is checked against it.
- **An entry** that says what the kind means, in a mapping file. A CRD gives a
  kind's shape, not its meaning, so the entry says that it is a workload, and
  where its pod template is. `podTemplate` reads the template as a
  Deployment's is:

  ```json
  { "types": { "kubernetes_manifest example.com/v1 Widget": {
    "name": "metadata.name",
    "read": ["metadata.namespace"],
    "podTemplate": "spec.template",
    "report": { "section": "Widgets", "show": ["metadata.namespace"],
      "bundle": { "placement": "kubernetes", "container": { "list": "containers" },
        "image": { "list": "containers", "value": "image" } } }
  } } }
  ```

Name both in `cluster.toml`, so CI and a local run check the same way:

```toml
[inspect]
mappings = ["deploy/inspect.mapping.json"]

[[inspect.crds]]
file = "deploy/crds/widgets.yaml"                 # every environment

[[inspect.crds]]
env = "prod"                                      # only where the plan describes prod
file = "deploy/crds/prod/widgets.yaml"
replaces = ["example.com/v1 Widget"]              # in prod, instead of the row above
```

A row that defines a kind something else already defines must list that kind
in `replaces`. That covers cloister's own projection of a kind (a Knative
Service, say) and, for a row naming an environment, a row for every
environment. An overlap a row does not list is refused, and so is a listed
kind with nothing to replace: nothing is decided by precedence. When cloister
ships an entry for the kind, that entry is checked against the CRD that
replaced its schema, and a path the CRD lacks refuses the run. Paths are
relative to `cluster.toml` and inside the checkout.

`--crd <file>` and `--mapping <file>` add files for one run, and `--draft`
takes them this way. A file a flag adds may only add kinds. The report starts
with what the checkout's files checked: each kind, its schema, what that
replaced, and the entry that read it.

## In CI

`--fail-on` turns findings into an exit code: 3 when a finding of a kind you
name is reported, 0 when none is. 1 means the check could not run, and 2 that
it was called wrongly. It needs a `cluster.toml`, because with nothing
declared nothing could be undeclared.

```sh
node cloister.mjs inspect --terraform plan.json --env prod --dir . --fail-on undeclared,contradicted
```

`--locked` holds each workload's image to its bundle's digest, as
`cloister cluster up --locked` and `cloister cluster k8s --locked` hold what
they run ([ADR-0083](adr/0083-every-placement-runs-images-by-digest-resolved-for-you.md)
§5). The workload must run the digest `cluster.toml` writes or
`cluster.lock.toml` pins for its bundle, and any other image is
`contradicted`: another digest, an image with no digest (the same tag
included), or a bundle whose image nothing pins. An image the plan does not
show, such as one known only after apply, stays `unknown`, and
`--fail-on unknown` refuses it. `--locked` needs `--env`, since images are
compared for one environment.

```sh
node cloister.mjs inspect --terraform plan.json --env prod --dir . --locked --fail-on undeclared,contradicted
```

`--json` prints the report in a published format: `InspectReport` in
[`schema/cli.schema.json`](../schema/cli.schema.json), with a
`formatVersion`. A minor version only adds fields; refuse a major version you
do not know. Each finding names its kind, what it is about (`subject`) and
what it rests on (`basis`).

In a GitHub workflow, the action does the download, the digest check and the
job summary:

```yaml
- run: terraform show -json plan.out > "$RUNNER_TEMP/plan.json"
- uses: agentic-research/cloister/actions/plan-check@cli/v0.1.0
  with:
    plan: ${{ runner.temp }}/plan.json
    dir: infra          # where cluster.toml is
    env: prod
    # fail-on: undeclared,contradicted   (the default)
    # locked: true                       (hold each image to its bundle's digest; needs env)
```

The result is the job's status and its summary. It comments on nothing. Pin a
`cli/v*` tag: the action downloads that tag's release, and refuses
any other ref.

## Then what

The `cluster.toml` you leave with is the file the rest of cloister runs from.
It can lower that file to Kubernetes manifests with NetworkPolicies, write a new
service's [Terraform for Cloud Run](deployment/cloud-run.md), run it as a local
cluster, or show every edge and what holds it. None of that is needed to check a
plan. When you want it, start at the [README](../README.md).
