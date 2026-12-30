# Capability lattice — declaring `provides` / `requires`

How to wire cluster inputs by **capability** instead of by hand. Per
[ADR-0027](../adr/0027-substrate-as-kernel-capability-matchmaker.md); the
resolver lives at `cli/lib/cluster/capability-matchmaker.mjs` and runs as part of
`task cluster:toml`.

> **Status:** the resolution core (steps 1, 2, 4 of ADR-0027) ships and is
> enforced at build time. **No input declares a lattice yet**, so today the check
> is a no-op — it is wired now so the *first* declaration is validated rather
> than the check arriving after a broken graph has already shipped. Steps 3
> (capability-typed route binding) and 5 (emit the wired manifest) are not built.

## The model

Each input is a node with **studs out** (`provides`) and **anti-studs in**
(`requires`). The matchmaker connects them:

```toml
[inputs.mache]
ref      = "github://agentic-research/mache/server.json@<sha>"
provides = ["cloister/code-intelligence/v1"]

[inputs.openclaw]
ref      = "github://…/server.json@<sha>"
requires = ["cloister/code-intelligence/v1"]
```

Resolve the inputs (`task cluster:resolve`), then run `task cluster:toml`. If
the lattice resolves, the build proceeds. If it doesn't, **the build fails** —
the point is that an unsatisfiable declaration is rejected, never silently
approximated. What `openclaw` reaches is still what you declare for it: the
match is checked, and nothing is wired from it yet.

A capability is named `cloister/<name>/v<n>`: a name in lower-case letters,
digits and hyphens, and a major version alone. `v1` stays indefinitely for
back-compat. A `cluster.toml` in which an input provides or requires anything
else is refused, with the input, the value and what is wrong with it
([ADR-0028](../adr/0028-capability-scheme.md)). So a grant that a certificate
carries (`urn:signet:cap:…`) and a workload's identity (`wimse://…`) are told
apart from a capability, and the third-party names under a DNS root of their own
that ADR-0027 describes are not taken yet.

## What gets rejected, and why

All four are build failures, with the consumer and capability named:

| code | when | example message |
|---|---|---|
| `unsatisfied` | nothing provides a required capability | `input "openclaw" requires "cloister/code-intelligence/v1" but no input provides it` |
| `ambiguous` | two or more inputs provide it | ``input "openclaw" requires "cloister/skill/v1"; ambiguous between mache, llo — keep one, and leave "cloister/skill/v1" out of every other input's `provides` `` |
| `self-provided` | an input requires what only it provides | `input "solo" requires "cloister/skill/v1" but only provides it to itself` |
| `cycle` | the require-graph loops | `cycle in capability graph: a → b → a` |

`self-provided` is rejected because self-satisfaction isn't wiring — it
degenerates the lattice into a node with no real edge. `cycle` renders the
offending path rather than just asserting one exists, so you can see what to cut.

## The substrate is a provider too

Not every capability comes from an input. cloister implements some **itself**:
[ADR-0024](../adr/0024-credential-isolation-capability.md)'s
`cloister/credential-isolation/v1`, the vault proxy, is the one today. An input
may `require` it without any input providing it:

```toml
[inputs.rosary]
requires = ["cloister/credential-isolation/v1"]   # satisfied by the substrate
```

Such a binding resolves with the provider `<substrate>`. Two consequences worth
knowing:

- A substrate capability never trips the `self-provided` check — the substrate
  is always external to an input.
- If an **input also declares** a substrate capability, that is `ambiguous`, not
  silently shadowed. Two implementations of one capability is a decision an
  operator must make explicitly.

The list lives in `cli/lib/cluster/toml-to-cluster.mjs` (`SUBSTRATE_CAPABILITIES`).
It names a capability cloister gives an input wherever the input's bundle runs.
`cloister/confinement/v1` is not one: only a microVM confines a bundle to such a
document, so an input that requires it is refused as `unsatisfied`
([ADR-0078](../adr/0078-needs-are-declared-once-every-placement-provides-them.md)
§9). When ADR-0027's `cloister-spec/cloister/<name>/v<n>/` directory convention
lands, the list should be derived from the filesystem instead of maintained by
hand.

> This gap was found by *wiring* the matchmaker rather than reasoning about it:
> the build gate immediately rejected a real fixture declaring
> `requires = ["cloister/credential-isolation/v1"]`, because the original model
> only treated inputs as providers. The declaration was correct; the model was
> wrong.

## Breaking ambiguity

When more than one input provides a capability that another requires, the
matchmaker will not guess. Keep one provider: leave the capability out of the
others' `provides`. `cluster.toml` has no field that names a winner among
providers that all keep it, which ADR-0027 leaves to the first cluster that
needs one.

## Why the build fails instead of picking one

This is the symbolic half of [ADR-0054](../adr/0054-neuro-symbolic-dispatch.md).
The whole argument there is that dispatch decisions must be **adjudicated
against a committed manifest**, not guessed — and that an unsatisfiable request
must produce a *precise error naming what is missing* rather than a
plausible-looking wrong answer. A matchmaker that picked arbitrarily when two
inputs collide would reintroduce exactly the failure mode ADR-0054 exists to
prevent, just moved from the model into the resolver.

## Adding a new capability

1. The input that implements it declares `provides`.
2. Each input that consumes it declares `requires`.
3. `task cluster:toml` matches them.

One that cloister implements itself goes in `SUBSTRATE_CAPABILITIES` (above).
ADR-0027 would have a capability register itself by a directory of its own, its
spec (`cloister-spec/cloister/<name>/v1/`) and its handler
(`src/capabilities/<name>/v1/`). Neither exists yet.

## Known limitation

The lattice is **coarse**: a capability grants a provider's whole tool surface.
An input providing 12 tools (10 read, 2 write) grants all 12 — the per-tool
`readOnly` annotation MCP servers publish is dropped at ingest, because the
governing spec (`leyline-schema-spec/mcp-tool/v1`, LLO-owned) defines a group's
tools as a flat `upstreamNames` string list with nowhere to hang it. Tracked in
`cloister-5a4eb3`; fixing it starts with an LLO spec change, not a cloister one.
