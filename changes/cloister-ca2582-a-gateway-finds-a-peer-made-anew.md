### 2026-12 — the gateway reaches a peer that was made anew (`cloister-ca2582`)

workerd looks up the name of each peer once, as it starts, and dials the address
it found from then on. On podman a container that is made anew has another
address. So after a `cloister cluster up` that made a peer of the gateway's
anew, since its image or a variable of it had changed or it had ended, every
call to that peer failed until the gateway was started again. On docker too, a
peer that was not there yet when the gateway started was never found.

- `cluster.compose.yaml` says what the gateway is started after: each peer it
  dials by name (`depends_on`). It says the same of any other Worker's host.
- `cloister cluster up` makes the gateway anew, after its peer, whenever it
  makes one of those anew, and says so. An `up` that changes nothing leaves it
  running.
- Two hosts whose Workers dial one another by name are refused when the compose
  file is written, since neither can be started first. A port of one served on a
  unix socket, which is dialled by its path, ends that.
- `task smoke:compose-serves -- podman` runs that check on podman, as CI now
  does, and `task image:load ENGINE=podman` loads the gateway's image there.

**Upgrade.** Run `cloister cluster generate` in each cluster directory. The next
`cluster up` may start the gateway once more. While a peer is replaced the
gateway is down too.

A program other than the gateway that looks a name up once and keeps the address
loses its peer in the same way. It is to look the name up each time it connects.

The decision is [ADR-0075](docs/adr/0075-one-graph.md) §23.
