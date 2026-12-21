### 2026-12 — A lease refusal for want of a CA bundle records why

- When the lease gate could not get a CA bundle, its refusal event said only
  that the bundle was unavailable. It now carries the `CaUnavailableError` as
  `err`: the anchor's binding when none is set, or why notme's bundle was
  refused, with what a fetch threw as its cause
  ([ADR-0085](docs/adr/0085-every-lease-refusal-is-recorded.md), amended
  2026-12-21; threat model §6.5). The response is unchanged.
