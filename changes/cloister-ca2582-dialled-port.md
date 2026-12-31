### 2026-12 — a Kubernetes bundle that a microVM calls keeps its other ports held (`cloister-ca2582`)

- A bundle placed `microvm` reaches one placed `kubernetes` through a node port.
  Every connection into that bundle then had strength `none`, whichever of its
  ports it reached. Now only those into the dialled port do, and the bundle's
  other ports are held as any other bundle's are
  ([ADR-0070](docs/adr/0070-placements-and-channel-strength.md) §3). A connection
  into one of them may ask for `minStrength = "policy"`.
- The dialled port gets a Service of its own, of `type: NodePort`, and the one
  that has the others stays inside the cluster. The header of the manifest that
  `cloister cluster lower` writes says what to add.

**Upgrade.** Run `cluster k8s` again. Where a microVM bundle dials one port of a
bundle that has others, it refuses the Service that publishes them all. Take
`type` and each `nodePort` out of that Service. After it in the file, add a
second one of `type: NodePort`, for the dialled port alone, with the `nodePort`
that port had. (Before it, the cluster refuses the node port, which the first
one still has, until you apply the directory again.) If callers outside the
cluster are to reach another port too, give that one `expose = "edge"` in
`cluster.toml`.
