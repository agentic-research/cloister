### 2026-12 — A cluster.toml writes no confinement grant (`cloister-ca2582`)

`[bundles.confinement]` listed paths, hosts, one listener and a credential
source a bundle might touch, in the terms of LLO's confinement/v1. A bundle
placed in a microVM was already refused one. Every other placement read nothing
of the table, so a file that wrote one passed every check and changed nothing.

A bundle declares what it needs
([ADR-0078](docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md)
§9), and the parser refuses the table wherever the bundle runs, saying what to
write in place of each grant:

| Written | Declare |
|---|---|
| `fs.allow` | `workspace` or `state`, in the bundle's `[bundles.external]` |
| `network.allowHosts`, for another bundle | a `[[connections]]` row |
| `port` | a `[[bundles.ports]]` row |
| `credentialSource` | an env row that names a secret |

Which hosts outside the cluster a bundle may reach has no field yet: it is to be
a capability (`cloister-1569a0`), declared once something holds it.

- No shipped cluster wrote the table, and nothing generated from one changes. A
  launch plan grants the sockets `cloister runtime plan` derives from the
  bundle's ports and connections, as it did.
- `cloister/confinement/v1` is no longer among the capabilities cloister
  provides to an input wherever its bundle runs, so an input that requires it is
  refused as unsatisfied.
- `lint:bundle-isolation`'s Inv 11, which held what a table said to LLO's
  schema, is gone, with the test that compared the two's fields.
