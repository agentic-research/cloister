### 2026-12 — An `httpProxy`'s request goes to its upstream alone

- The URL an `httpProxy` route asks is its upstream's with the client's path
  and query beneath it, so the path of the upstream's own URL is kept
  ([ADR-0002](docs/adr/0002-edge-router-protocol-agnostic-backends.md),
  amended 2026-12-25). It had been dropped: where the variable `urlBinding`
  names holds a URL with a path, a request now goes beneath that path.
- That variable holds an `http` or `https` URL with no username, password,
  query or fragment. Where it holds anything else, the gateway answers 503, as
  it does where the variable is unset, and logs why with
  `"target":"http_proxy"`.
- The `stripPrefix` of an `httpProxy` or a `serviceBindingProxy` is its route's
  path, a path above it, or empty, and any other is refused when the
  declaration is read. The proxy at `/identity` takes off the prefix its route
  declares; it had taken off `/identity` whatever that was.
