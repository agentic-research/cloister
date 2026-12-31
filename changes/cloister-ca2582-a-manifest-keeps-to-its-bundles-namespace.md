### 2026-12 — a bundle's manifest keeps to its bundle's namespace, and lets no program undo what holds it there (`cloister-ca2582`)

- `cloister cluster k8s` refuses what is the whole cluster's in a bundle's
  manifest: an object of a kind that is in no namespace, such as a ClusterRole,
  a CustomResourceDefinition or a PersistentVolume, but for the bundle's own
  Namespace ([ADR-0078](docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md)
  §15). It refuses an address that a manifest lists for a Service too
  (`externalIPs`, an EndpointSlice): the cluster gives a Service its addresses,
  and lists the pods that answer for it.
- It reads what a manifest lets the bundle's program do at its cluster's API
  server. A Role that the program is bound to is refused where it lets the
  program change what holds it there, such as its Namespace and the
  NetworkPolicies, reach past its bundle, or take rights that it was not given.
- A RoleBinding gives rights to the bundle's own programs, or to people. One is
  refused that takes in another bundle's account or everybody's, that binds a
  program to a role the manifest does not hold, or that gives a program rights
  in a namespace that another bundle is in.

**Upgrade.** Run `cloister cluster k8s` again. It names each such object, right
and binding, with what to do. Take what is the whole cluster's out of the
manifest, and have whoever runs the cluster apply it before these manifests. One
that is on the cluster stays there until somebody deletes it. A PersistentVolume
that was in a manifest names the claim it is for (`claimRef`). A Service of a
`kubernetes` bundle that listed `externalIPs` gets type `LoadBalancer` or
`NodePort`. In place of a ClusterRole and its binding, write a Role and a
RoleBinding that give what the program needs in its own namespace. The API
server doesn't change which role a binding gives (`roleRef`): delete a binding
that is to give another one before you apply it.
