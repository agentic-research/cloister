### 2026-12 — a pod holds a token for its cluster's API server only where its bundle calls that server (`cloister-ca2582`)

- Kubernetes gives each pod its service account's token, unless the pod's
  manifest says not to. `cloister cluster lower` now writes
  `automountServiceAccountToken: false` in the `spec` of each pod whose bundle
  does not declare that it calls its cluster's API server
  ([ADR-0078](docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md)
  §14). A bundle declares that by a connection to that server's Service,
  `kubernetes` in namespace `default`.
- `cloister cluster k8s` holds a manifest you wrote to the same, for a bundle
  placed `kubernetes` or `knative`. It refuses a pod that does not say so, and a
  volume or a Secret that brings a token for that server. The refusal names
  each, with what to write.
- Where a bundle does declare the call, a token that its manifest gives a pod
  shows that the connection is used. Such a connection was `unknown` before,
  unless a value named the server's address, so `--fail-on unknown` refused it.

**Upgrade.** Run `cloister cluster k8s` again. It lists each pod that needs the
line, those of a manifest an older cloister lowered among them: write it in the
pod's `spec`, or delete that manifest and lower it again. Where a program calls
the cluster's API server, declare the connection and `outside = "any"`; its
manifest needs no change. Then apply what `cluster k8s` writes: each Deployment
makes its pods anew. The pods of a Job can't be changed, nor can a Pod that a
manifest holds by itself: delete one that is on the cluster first, or `apply.sh`
stops there.
