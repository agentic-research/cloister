### 2026-12 — a bundle whose program needs root says so (`cloister-ca2582`)

- A bundle declares that its program needs root, `needsRoot = true` under
  `[bundles.external]`
  ([ADR-0078](docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md)
  §11). It is started as root, and keeps root's rights over the files and users
  of its own container: to change a file's owner or mode, reach any file, end
  any process and go on as another user.
- Any other bundle's program keeps none of root's rights, and can gain none,
  under compose and in the manifests `cloister cluster lower` writes for
  Kubernetes and Knative. Until now it had what its engine gives: a program that
  starts as root got fourteen of root's rights from Docker and eleven from
  podman. A program told a port below 1024 keeps the right to listen there.
- `cloister cluster up` names each service whose image starts as root and whose
  bundle does not declare that it needs root, and says what to declare. A
  lowered manifest says it in its header.
- A bundle that declares both `needsRoot` and `workspace` is refused, since one
  given the workspace runs as the workspace's owner. `cloister runtime plan`
  refuses one that needs root and runs as a process of the host's.

**Upgrade.** Write `needsRoot = true` under `[bundles.external]` for each bundle
whose image starts as root and changes a file's owner or goes on as another
user, as the official images of PostgreSQL, Redis, MariaDB, RabbitMQ and nginx
do. Without it such a program ends with `Operation not permitted`. The images
this repository's own cluster and its recipes run need nothing. Run
`cloister cluster generate`, then `cloister cluster up`, which makes each
container of a running cluster anew and keeps the state its bundle declares. On
Kubernetes, `cloister cluster lower` leaves a manifest that exists as it is:
delete the ones it wrote and run it again, or give each container the
`securityContext` it would write.
