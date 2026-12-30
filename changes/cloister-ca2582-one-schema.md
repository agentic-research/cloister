### 2026-12 — What a gateway serves is defined once, where a cluster declares it

- A route, a backend, a vault service, the actor and the policy each have one
  definition now, in `manifest/cluster.capnp`. The gateway's own schema,
  `manifest/cloister.capnp`, defines `Gateway` and imports the rest (ADR-0031,
  amended 2026-12-30). Each had been written in both files, and what the two
  said of a field had come apart. The one that stays says what the code does.
- A gateway's declaration admits what a `cluster.toml` can say. A
  `gateway/gateway.json` written by hand that names a vault service's injection
  `passthrough` is refused now, as one that names a backend's retired
  `httpForward` kind was already.
- A field of `[gateway]` that the gateway's declaration has too reaches it with
  nothing more to edit. A hand list of four fields chose them before.
