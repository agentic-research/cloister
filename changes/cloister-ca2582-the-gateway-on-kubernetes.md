### 2027-01 — The gateway may be placed on Kubernetes (`cloister-ca2582`)

`cluster.toml` was refused where it placed the bundle that runs the gateway on
Kubernetes. It may be placed there now, as any other bundle is:

```toml
[[bundles.placements]]
env = "prod"
kind = "kubernetes"
manifest = "cloister-router.yaml"
```

- `cloister cluster lower` writes its manifest, with a claim for its state.
- `cloister cluster k8s` writes what the gateway serves beside that, from
  `cluster.toml` as it is now: one ConfigMap, `cloister-gateway`, which the
  gateway's container has at `/etc/cloister`.
- The gateway reads it once, as it starts. So the copy of its manifest that is
  applied says in an annotation of its pods which it is. After you edit a route,
  write the directory again and apply it: that brings the new files and a pod
  that serves them. Where nothing that the gateway serves has changed, its pod
  stays.
- A manifest of your own is held to this, and a refusal says what to write. One
  whose Role lets a program of that bundle change a ConfigMap is refused too.

[The guide](docs/deployment/cluster-in-a-pod.md#the-gateway-on-kubernetes) says
how its image reaches the cluster, which names it answers to there, and how to
go back. A gateway placed `knative` or `microvm` is still refused.

CI places this repository's own gateway on a kind cluster, calls its tools under
a lease, and takes a route out under it (`task smoke:lowered-gateway`).

**Upgrade.** Nothing to do.

The decision is
[ADR-0090](docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)
§4, amended 2027-01-01.
