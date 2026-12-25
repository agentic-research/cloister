### 2026-12 — A relayed request whose peer gives no answer gets a 502

- A request the gateway relays, to a tenant, to notme at `/identity/*` or to
  an `httpProxy`'s upstream, is answered 502 when its peer gives no answer,
  and the gateway logs the binding it went through, with `"target":"relay"`
  ([ADR-0002](docs/adr/0002-edge-router-protocol-agnostic-backends.md),
  amended 2026-12-25). Its client's connection had been closed with no
  answer, or it had got the runtime's bare 500.
