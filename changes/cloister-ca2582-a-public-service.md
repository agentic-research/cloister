### 2027-01 — A plan may open a service that `cluster.toml` lets anyone reach (`cloister-ca2582`)

`cloister inspect` reports a connection as `contradicted` where the plan lets
anyone call its target: the connection names one caller, and the plan admits
all of them. It said so even where `cluster.toml` lets callers of any kind
reach the port (`expose = "edge"`), so a check of a public service that
another workload calls could not pass.

A grant to anyone (`allUsers`), or an invoker check that is turned off
(`invoker_iam_disabled`), is now evidence for a connection into such a port.
For a port that `cluster.toml` keeps inside, it is a contradiction as before.

[The guide](docs/plan-checker.md#who-may-call-each-service) now says what the
check makes of who may call a service, and of who reaches it from outside.

**Upgrade.** Nothing to do.
