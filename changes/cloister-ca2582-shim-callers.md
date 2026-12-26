### 2026-12 — The harness shim takes what a program on its machine sends it

- The shim signs what it forwards. It takes a request that a program on its
  machine sends it by a loopback name (`127.0.0.1`, `localhost` or `[::1]`, at
  any port), and answers two others itself, 403, before it reads what is
  asked: one that names it otherwise (`shim_not_a_loopback_name`), and one a
  browser says a web page asked for, by `Origin` or by a `Sec-Fetch-Site`
  other than `none` (`shim_sent_by_a_page`).
- So a client that runs in a web page cannot use the shim, nor one that names
  it by a container's name for its host: run a shim beside such a client
  ([`src/harness-shim/README.md`](src/harness-shim/README.md#what-it-forwards)).

  ([ADR-0040](docs/adr/0040-harness-in-cloister.md), amended twice 2026-12-26.)
