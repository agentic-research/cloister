### 2026-12 — The harness shim relays each message as it is

- The shim between a harness and the gateway asked the gateway with `fetch`,
  which has rules of its own for a connection's fields and an answer's content.
  It asks with Node's own HTTP client now, and relays each message as it came,
  less what belongs to one connection (RFC 9110 §7.6.1). What a harness, or the
  operator of a run, sees of it:
  - A request sent in chunks, or with `Expect`, `Keep-Alive` or `Upgrade`, goes
    on. It was answered 502.
  - An answer arrives with every one of its `Set-Cookie` lines, with its
    `Content-Length`, a `HEAD`'s included, and with its content in the coding
    its `Content-Encoding` names.
  - A harness that leaves ends the vault's request to the provider. An exchange
    on `/mcp` is carried to its end, since its receipt is the operator's record.
  - An answer the gateway breaks off breaks off for the harness, and the shim
    goes on serving. It had ended the shim, and the run's later requests with
    it.
  - When the shim cannot reach the gateway it says why, by the error's code
    where Node gives it no message.
- The vault leaves out of a request to an upstream the fields the shim does, by
  the same function: `Trailer`, `Expect` and `Proxy-Authenticate` join the ones
  it left out before.

  ([ADR-0040](docs/adr/0040-harness-in-cloister.md), amended 2026-12-26.)
