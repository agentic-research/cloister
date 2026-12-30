### 2026-12 — `cluster up` and `cluster down` remove what `cluster.toml` no longer declares (`cloister-ca2582`)

- A bundle taken out of `cluster.toml`, or given another name, went on running,
  since compose leaves the container of a service its file no longer names. So
  did a relay its bundle no longer needed, and the bundle's name was then two
  addresses. `cloister cluster up` now stops and removes each before it starts
  compose, and `cloister cluster down` takes it down with the rest. Both remove
  the networks the cluster no longer has
  ([ADR-0071](docs/adr/0071-who-owns-a-running-workload.md)).
- The state of a bundle that has left is kept, and the command says where it is.
  A container you added to the cluster's project yourself is left, and so is the
  network it is on.
- `cluster down` ends with 1 where a container could not be removed, or the
  engine does not say what the cluster has. Compose takes down the rest all the
  same.

**Upgrade.** The first `cluster up`, or `cluster down`, removes what earlier
ones left of the cluster.
