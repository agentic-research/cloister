### 2027-01 — A bundle's Terraform for Cloud Run is written from `cluster.toml` (`cloister-ca2582`)

`cluster lower` wrote what runs a bundle on Kubernetes or Knative. It writes the
Terraform for one placed on Cloud Run too:

```toml
[[bundles.placements]]
env = "prod"
kind = "cloudRun"
manifest = "cloud-run/orders.tf"

[[bundles.placements.ports]]
name = "http"
port = 443
```

- `cloister cluster lower --env prod` writes that file: the service, or a job for
  `runs = "job"`, a service account of its own, and a grant for each secret it is
  given and each service its connections reach. Its image, arguments, variables
  and limits are the ones the bundle declares, in every environment.
- The file is yours to read, edit and apply. Cloister runs no Terraform, writes
  no secret's value, and never writes the file again.
- What the file does not know is a variable that its header names: the region, a
  subnetwork for a bundle that calls another inside the project's network, and
  the project's number where an address is predicted.
- `cloister inspect --terraform` holds the plan to `cluster.toml`.

A program that runs on a kind cluster needs one thing more on Cloud Run: it sends
an ID token with each call of a service that is not open to anyone. [The
guide](docs/deployment/cloud-run.md) says how, and has a module that is whole.

CI applies an example to a stand-in for Google's API, and holds what that was
asked for to `cluster.toml` (`task smoke:lowered-cloud-run`). Nothing was applied
to a Google Cloud project.

**Upgrade.** A `cloudRun` placement row that names a `manifest` names one that
ends in `.tf`, and it lists no `extraManifests`. Nothing read either before, so
take out of such a row what is refused now.

The decision is
[ADR-0070](docs/adr/0070-placements-and-channel-strength.md) §2, amended
2027-01-01.
