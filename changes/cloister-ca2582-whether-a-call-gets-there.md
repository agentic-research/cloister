### 2027-01 — `inspect` says where a call cannot get there (`cloister-ca2582`)

On Cloud Run, a service whose `ingress` is internal takes only what comes by
its project's network, and a Cloud SQL database's private address is in a
network too. `cloister inspect` called a connection `evidenced` once the plan
gave the caller the address. Now it also reads what the caller sends by a
network: its `vpc_access`, or the annotations of a service of Cloud Run's
first API version.

- A connection whose calls do not get there as the plan stands is `unknown`,
  and the finding says what is missing. It is not `contradicted`: the program
  may have Cloud Tasks make the call, or the network's name server may give
  the service a private address.
- A first plan is read as the state is. It has no address of a database that
  it makes, and says which attribute of it a variable is taken from.

**Upgrade.** Some connections that were `evidenced` are `unknown` now, which
fails a check that runs with `--fail-on unknown`. Give such a caller a
`vpc_access`, with `egress = "ALL_TRAFFIC"` where it calls a service inside. A
file that `cloister cluster lower` wrote has it. [The
guide](docs/plan-checker.md#whether-a-call-gets-there) has the block.

The decision is
[ADR-0074](docs/adr/0074-the-graph-is-derived-cluster-toml-holds-intent.md)
§4, amended.
