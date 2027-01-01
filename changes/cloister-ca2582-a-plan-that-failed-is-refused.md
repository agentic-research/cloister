### 2027-01 — `inspect` refuses a plan that failed (`cloister-ca2582`)

`terraform show -json` renders a plan that failed, with what could be planned
and no more. `cloister inspect` read it as any other, so a workload that could
not be planned was not there, and nothing said why.

- A plan that failed is refused, in a check and a draft
  ([ADR-0073](docs/adr/0073-resource-facts-are-imported-never-granted.md)).
- A plan that says it is not complete, as Terraform does of one made with
  `-target`, is read. The report and the draft say that it is not.
- A bundle whose workload is not in the inputs is reported `unknown`, also
  where a Kubernetes Service, a namespace or a database has its name
  ([ADR-0074](docs/adr/0074-the-graph-is-derived-cluster-toml-holds-intent.md)).
  Each had counted as the workload.

**Upgrade.** Where a plan is refused, correct what `terraform plan` reported
and render the new one. With `--fail-on unknown` a check now also fails for a
plan that is not complete, and for a bundle whose workload the plan does not
have, whatever else has its name.
