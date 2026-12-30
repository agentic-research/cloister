### 2026-12 — `cluster up` starts a cluster with podman or docker, through Docker Compose (`cloister-ca2582`)

- `cloister cluster up` looked for nerdctl first, and could start no cluster with
  it, which no CI job had tried. It now drives podman, or docker where there is no
  podman, the two engines CI starts a cluster with
  ([ADR-0009](docs/adr/0009-compute-substrate-portability.md)).
- It asks the compose it is given what it is, and starts nothing with one that is
  not Docker Compose. With podman-compose, a bundle that has a relay did not start,
  and version 1.0.6 ended as if it had.
- `cluster up` replaces a cluster another compose started, and `cluster down` takes
  one down. Docker Compose does neither: it finds its own containers by a label
  podman-compose does not write.
- `cluster down` ends with 1, and says what is left, where the compose it is given
  ends well and leaves a container of the cluster's.
- Where a command says why it failed over several lines, the last two that say
  anything are printed. A blank one had counted as one of them.
- [The deployment guide](docs/deployment/cluster-in-a-pod.md) copies a state out of
  its volume as a user who may read it: with `sudo` on Docker, and with `podman
  unshare` on podman. It says what a request in flight becomes when a cluster
  stops: compose stops the containers together, and kills after 10 seconds.

**Upgrade.** Where nerdctl is the only engine, install podman or docker. Where
`podman compose` runs podman-compose, install Docker Compose (`docker-compose-v2` on
Ubuntu, `docker-compose` on Debian and Fedora), and name its program in
`PODMAN_COMPOSE_PROVIDER` where `podman compose` still runs the other. The next
`cloister cluster up` replaces the cluster podman-compose started, and keeps its
state.
