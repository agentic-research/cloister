### 2027-01 — A draft names a connection where a text has its address (`cloister-ca2582`)

`cloister inspect --draft` copied an argument, and a value that has an address
among other text, as the plan has them. That address is one environment's: a
bundle drafted from production and lowered for a second cluster was started
with production's host, and the draft did not say so.

The draft now has the connection's name there
([ADR-0074](docs/adr/0074-the-graph-is-derived-cluster-toml-holds-intent.md)
§7), and each placement writes its own address in:

```toml
args = [ "--upstream=${CLOISTER_CONNECTION_ADDR_server}" ]
```

- The text around the address is kept. A variable that is one URL is bound to
  the connection, as before.
- An address that no connection gives is left as it is: the workload's own,
  one of a workload that is not drafted, one of a Service where the plan does
  not show which workload answers, or one at another port than the connection
  is dialled at. The header says whose each is, and where.
- A variable that is taken from elsewhere is drafted where its text is a
  workload's host, or a host and a port, and nothing else. Where it has more,
  the header says what stands for the address.
- Where a peer dials another number than the program listens on, the bundle's
  placement says so: 80 for a Knative Service, and for another workload of one
  port the number that the plan's texts give, where they give one.
- A connection to a workload of several ports goes to the first, as before,
  and the header says that which one is dialled was not read.

A `cluster.toml` that exists is not changed. Where one was drafted before,
`inspect --draft` over the same plan shows what to write in place of each
address.
