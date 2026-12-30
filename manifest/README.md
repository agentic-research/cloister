# `manifest/` — cloister's Cap'n Proto schemas

What an operator declares, what the gateway reads, and what the command
prints. `cluster.capnp` is the schema of `cluster.toml`. `cloister cluster
generate` writes what a cluster.toml says of its gateway to
`gateway/gateway.json`: the gateway's declaration, a value of
`Cloister.Gateway` (`cloister.capnp`) in capnp's JSON form
([ADR-0090](../docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)).
The gateway reads it when it starts, by the zod schema generated from that
file.

A gateway serves what its cluster declares, so each route, backend, vault
service, actor and policy is defined once, in `cluster.capnp`, and
`cloister.capnp` imports them
([ADR-0031](../docs/adr/0031-cloister-capnp-as-build-artifact.md), amended
2026-12-30).

## Files

| File | Holds |
|---|---|
| `cluster.capnp` | The cluster's declaration, which `cluster.toml` writes: `Cluster`, its bundles, connections and inputs, its `Route`s and each kind of them, an MCP route's `Backend`s and each kind of those, and `[gateway]`; and `ClusterLock`, the rows of `cluster.lock.toml`. |
| `cloister.capnp` | The gateway's declaration: `Gateway`, made of `cluster.capnp`'s types. |
| `cli.capnp` | The JSON outputs of the `cloister` command ([ADR-0077](../docs/adr/0077-cli-is-declared-in-capnp.md)). |
| `_traits.capnp` | The annotations a schema here is marked with, `$Traits.doc` for one, vendored from ley-line-open. |
| [`CLAUDE.md`](CLAUDE.md) | What a schema change needs to know, the types written by hand from them first: Claude Code loads it once a session works here. |

## How it gets used

```mermaid
flowchart LR
    CLUSTER["manifest/cluster.capnp<br/>(routes, backends, [gateway])"]
    SRC["manifest/cloister.capnp<br/>(Gateway)"]
    ZOD["src/generated/cloister.zod.ts<br/>(task schemas)"]
    TOML["cluster.toml<br/>[[routes]] + [gateway]"]
    JSON["gateway/gateway.json<br/>(cloister cluster generate)"]
    READ["src/manifest/declaration.ts<br/>readGatewayDeclaration()"]
    TS["src/manifest/types.ts<br/>(hand-mirror TS types)"]
    RT["src/manifest/runtime.ts<br/>(instantiate(): EdgeRoute[])"]
    IDX["src/index.ts"]

    CLUSTER -->|imported by| SRC
    CLUSTER -.->|the schema of| TOML
    SRC -->|schema-bridge| ZOD
    TOML --> JSON
    ZOD -->|"parses"| READ
    JSON --> READ
    SRC -.->|hand-maintained mirror| TS
    READ -->|"typed as Gateway"| RT
    TS -->|"types for"| RT
    RT --> IDX
```

`cloister cluster generate` runs `readGatewayDeclaration` on what it
renders before it writes the file, so a declaration the gateway would
refuse is refused where it is made.

The `Cap'n Proto schema language` is shared with `config.capnp` (the
workerd runtime config in the repo root) — same toolchain, same
schema-evolution rules, no second parser to maintain.

## When to edit

Add a new manifest field, route kind, or backend kind here. Three
linked files must travel together:

1. **`manifest/cluster.capnp`** — the schema (this dir). Add the
   field with the next free ordinal. One that says something of the
   gateway as a whole goes in `Gateway` twice: there, where an operator
   writes it, and in `cloister.capnp`, where the gateway reads it.
2. **`src/manifest/types.ts`** — the hand-mirrored TS types. Add the
   matching interface field.
3. **`src/manifest/runtime.ts`** — the runtime branch handling the new
   variant (if you added a new kind to a union).

After editing: run `task schemas`, which writes every file generated from
the schemas, then `task lint` to confirm everything type-checks. The
schema-evolution rules are quoted from
[capnproto.org/language.html § Evolving Your Protocol](https://capnproto.org/language.html)
in `cluster.capnp`'s header comment — read them before reordering or
reassigning ordinals.

## Decisions

- **Why capnp at all** — [ADR-0004](../docs/adr/0004-capnp-manifest.md)
- **Where the gateway's declaration comes from** —
  [ADR-0090](../docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)
- **Why a hand-mirrored `types.ts`** — covered in ADR-0004's "negative"
  section; capnp → TS codegen tooling in the JS ecosystem isn't strong
  enough to be the source of truth, and the mirror is small.
- **Each schema keeps its file ID** (the `@0x…` line) — never regenerate
  one; capnp uses it to identify the file across imports.
