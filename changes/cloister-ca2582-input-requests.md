### 2026-12 — a tool behind the gateway can ask its client for input

- On MCP 2026-07-28 a tool may answer a call with a request for its client's
  input: a question for the user, a prompt for the model, or the client's roots.
  The gateway passes the request on to the client that called, and the client's
  answers back to the tool. It does so for an `mcpProxy` backend whose
  `protocolMode` is `next` or `auto`; it had refused such an answer.
- Each call tells the upstream which of the three the client declares that it
  takes, and nothing else of the client. When a tool needs one the client did not
  declare, the client is told which, by MCP's
  `MissingRequiredClientCapabilityError`.
- The state a tool gives a client to bring back is sealed for that client and
  that tool, under a key the gateway's trust store makes and keeps. There is
  nothing to set.
- `protocolMode = "auto"` stays on 2026-07-28 at a refusal that only a server of
  that revision gives.
- ADR-0015 is amended.
