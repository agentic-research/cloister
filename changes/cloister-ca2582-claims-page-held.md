### 2026-12 — The claims page is held to the threat model it sums up (`cloister-ca2582`)

[`docs/security/load-bearing-claims.md`](docs/security/load-bearing-claims.md) is
the short version of the threat model's test contract, and nothing held it, so it
said things that had stopped being so: that a lease counter's row stores a
signature, that the per-bundle vault was not built, that the 0.2.0 vectors were
still to come. It is written anew, each statement read against the code and the
row it rests on.

`lint:test-contract` reads the page too. It names each row of the contract by its
ID in a code span, such as `L.21`, an open one under a heading *Open* and no other
there. So a row that opens, closes or goes fails the gate until the page says so.
The rail reads which rows the page names, not what the page says of them.

The threat model's own lists of doubts and gaps (§4, §10, §12, §13) are read
again: what has closed since is said to be closed, and by which row.

Other lines that no longer held are corrected:

- [ADR-0021](docs/adr/0021-per-bundle-vault-instances.md) announced a lint rule
  against two `vaultProxy` routes with one vault name. None is needed: a gateway
  has one such route, and a declaration with a second is refused.
  [ADR-0013](docs/adr/0013-slice-grant-enforcement.md)'s table says how a call out
  of a credential's slice is answered, and which file asks the upstream.
- The pages of [mache](docs/tenants/mache-mcp.md) and
  [canonical-hours](docs/tenants/canonical-hours-mcp.md) quoted a row of
  `cluster.lock.toml` by hand. They say what is in it, and link to it.
- Example paths and citations name a file by its repository, where they had named
  one machine's directories.
- Two tests of `cluster.compose.yaml`'s labels are gone. One called none of
  cloister's code, and the other read the committed file line by line. The file
  is written and read back whole by two YAML readers
  (`cli/lib/yaml-text.mjs`), and `cli/test/cluster/compose-file.test.mjs` holds
  every awkward string to it.
