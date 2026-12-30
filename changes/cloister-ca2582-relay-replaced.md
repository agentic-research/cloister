### 2026-12 — `cluster up` replaces a relay and the bundle in its network namespace together (`cloister-ca2582`)

- On podman, `cloister cluster up` over a running cluster failed once the
  gateway's image had been built again. A bundle with a `loopbackOnly` port is in
  the network namespace of a relay, which runs that image, and podman removes no
  container whose network namespace another has joined. `up` now asks compose
  which relays it is about to replace, and stops the bundle of each first, on
  every engine
  ([ADR-0091](docs/adr/0091-a-port-served-on-loopback-alone-is-presented-by-its-placement.md)
  §3).
- CI runs `task smoke:compose-up-images` through podman as well as Docker.
