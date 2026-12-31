### 2026-12 — a Kubernetes manifest asks for no more than its bundle declares (`cloister-ca2582`)

- `cloister cluster k8s` reads what each container of a manifest keeps of root's
  rights, and refuses one that keeps more than its bundle declares
  ([ADR-0078](docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md)
  §12). A container, an init container too, says in its `securityContext` that
  it drops what its bundle does not declare, can gain nothing and has its system
  calls filtered, as one that `cloister cluster lower` writes does. The refusal
  names each that does not, and prints the lines to write.
- It refuses a pod that asks for what is its node's: its network, processes,
  shared memory or files, a privileged container, a profile that does not hold
  it, most kernel settings, and a probe that its node makes of another host.
- The Namespace it writes for a bundle placed `kubernetes` has the cluster
  refuse each such pod, whatever makes it, by Kubernetes' level `baseline` as
  release 1.37 has it. A Namespace that a manifest declares is copied as it is,
  and one that asks for no level is printed as `unknown`, which
  `--fail-on unknown` refuses.

**Upgrade.** Run `cloister cluster k8s` again, and apply what it writes. It
lists each container that needs the lines, those of a manifest an older cloister
lowered among them: write them, or delete that manifest and lower it again.
Declare `needsRoot = true` for a bundle whose program needs root. Give a bundle
a node's directory by a claim (`persistentVolumeClaim`), from a PersistentVolume
applied apart from the manifests. Label a Namespace that a manifest of yours
declares `pod-security.kubernetes.io/enforce: baseline`. One that `cluster k8s`
writes gets that label when you apply it, in place of a level you set there by
hand: to keep another, declare the Namespace in the bundle's manifest. Do that,
with the level `privileged`, where your cluster adds a container to each pod
that changes the pod's network, as a mesh's may.
