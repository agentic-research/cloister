### 2026-12 — who may call a bundle on Kubernetes is one policy (`cloister-ca2582`)

- `cloister cluster k8s` writes one NetworkPolicy on who may call a bundle,
  `cloister-admits-<bundle>`, with a rule for each connection into it
  ([ADR-0070](docs/adr/0070-placements-and-channel-strength.md) §4). It wrote one
  for each connection. Applying a bundle's directory again replaces the policy,
  so a connection taken out of `cluster.toml` is refused.
- Two connections whose names join alike are both admitted, bundle `a`'s `b-c`
  and bundle `a-b`'s `c` for example. A connection into a bundle on Kubernetes may
  have any name `cluster.toml` takes.
- The annotation `cloister.art/admits` says which connection each rule is for.
  The label `cloister.art/bundle` on each policy says which bundle it is written
  for.

**Upgrade.** Run `cluster k8s` again and apply each bundle's directory. Then
delete the policies an earlier `cluster k8s` wrote for a connection, since
nothing replaces them. Their names begin with `cloister-allow-` or
`cloister-bridge-`, and they are among what this lists:

```sh
kubectl get networkpolicies --all-namespaces \
  -l 'app.kubernetes.io/managed-by=cloister,!cloister.art/bundle'
```

Keep any other it lists: it holds a bundle whose directory has not been applied
again.
