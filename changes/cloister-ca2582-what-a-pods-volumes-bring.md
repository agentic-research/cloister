### 2026-12 — a pod's volume is its namespace's, a claim or an image (`cloister-ca2582`)

- `cloister cluster k8s` takes the nine kinds of volume that Kubernetes' level
  `restricted` admits by its release 1.37, and refuses any other by name, such
  as `nfs`. A pod's node gets such a volume for it, so no policy on what the
  bundle calls holds it
  ([ADR-0078](docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md)
  §12). A share, a disk or a directory of a node's reaches a pod by a claim.
- A volume that a driver of the cluster's makes of what the manifest says to
  it (`csi`, by its `volumeAttributes`) is printed as `unknown`.
  `--fail-on unknown` refuses it.
- With `--locked`, an image that a pod has as a volume is held to a digest, as
  a container's is
  ([ADR-0083](docs/adr/0083-every-placement-runs-images-by-digest-resolved-for-you.md)
  §5).

**Upgrade.** Run `cloister cluster k8s` again. It names each such volume.
Write a PersistentVolume for it, apart from the manifests, that names a claim
of the bundle's (`claimRef`), and put that claim in the bundle's manifest, in
the volume's place. Apply the PersistentVolume, then what `cluster k8s`
writes. On Knative, first set `kubernetes.podspec-persistent-volume-claim` to
`enabled` in its ConfigMap `config-features`. With `--locked`, write the
digest of each image that a pod has as a volume.
