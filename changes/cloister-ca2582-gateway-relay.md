### 2026-12 — A relay hands on no field of a connection, and no interim response

- A request the gateway relays, to a tenant, to notme at `/identity/*` or to an
  `httpProxy`'s upstream, goes on without the header fields that belong to its
  client's connection, and its answer returns without its peer's: `Expect`,
  `Proxy-Authorization`, `Proxy-Authenticate`, `Proxy-Connection` and whatever
  `Connection` names (RFC 9110 §7.6.1). What a client sees of it:
  - An upload sent with `Expect: 100-continue`, as curl sends a large one, gets
    its peer's answer. Where the peer replied `100 Continue`, it had got that.
  - A peer whose first response is an interim one (1xx) gave no answer, so its
    client gets the 502, and the gateway's log line says `InterimResponse`.
  - A WebSocket opens through the gateway as before.
- The vault reads an upstream's answer by the same rule: the fields of the
  upstream's connection no longer reach the caller.

  ([ADR-0002](docs/adr/0002-edge-router-protocol-agnostic-backends.md), amended
  2026-12-26.)
