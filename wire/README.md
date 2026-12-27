# `wire/` — Cap'n Proto schemas for the cloister↔companion wire

This directory holds the **wire-format schemas** for cloister's
internal communication seam (cloister↔companion) and for substrate-
equivalence test fixtures.

## Files

| File | Holds |
|---|---|
| `cloister.capnp` | The messages: `ToolCall`, `ToolResult`, `Content` and `BinaryContent`, and `Manifest`, leyline-net's header, which a companion writes on its backend side. |
| `cross-check-fixtures.capnp` | One list of named values, which our codec and capnp each write and the other reads. capnp reads the list to the generator and to the roundtrip test, so a fixture is added there and nowhere else. |
| `go.capnp` | capnp's annotations for Go, vendored, which `cloister.capnp` names its Go package with. |

## What's actually used at runtime

Per [ADR-0005's 2026-04-30 amendment](../docs/adr/0005-internal-wire-leyline-net.md#amendment-2026-04-30--cloistercompanion-is-ipc-not-network-wire):

- **cloister↔companion (IPC, loopback HTTP):** plain `ToolCall` +
  `ToolResult` only. No `Manifest` envelope, no AEAD.
  `src/manifest/backends/companion.ts` POSTs `encodeToolCall(...)`
  with `Content-Type: application/x-capnp; type=ToolCall`.
- **companion↔backend (real network wire):** the full leyline-net
  framing — signed `Manifest` + AEAD-wrapped capnp payload.
  Companion-side; not implemented in this repo.

The `Manifest` codec at `src/wire/manifest.ts` exists, is fully
tested, and is **dead code in cloister production** — kept as the
publicly-shared schema definition so cloister-companion (Rust) can
emit the same struct on its backend face.

## Relationship to `src/wire/`

```mermaid
flowchart LR
    SCHEMA["wire/cloister.capnp<br/>(schema — this dir)"]
    FIXTURES["wire/cross-check-fixtures.capnp<br/>(one list of named fixtures — this dir)"]
    CODEC["src/wire/codec.ts<br/>(hand-rolled WireBuilder/<br/>WireReader)"]
    M["src/wire/manifest.ts"]
    TC["src/wire/tool-call.ts"]
    TR["src/wire/tool-result.ts"]
    GEN["gen/wire-fixtures.mjs<br/>capnp eval: the list, then each one's bytes"]
    VERIFY["dev/test/wire-roundtrip.test.mjs<br/>our → capnp → our"]
    CANON["test/wire/fixtures/canonical.ts<br/>(byte fixtures, generated and committed)"]

    SCHEMA -.->|"implemented by"| CODEC
    CODEC --> M
    CODEC --> TC
    CODEC --> TR
    FIXTURES --> GEN
    GEN --> CANON
    GEN -->|"the list"| VERIFY
    SCHEMA --> VERIFY
    M --> VERIFY
    TC --> VERIFY
    TR --> VERIFY
```

## Encoding profile

A message is one segment, unpacked, and a list of structs is a composite
list. The decoder refuses a message of several segments by name. The
encoder writes every word a struct declares, where Cap'n Proto's canonical
form drops the ones at its end that hold nothing, and the decoder takes
both. So one value has more than one encoding, and the checks compare
values, not bytes. The schema file's header comment says why.

## Why a hand-rolled codec

Documented in `cloister.capnp:34-46` and ADR-0005:

- `capnp-ts` (npm) is dormant since 2021.
- `capnp-es` (the maintained alternative) is a single-maintainer fork.
- The schema is bounded (5 structs, no parameterized generics, no
  unbounded lists) — ~600 LOC of careful TS gives us encode + decode
  with zero npm deps and exact byte control.
- Substrate equivalence is proven both directions:
  - **Direction 1** (capnp emits, we decode): `test/wire/cross-check.test.ts`
  - **Direction 2** (we emit, capnp decodes): `dev/test/wire-roundtrip.test.mjs`

## When to edit

Add a new wire struct/field here, then update the matching `src/wire/`
codec module. Schema-evolution rules in the file header are quoted
from capnproto.org's "Evolving Your Protocol" guide — read them
before reordering ordinals.

## Decisions

- **Why this seam exists** — [ADR-0005](../docs/adr/0005-internal-wire-leyline-net.md)
  + the 2026-04-30 amendment that downgraded cloister↔companion to IPC
- **The hand-rolled codec choice** — `wire/cloister.capnp:34-46`,
  cross-checked 2026-05-09 (the npm registry survey there is dated)
- **The fixtures and what each represents** — `cross-check-fixtures.capnp`,
  where each is written
