### 2026-12 — One rule for which calls a backend with declared tools answers

- The `durableObject`, `serviceBinding`, `leylineNet` and `udsForward`
  backends each copied the tools they declare and the rule for which calls
  are theirs: with no prefix, a call of a tool they declare; with one, a call
  of any name that starts with it. They now hold both in `DeclaredTools`
  (`src/manifest/spec.ts`), and a test holds each kind to it. `mcpProxy` also
  reads its upstream's tools and its claims, and decides for itself.
