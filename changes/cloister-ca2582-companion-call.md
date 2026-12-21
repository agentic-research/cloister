### 2026-12 — The two companion backends make one call

- `leylineNet` and `udsForward` each wrote out the same call to the companion:
  the arguments as canonical JSON in a capnp `ToolCall`, the companion's
  `ToolResult` read back, and the same refusals. Both now make
  `callThroughCompanion` (`src/manifest/backends/companion.ts`) and hand it
  only what is their own: the `upstreamId` a call is tagged with, and the two
  headers that ask the companion for a socket. The four kinds that read a
  tool's text result read it through one function, `toolTextValue`
  (`src/backends.ts`), and a test runs both companion kinds over each answer
  the companion can give and holds them to the same value or the same refusal.
