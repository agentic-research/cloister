### 2026-12 — The origin set is specified, with vectors

- interlace-spec 0.2.0-draft gains
  [ORIGINS.md](interlace-spec/0.2.0-draft/ORIGINS.md): what the set that a
  receipt's `origins_hash` commits to is, the one text it is written as, its
  digest, and what a reader derives from it. Its
  [vectors](interlace-spec/0.2.0-draft/test-vectors/origins.json) hold each
  rule, and cloister's module reproduces every one
  ([ADR-0065](docs/adr/0065-receipts-carry-an-origin-set.md), amended
  2026-12-26). What cloister writes is unchanged.
- A stored set is read from that text and from no other (`parseOrigins`): one
  out of order, or with white space or an origin twice, makes no claim.
- RECEIPTS.md no longer says that the set is disclosed under scope: no surface
  gives it yet.
- The [threat model](docs/security/threat-model.md) closes row 21.6. Row 21.3
  says that a digest does not hide a set that can be guessed, and has that open
  before a receipt commits to sources that were read.
