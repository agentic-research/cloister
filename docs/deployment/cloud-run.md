# Run a bundle on Cloud Run

`cluster.toml` declares each service once, and says where it runs in each
environment. For one that runs on Cloud Run, cloister writes the Terraform. You
read it, keep it with your own configuration, and apply it. Cloister runs no
Terraform and needs no Google credential.

You need Terraform or OpenTofu, a Google Cloud project, and each image in
[a registry that Cloud Run pulls
from](https://docs.cloud.google.com/run/docs/deploying).

Already have the Terraform? [Draft `cluster.toml` from its
plan](../plan-checker.md) instead.

## 1. Say where each bundle runs

Two services, where `web` calls `orders`:

```toml
[metadata]
name = "shop"
version = "0.1.0"

[[bundles]]
name = "orders"
kind = "external"
tier = "cluster"

[bundles.external]
image = "us-docker.pkg.dev/your-project/shop/orders@sha256:99c6b4bb4a1e1df3f0b3752168c89358794d02258ebebc26bf21c29399011a85"

[[bundles.external.env]]
name = "DB_PASSWORD"
secret = "orders"
secretKey = "password"

[[bundles.ports]]
name = "http"
port = 8080
appProtocol = "art.http"
expose = "cluster"

[[bundles.placements]]
env = "prod"
kind = "cloudRun"
manifest = "cloud-run/orders.tf"

[[bundles.placements.ports]]
name = "http"
port = 443

[[bundles.placements.secrets]]
variable = "DB_PASSWORD"
secret = "orders-db-password"
secretKey = "3"

[[bundles]]
name = "web"
kind = "external"
tier = "cluster"

[bundles.external]
image = "us-docker.pkg.dev/your-project/shop/web@sha256:99c6b4bb4a1e1df3f0b3752168c89358794d02258ebebc26bf21c29399011a85"

[[bundles.external.env]]
name = "ORDERS_URL"
connection = "orders"

[[bundles.ports]]
name = "http"
port = 3000
appProtocol = "art.http"
expose = "edge"

[[bundles.placements]]
env = "prod"
kind = "cloudRun"
manifest = "cloud-run/web.tf"
name = "shop-web"

[[bundles.placements.ports]]
name = "http"
port = 443

[[connections]]
name = "orders"
from = "web"
appProtocol = "art.http"

[[connections.targets]]
env = "prod"
bundle = "orders"
port = "http"
```

What is different in `prod` is in the placement rows:

- **`manifest`** is the file to write. All the files of one Terraform module go
  in one directory.
- **The port row** says 443, since Cloud Run answers there by https wherever the
  container listens.
- **`name`** is what the service is called there, when that is not the bundle's
  name.
- **The secrets row** names the secret in Secret Manager and its version, a
  number or `latest`. One of another project is
  `projects/<project>/secrets/<name>`.

`expose` says who may call it. `"cluster"` is the declared callers, from inside
the project's network. `"edge"` is anyone.

Limits (`[bundles.external.limits]`) are written as you declare them. Google
lists what it offers of
[CPU](https://docs.cloud.google.com/run/docs/configuring/services/cpu) and of
[memory](https://docs.cloud.google.com/run/docs/configuring/services/memory-limits).

## 2. Write the files

```sh
cloister cluster lower --env prod
```

Each file has the service, a service account of its own, and what that account
may do: read the secrets the bundle is given, and call the services its
connections reach. The header says where each part came from, what you provide,
and what nothing there holds.

A file that exists is never overwritten, so what you add to it stays: scaling, a
probe, a label. When `cluster.toml` changes, change the file too, or delete it
and run the command again. The check below names each difference.

## 3. Add what is yours

The provider, and the variables that the headers name. Here they are in
`cloud-run/main.tf`:

```hcl
terraform {
  required_providers {
    google = {
      source = "hashicorp/google"
    }
  }
}

provider "google" {
  project = "your-project"
}

variable "region" {
  type    = string
  default = "us-central1"
}

# In that region, with Private Google Access.
variable "subnetwork" {
  type = string
}
```

Where an address has the number of your project in it, the file looks the
project up (`data "google_project"`): of two services that call each other, or
of one that you describe elsewhere. That takes the Cloud Resource Manager API,
[enabled](https://docs.cloud.google.com/apis/docs/getting-started#enabling_apis)
for your project, and the right `resourcemanager.projects.get`, which Cloud
Run's Admin and Developer roles
[have](https://docs.cloud.google.com/run/docs/reference/iam/roles).

Make each secret and its version before you apply. Cloister writes the secret's
name and never a value.

## 4. Plan, check, apply

```sh
cd cloud-run
terraform init
terraform plan -out plan.out
terraform show -json plan.out > plan.json
cloister inspect --terraform plan.json --dir .. --env prod \
  --fail-on undeclared,contradicted
terraform apply plan.out
```

`inspect` holds the plan to `cluster.toml`: each image, argument, variable and
limit, who calls what, and who may. On a first plan it says `unknown` of an
address that Google has yet to give. Once the plan is applied, the state has
those addresses, and `inspect` reads it the same way: `terraform show -json`
with no file prints it. Keep both out of git, since each can hold values of your
configuration.

Applying a job (`runs = "job"`) makes it and doesn't run it:
`gcloud run jobs execute <name>` does.

## What your program does to call another

Cloud Run asks two things of a call to a service that is not open to anyone.

**It comes by your network.** The caller's file has all its traffic leave by
`var.subnetwork`. So where a bundle also calls hosts outside
(`outside = "any"`), give that network a way out, such as [a Cloud NAT
gateway](https://docs.cloud.google.com/run/docs/configuring/static-outbound-ip).

**It says who makes it.** The account may call, and your program proves that it
is that account: it sends a Google-signed ID token in each call, made for the
URL of the service that it calls. Google's page has [the code for
it](https://docs.cloud.google.com/run/docs/authenticating/service-to-service).
On a kind cluster no token is asked for, so this shows only in the cloud.

| The caller gets | Why |
|---|---|
| 403 | The call carries no token, or the account may not call |
| 404, and nothing in the service's log | The call did not come by the network |

These are from [Google's list of
errors](https://docs.cloud.google.com/run/docs/troubleshooting).

## Run the same bundles on kind

A bundle's image, arguments, variables and limits are the same in every
environment. So to run these two on a kind cluster as well, give each a second
row, and the connection a second target:

```toml
[[bundles.placements]]
env = "local"
kind = "kubernetes"
manifest = "kind/orders.yaml"

[[connections.targets]]
env = "local"
bundle = "orders"
port = "http"
```

`cloister cluster lower --env local` writes those manifests, and [the cluster
guide](cluster-in-a-pod.md#kubernetes-and-knative) goes on from there. Each
address is that cluster's own. The secret is the one that the bundle's variable
names, the key `password` of a Secret `orders`, since no row says otherwise.

## A database that Cloud SQL runs

A connection names the instance, by the connection name that its Overview page
in the Google Cloud console shows:

```toml
[[connections]]
name = "orders-db"
from = "orders"
appProtocol = "art.postgres"

[[connections.targets]]
env = "prod"

[connections.targets.cloudSql]
instance = "your-project:us-central1:orders"
port = 5432
```

A variable of `orders` takes its address:

```toml
[[bundles.external.env]]
name = "DB_HOST"
value = "${CLOISTER_CONNECTION_HOST_orders-db}"
```

The instance needs a private address in the network of `var.subnetwork`. Say
which address that is in a file of yours, such as `cloud-run/main.tf`, once for
each instance:

```hcl
data "google_sql_database_instance" "orders" {
  name = "orders"
}

locals {
  cloud_sql_hosts = {
    "your-project:us-central1:orders" = data.google_sql_database_instance.orders.private_ip_address
  }
}
```

The lookup takes the Cloud SQL Admin API,
[enabled](https://docs.cloud.google.com/apis/docs/getting-started#enabling_apis)
for your project, and the right `cloudsql.instances.get`, which the Cloud SQL
Viewer role [has](https://docs.cloud.google.com/sql/docs/postgres/iam-roles). If
the same module makes the instance, leave the lookup out and write
`google_sql_database_instance.orders.private_ip_address`.

The address of a Private Service Connect endpoint does as well, and so does a
name that the network answers. `inspect` says `unknown` of either where the plan
does not show whose it is.

The file gives the program the address and the way to it, and nothing more:

- **It signs in as a user of the database.** A password is a secret, as
  `DB_PASSWORD` is above. Nothing is granted to its account, since Google's role
  for connections is ["Not required for accessing an instance using IP
  addresses"](https://docs.cloud.google.com/sql/docs/postgres/iam-roles).
- **It connects directly**, so TLS is for your program and the instance [to set
  up](https://docs.cloud.google.com/sql/docs/postgres/connect-overview).

Does the instance have a public address alone? Then its private one is empty,
and `inspect` says that the variable's text differs from `cluster.toml`. Cloud
Run reaches such an instance [by a
socket](https://docs.cloud.google.com/sql/docs/postgres/connect-run), which
cloister does not write yet: [describe that service
yourself](#a-service-you-describe-yourself).

On a kind cluster the database is a bundle of its own, which [keeps a
`state`](cluster-in-a-pod.md#a-bundles-state-on-kubernetes). Give the connection
a target there too:

```toml
[[connections.targets]]
env = "local"
bundle = "postgres"
port = "sql"
```

## A service that another team runs

A connection names the service by its name, its region and its project:

```toml
[[connections]]
name = "rates"
from = "orders"
appProtocol = "art.http"

[[connections.targets]]
env = "prod"

[connections.targets.cloudRun]
name = "rates"
region = "us-central1"
project = "other-project"
```

A variable of `orders` takes its address:

```toml
[[bundles.external.env]]
name = "RATES_URL"
connection = "rates"
```

The file gives the program the address that [Google
predicts](https://docs.cloud.google.com/run/docs/triggering/https-request) for
that service, which has the number of its project. It changes nothing of the
service, so its owner has a part in this:

- **The project.** By its ID, as here, the file looks its number up. That takes
  the right `resourcemanager.projects.get` on the project, which whoever plans
  may not have. Ask its owner for the number then, and write that as the
  `project`: nothing is looked up.
- **Who may call it.** Its owner grants `roles/run.invoker` on it to the account
  that your module makes for the bundle, unless anyone may call it. The header
  names the account.
- **How a call comes.** If its ingress is internal, it takes only what comes by
  a network that [it counts as
  internal](https://docs.cloud.google.com/run/docs/securing/ingress). Ask which
  one, and see that the caller's file [sends its calls by
  it](../plan-checker.md#whether-a-call-gets-there).

Your program sends an ID token with each call, [as to a service
inside](#what-your-program-does-to-call-another).

On a kind cluster a bundle stands in for the service. Give the connection a
target there too:

```toml
[[connections.targets]]
env = "local"
bundle = "rates"
port = "http"
```

## A service you describe yourself

- **In the same module.** Name its file in the bundle's row. `cluster lower`
  keeps it. In it, call the resource what the bundle is:
  `google_cloud_run_v2_service.orders`. The other files refer to that.
- **In another configuration.** Leave `manifest` out of the row. `cluster lower`
  says that it wrote none, and the callers' files have the service's name and
  the address that Google predicts for it. Make the service first.

One of yours that calls a service inside has to send the call by the network, as
the written files do. `inspect` says where it does not ([whether a call gets
there](../plan-checker.md#whether-a-call-gets-there)).

## What is not written yet

A connection to a bundle that runs elsewhere; a `state`; a bundle that is a
Worker, this repository's gateway among them. Each is refused by name, and then
nothing is written.
[ADR-0070 §2](../adr/0070-placements-and-channel-strength.md#2-placement-is-declared-per-environment-beside-adr-0069s-targets)
says why, and what else Cloud Run does not take.
