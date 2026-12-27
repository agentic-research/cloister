### 2026-12 — `cluster generate` refuses a peer its config cannot reach (`cloister-ca2582`)

- A route, a tenant row or a backend names the service binding its peer is
  reached by. When the cluster gave the gateway none of that name,
  `cloister cluster generate` wrote the files and ended with 0, and the gateway
  reached no peer. It refuses now, and names what gives the name, the input that
  brings it, and the names the cluster does give
  ([ADR-0090](docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md) §8).
- A backend that names only a URL's variable is refused where the gateway runs
  in a bundle, as an `httpProxy` route is: a workerd config holds no URL.
