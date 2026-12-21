### 2026-12 — The cluster.toml writer keeps every value the parser reads

`cloister cluster generate` writes a cluster.toml back in canonical form, and
the writer left two values out, so they were erased from the operator's file:
`[gateway.policy] requireInterlock = true` with no other policy field, which
then read back as false and turned the policy off, and an input connection's
`socketPath` or `vaultSlice` when its transport was unset. The writer now
writes each, and refuses an input row that names no input, as the parser
does, rather than leaving it out. A test writes a file for every key the
published cluster.toml schema offers, at each value it takes, and holds the
writer to read it back as the parser read it (`readClusterShape`, the
parser's read before its checks of what the cluster declares).
