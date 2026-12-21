### 2026-12 — The gateway reads and writes base64 in one module

- Eleven files of the gateway's code each wrote their own base64 helpers over
  `atob` and `btoa`. They now use one module, `src/wire/base64.ts`: a writer
  for each alphabet RFC 4648 gives (§4 padded, §5 without padding), and two
  readers, each reading what the helpers it replaced read. The vault library
  (`vault/src/`) keeps its own, since it imports nothing of `src/`. The
  module names its exit, the language's own `Uint8Array.fromBase64` and
  `toBase64`, which Node 22 does not have, and its test holds the module to
  them as far as they go.
