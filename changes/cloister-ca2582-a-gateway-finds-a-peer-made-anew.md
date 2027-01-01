### 2027-01 — the gateway finds a peer that came later, or moved (`cloister-ca2582`)

The gateway's workerd looked up the name of each peer once, as it started, and
dialled the address it found from then on. On podman a container that is made
anew has another address. So after a `cloister cluster up` that made a peer of
the gateway's anew, since its image or a variable of it had changed or it had
ended, every call to that peer failed until the gateway was started again. On
docker too, a peer that was not there yet when the gateway started was never
found.

The workerd that its image pins now looks a name up when it dials it. So the
gateway is started in no order, goes on running while a peer is made anew, and
finds the peer where it is then.

- `task smoke:compose-serves -- podman` runs that check on podman, as CI now
  does, and `task image:load ENGINE=podman` loads the gateway's image there.

**Upgrade.** Run `cloister cluster generate` in each cluster directory. An
image of your own that runs a Worker (a bundle with a `workerdServiceName`)
needs workerd 1.20261014.1 or later. With an older one it loses a peer that
moves until it is started again itself.

A program other than workerd that looks a name up once and keeps the address
loses its peer in the same way. It is to look the name up each time it
connects.

The decision is [ADR-0075](docs/adr/0075-one-graph.md) §24.
