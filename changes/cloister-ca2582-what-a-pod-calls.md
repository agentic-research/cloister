### 2026-12 — a pod calls only what its bundle declares (`cloister-ca2582`)

- `cloister cluster k8s` writes a NetworkPolicy on what the pods of each bundle
  may call, beside those on who may call a bundle on Kubernetes
  ([ADR-0070](docs/adr/0070-placements-and-channel-strength.md) §4). A bundle on
  Kubernetes or Knative calls the pods its connections reach, and port 53, where
  names are looked up. One that calls anything else, a host outside the cluster
  or the cluster's own API server, declares `outside = "any"`
  ([ADR-0078](docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md)
  §10), and the policy holds none of its pods.
- So a bundle that declares no connection to it is refused a Knative Service, a
  Service cloister does not place, and a port a microVM dials. A pod that is no
  bundle's still reaches each, so `cloister cluster graph` still gives those
  edges the strength `none`.
- `cloister cluster graph` says that a policy keeps such a bundle from hosts
  outside. A cluster that connects a bundle to the API server's Service,
  `kubernetes` in namespace `default`, is refused when the bundle does not
  declare `outside = "any"`.
- What `cloister inspect --draft` writes says that the inputs do not tell which
  bundles call hosts outside.

**Upgrade.** Before you apply what `cluster k8s` writes, look at what each bundle
on Kubernetes or Knative calls. Write `outside = "any"` under
`[bundles.external]` for one that calls a host outside the cluster, its API
server, a node or a cloud's metadata server. Declare a connection for each other
Service it calls. If your cluster adds a sidecar to pods, admit what that calls
by a NetworkPolicy of your own. A pod that is running is held too, once its
bundle's directory is applied. A local kind cluster holds all of this from kind
0.32: an older one lets a pod call the node it runs on.
