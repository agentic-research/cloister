### 2026-12 — what writes the compose file is given only what varies (`cloister-ca2582`)

- The functions that work out what compose runs took an environment, and every caller
  gave them `compose`, the one a compose file is written for
  ([ADR-0070](docs/adr/0070-placements-and-channel-strength.md) §2). They read it
  themselves now.
- The function that writes one container took seventeen arguments. It takes the bundle,
  its tenant, and what the whole file is written from.
- A bundle's image is worked out once, so one that has none is warned of once, however
  many tenants it runs for.
- A `perTenant` bundle placed where it runs once is refused as its placements are read,
  before its connections are.
- New tests hold that compose carries a connection to its target for env `compose`,
  whatever the connection and its ends are given for another environment, and that the
  image a producer names for a bundle comes before the one its inputs name.
