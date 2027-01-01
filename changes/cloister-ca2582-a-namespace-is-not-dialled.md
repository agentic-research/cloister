### 2027-01 — `inspect` counts no namespace as dialled (`cloister-ca2582`)

A configuration may write a program's address from the names of a Service and of
its namespace:

```hcl
value = "http://${kubernetes_service_v1.books.metadata[0].name}.${kubernetes_namespace_v1.shop.metadata[0].name}.svc:8080"
```

`cloister inspect` read two dials there, one of them to the namespace, which no
connection can name. So a check failed where the program's one connection was
declared. Nothing answers at a namespace, so a reference to one is no dial now
([ADR-0074](docs/adr/0074-the-graph-is-derived-cluster-toml-holds-intent.md)
§2), and `inspect --draft` has no note on one.
