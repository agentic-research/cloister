### 2026-12 — A tool an upstream lists keeps its title and output schema

- The `mcpProxy` backend kept a listed tool's name, description and input
  schema alone. It now reads each entry by MCP's Tool definition and lists it
  with its title and output schema too, as the upstream lists them. An entry
  the definition refuses, or whose name is empty or listed twice, is left out
  and recorded with why, and an entry with no input schema is no longer listed
  with one the gateway made up. The upstream's annotations, icons and `_meta`
  are withheld, each for a stated reason
  ([ADR-0006](docs/adr/0006-derived-tool-schemas.md), amended 2026-12-23).
- On the 2025-11-25 revision, `tools/list` writes a tool's name, description
  and input schema, as it did.
