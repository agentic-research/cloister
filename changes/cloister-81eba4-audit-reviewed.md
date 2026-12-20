### 2026-12 — The cross-repo audit is a dated record, reviewed against the four trees

- [`docs/cross-repo-audit.md`](docs/cross-repo-audit.md) was filed
  2026-05-18 and still said "no work has been done against any of the items
  here yet", and called itself the live ledger of what needs cross-repo
  coordination. Two of its five findings had been closed since, and nothing
  kept the page to the trees.
- It is a dated record now. Each finding keeps the text it was filed with and
  gains what the review of 2026-12-20 read, at a named commit of
  ley-line-open, notme and signet. The page says it is not kept current, and
  that a finding's state is in its bead or its ADR.
- What the review read: the `leyline-sign` crate is one crate, ley-line-open's
  (cloister's and signet's forks are deleted), and notme's `vault/` is
  deleted. ADR-0028 is still Proposed, with its mapping document and its lint
  in place and no sibling citing either. The interlace spec's consumers still
  have no pin and no list. The schema-bridge tool moved to ley-line-open, and
  notme keeps its copy.
- A sixth overlap is recorded: `manifest/identity.capnp` is cloister's copy of
  notme's schema, kept equal to it by hand.
