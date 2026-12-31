### 2026-12 — callers outside the cluster reach a Knative bundle where its port says so, and by no other way (`cloister-ca2582`)

- A bundle placed `knative` answers outside its cluster by the route Knative
  gives its Service, where its port has `expose = "edge"`.
  `cloister cluster k8s` refuses whatever else in its manifest would lead
  callers there: an Ingress, a route of the Gateway API, a Service of type
  `NodePort` or `LoadBalancer`, and a Route or a DomainMapping of a Knative
  Service whose port has not
  ([ADR-0070](docs/adr/0070-placements-and-channel-strength.md) §2).
- A DomainMapping in its manifest gives such a bundle a name of your own. [The
  guide](docs/deployment/cluster-in-a-pod.md#kubernetes-and-knative) has one.
- A bundle that exposes no port is held too: its Knative Service has the label
  that keeps it inside the cluster.
- A Role lets a Knative bundle's program write none of these objects. A
  `kubernetes` bundle's manifest holds no Knative Configuration or Revision,
  as it held no Knative Service, and no Role lets its program write any of the
  three.
- A ClusterDomainClaim is in no namespace, so no bundle's manifest holds one.

**Upgrade.** Run `cloister cluster k8s` again. It names each such object and
right, with what to do. Where callers outside the cluster are to reach the
bundle, set `expose = "edge"` on its port, and take the label
`networking.knative.dev/visibility: cluster-local` out of its Service's
manifest. A DomainMapping of that Service is taken then. Where none is to,
take the object out of the manifest and delete it from the cluster, since
applying the manifests again deletes nothing:
`kubectl delete -n <namespace> domainmapping/<name>`. Whoever runs the cluster
applies a ClusterDomainClaim before these manifests, and an Ingress in front
of Knative's own, each apart from them.
