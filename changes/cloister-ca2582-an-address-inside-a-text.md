### 2026-12 — An argument or a variable's value names where a connection is dialled (`cloister-ca2582`)

An env row bound to a connection gives a program one variable that holds one
URL. A program that takes a host and a port apart, an address in an argument,
or one inside a text of its own could only be given a literal, which is right
in one environment. `args` and an env row's `value` now name the connection
there, and each placement writes its address in:

```toml
[bundles.external]
args = ["--upstream", "${CLOISTER_CONNECTION_ADDR_payments}"]

[[bundles.external.env]]
name = "DB_DSN"
value = "app@tcp(${CLOISTER_CONNECTION_ADDR_orders-db})/shop"
```

`${CLOISTER_CONNECTION_ADDR_<connection>}` is the host and the port it is
dialled at, `${CLOISTER_CONNECTION_HOST_<connection>}` and
`${CLOISTER_CONNECTION_PORT_<connection>}` one of the two, and
`${CLOISTER_CONNECTION_URL_<connection>}` what an env row bound to the
connection holds.

- Compose, `cloister cluster lower` for Kubernetes and Knative, a microVM's
  launch plan and `task cluster:dev` each write it.
- `cloister inspect --env` compares the text around each address, and holds
  the address to the connection.
- What no placement could give is refused when `cluster.toml` is read: a
  connection that the bundle does not declare, one that reaches a unix socket,
  and the URL of a protocol that has none.

**Upgrade.** An env row bound to a connection whose protocol has no URL form,
`art.mysql` for instance, is now refused when `cluster.toml` is read. No
placement could give such a row an address. One whose connection reaches a
unix socket is taken as before, and so is one whose variable every environment
reads from a secret. The refusal says which text to write in its place.

[ADR-0078](docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md)
§5 and [ADR-0074](docs/adr/0074-the-graph-is-derived-cluster-toml-holds-intent.md)
§7, amended 2026-12-31.
