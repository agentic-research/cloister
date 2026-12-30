### 2026-12 — what is left on a Kubernetes cluster is listed (`cloister-ca2582`)

- `cloister cluster k8s` writes `leftovers.sh` beside `apply.sh`. Applying a
  cluster's directories deletes nothing, so a bundle taken out of `cluster.toml`
  runs on. The script lists each such bundle, and each that is applied in another
  namespace now ([ADR-0071](docs/adr/0071-who-owns-a-running-workload.md),
  amended 2026-12-30). It deletes nothing, and [the deployment
  guide](docs/deployment/cluster-in-a-pod.md#kubernetes-and-knative) says what to
  delete.
- Each NetworkPolicy `cluster k8s` writes has two labels more,
  `cloister.art/cluster` and `cloister.art/env`, so the bundles of two
  `cluster.toml` on one Kubernetes cluster are told apart.
- `cluster k8s` refuses a cluster's name or an env that Kubernetes takes in no
  label: one longer than 63 characters, or one that ends with a hyphen, for
  example.

**Upgrade.** Run `cluster k8s` again and apply each bundle's directory. A bundle
that had left before then is not listed, since its policies do not say which
cluster they are for. They are among what this lists, with those of each bundle
whose directory has not been applied since:

```sh
kubectl get networkpolicies --all-namespaces \
  -l 'app.kubernetes.io/managed-by=cloister,!cloister.art/cluster'
```
