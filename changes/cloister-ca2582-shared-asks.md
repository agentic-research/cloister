### 2026-12 — what several clients wait for is seen through (`cloister-ca2582`)

- An `mcpProxy` backend asks its upstream for its tools, and opens a session with it,
  once for the requests that need them at the time
  ([ADR-0006](docs/adr/0006-derived-tool-schemas.md), amended 2026-12-31). The ask
  now goes on though the client whose request began it leaves, so the others are given
  what it comes to.
- No request waits for one longer than 30 seconds after it began. An upstream that
  does not answer is left out of `tools/list` then, with a `list_tools` line in the
  log that says why, and a call that needs a session with it is told so.
- Other requests are sent in a session once the upstream has taken its whole
  handshake.
