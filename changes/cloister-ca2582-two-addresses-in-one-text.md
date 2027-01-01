### 2027-01 — Two addresses side by side in one text are each held to their connection (`cloister-ca2582`)

An argument or a variable's value may name two addresses, with nothing between
them that says where the first one ends:

```toml
value = "${CLOISTER_CONNECTION_HOST_orders-db}-${CLOISTER_CONNECTION_HOST_api}"
```

`cloister inspect --env` said of such a text that it could not tell the two
apart (`unknown`). Of a few it said that an address was another connection's,
where a placement would have written the same text. It now reads the text
every way that it can be read. The text is the bundle's if one of those gives
each connection its own address, and `contradicted` if none could.

[ADR-0074](docs/adr/0074-the-graph-is-derived-cluster-toml-holds-intent.md)
§7, amended 2027-01-01.
