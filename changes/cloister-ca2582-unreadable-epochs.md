### 2026-12 — A gateway that cannot read its epochs says so

- The discovery index (`/.well-known/interlace/index.json`) and the epochs of
  the gateway's receipt keys (`/interlace/ca-bundle`, and an epoch's own entry
  beneath it) answer 503, `{"error":"epochs_unavailable"}`, when the trust
  store cannot be asked for them, and the gateway logs why. The answer is not
  to be cached ([ADR-0007](docs/adr/0007-interlace-substrate.md), amended
  2026-12-24).
- The index had listed no epochs then, which is what it says of a gateway that
  has recorded none, and the other two had failed with no answer of their own.
