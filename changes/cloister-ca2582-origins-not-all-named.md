### 2026-12 — An origin set says when its sources are not all named

- The set of what an `mcpProxy` backend's upstream answers holds two origins:
  the endpoint the gateway asked, which cloister vouches for, and
  `interlace:unnamed-origin`, which nobody does. The second says that the
  content may derive from sources the set does not name. So the set, and every
  union with it, derives `origin-asserted`, whichever authorities its reader
  trusts ([ADR-0065](docs/adr/0065-receipts-carry-an-origin-set.md), amended
  2026-12-26).
- A peer that calls `bead_create` says that its `origins` are not all it has by
  adding `interlace:unnamed-origin`, as the tool's schema tells it. Nobody
  vouches for it there either, so a reader that trusts the peer does not take
  its list for the whole.
- `origins_hash` in the receipt for a call such a backend serves is the digest
  of that set, so its value changes. What the key means does not.
- A stored origin set is read whole or not at all: one that holds an entry that
  cannot be read makes no claim (`parseOrigins`).
- `lint:origin-derivation` refuses an origin entry written outside
  `src/wire/origin.ts`, as it does a confidence.
- The [threat model](docs/security/threat-model.md) closes row 21.1, and row
  21.7 names the stages that state no origin yet.
