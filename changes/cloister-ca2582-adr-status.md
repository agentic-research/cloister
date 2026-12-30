### 2026-12 — Each architecture decision's status says whether it is in force (`cloister-ca2582`)

- **[`docs/adr/INDEX.md`](docs/adr/INDEX.md) says which decisions the code is to
  follow.** It called 38 of the 89 proposed and one a draft. 26 of those are what
  the code does, the lease gate's one authority (ADR-0053) and the one graph
  (ADR-0075) among them, and are accepted now. Where part of one is not built, or
  a later decision changed it, the ADR says so. ADR-0030 is marked amended: the
  decisions of its amendment are ratified, and the rest of it waits, as it says,
  for a tenant in production. The other 12 stay proposed: they are not built, or
  only in part.
- **An ADR states its status in its frontmatter alone.** 20 stated it in a list
  under their title, three of them in both places. `task adr:index` refuses an
  ADR that does. It also refuses one whose frontmatter is no YAML, as ADR-0009's
  was, so GitHub showed an error in its place.
- **What a check of `task lint` holds is a decision in force**, by a test of
  [`lint/README.md`](lint/README.md): each ADR a row gives as its rail's origin
  is accepted or amended.
