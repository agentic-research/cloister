---
title: "ADR-0078: A bundle's needs are declared once, and every placement provides each one or refuses"
status: Accepted (2026-11-21)
date: 2026-11-21
tags: [placement, microvm, compose, workspace, state, isolation, no-exemptions, fail-closed]
tracking-bead: cloister-ca2582
relates_to:
  - 0050-fs-mediation-approach.md
  - 0062-process-mode-is-an-exemption-not-a-posture.md
  - 0063-execution-v1-is-llo-owned-and-three-structs.md
  - 0069-declared-connections.md
  - 0070-placements-and-channel-strength.md
  - 0074-the-graph-is-derived-cluster-toml-holds-intent.md
---

# ADR-0078: A bundle's needs are declared once, and every placement provides each one or refuses

## Status

Accepted (2026-11-21), on the owner's direction: no exemptions, and nothing is
lost when a bundle moves placement. The workspace (§3) is the first need this
covers. The rule (§2) applies to every need already declared.

Amended 2026-12-08 (§4): state a bundle keeps across runs is the second.

## Context

Cloister is a hypervisor, and a hypervisor of hypervisors. The gateway runs
Workers in V8 isolates inside workerd. Cloister also places bundles, workerd
ones included, in microVMs through ley-line-open's execution API and libkrun.
The two layers stack: workerd in a microVM keeps its isolates and gains a
kernel boundary. So moving a bundle into a microVM should add a boundary and
take nothing away.

mache showed what happens instead when a bundle's needs are written in one
tier's mechanism:

- Its `cluster.toml` entry said `microvm`, with its listener and its
  `/workspace` path declared as `confinement` grants (`port`, `fs.allow`).
- No placement honoured either one. The compose emitter does not read
  `confinement`, so mache's container was given no workspace. The microVM
  tier cannot apply a host path or a raw listener, so the host runtime refused
  the plan at launch.
- The check that now refuses such grants on a microVM bundle (cloister-ca2582)
  could have been satisfied by deleting them. That would have removed the only
  statement that mache needs a workspace at all.

ADR-0062 made `process` an exemption from the microVM posture rather than a
peer of it. The owner's direction goes one step further: a capability the
microVM tier lacks is engineering to do, not a reason to exempt the bundle.

## Decision

### 1. A need is declared once, on the bundle, in no tier's vocabulary

A bundle states what it needs, whatever runs it:

| Need | Declared as |
|---|---|
| a listener | `[[bundles.ports]]` (ADR-0069) |
| an outbound channel | `[[connections]]` (ADR-0069) |
| the operator's workspace | `[bundles.external] workspace` (§3, new) |
| state kept across runs | `[bundles.external] state` (§4, 2026-12-08) |
| configuration | `[[bundles.external.env]]` |

`confinement` grants are not needs. They are one tier's enforcement
vocabulary (confinement/v1 §2–§5), and a microVM bundle may not declare them
(`cli/lib/cluster/confinement.mjs`).

### 2. Every placement provides each declared need, or refuses by name

When a bundle is placed somewhere, that placement either provides every need
the bundle declares, or refuses the placement and names the need it cannot
provide. It never starts the bundle without one, and the operator never
deletes a need to make a placement accept it. A refusal is a work item: the
engineering that lets the placement provide the need.

### 3. The workspace is a declared need, presented at `/work`

`workspace` on the external facet is `"read"`, `"write"`, or empty (none).
The bundle is given the operator's workspace at `/work`, and its own arguments
name that path.

`/work` because that is where ley-line-open serves a workspace to a microVM
guest (execution/v1, "Workspace delivery"). Every placement presents it at
the same path, so a bundle's arguments do not change with its placement.

| Placement | Provides the workspace by |
|---|---|
| compose | a bind mount at `/work`, from `${CLOISTER_WORKSPACE:-.}`, read-only for `"read"`. The default is the directory holding the compose file. |
| microvm | ley-line-open's workspace share, opened only for a run started with a RunSpec and RunGrant naming the tree's store root (ADR-0063). Cloister does not issue those yet (cloister-dc4a53), so the plan carries `workspaceAccess`, and the host runtime's `validate` and `run` refuse it by name until it does. |
| kubernetes, knative, cloudRun | not lowered: a volume is a decision for the operator's manifest. Checked placements are not changed by this. |

A write is a write in compose. In a microVM it is a proposal against the
store, validated on commit (ADR-0050).

### 4. Amendment (2026-12-08): state kept across runs is a need, given at `/data`

Until this amendment, compose gave state by name. It mounted a volume into
the one bundle named `cloister-router`, and one into each tenant's instance
of every `perTenant` bundle whether it kept anything or not, at a path a
cluster-wide `[storage]` table named. No other placement gave state, and
nothing refused for want of it: a microVM placement of the gateway would have
started it on a root discarded when the run ends, which is an empty Durable
Object store and, with it, a master signing key it never had (ADR-0018). A
bundle that keeps state and is not named `cloister-router` was given none
under compose either.

`state` on the external facet names the state the bundle keeps across runs.
Empty means none, and a bundle that declares none is given none. Every
placement gives it at `/data`, or refuses by name (§2):

| Placement | Gives the state by |
|---|---|
| compose | a named volume of the state's name, mounted at `/data`. Under `CLOISTER_DO_BIND`, the directory of that name under the directory it names. |
| microvm | ley-line-open's `guestState` (confinement/v1, ley-line-open#600): a namespace mounted read-write at `/data`. The ley-line-open this cloister pins has none, so the launch plan refuses the bundle by name until a pin does. |
| process | nothing: a process the host runtime starts runs on the host's filesystem, so the launch plan refuses it by name. |
| kubernetes, knative, cloudRun | not lowered: refused when cluster.toml is parsed. A claim mounted at `/data` is the engineering for kubernetes. |

`/data` because that is where ley-line-open mounts a guest's state, so a
bundle's image reads its state at one path whatever places it.

The name is the state's, not the bundle's: renaming a bundle keeps its state.
It is a DNS-1123 label, which a compose volume, a ley-line-open namespace and
a Kubernetes claim all admit. One state is kept by one bundle: two processes
writing one SQLite store corrupt it, and ley-line-open admits one guest per
namespace. A `perTenant` bundle keeps one per tenant, `<state>-<tenant>`.

`[storage]` is retired. The parser refuses it, and names, for each store the
retired rule gave, the line that keeps it: `state = "cloister-do"` for the
gateway, `state = "cloister-do-<bundle>"` for a `perTenant` bundle. Those
keep the volumes it gave, under the names they have. Nothing is lost moving:

- The gateway declares `state = "cloister-do"`. Compose mounts the same volume
  at `/data`, and `config.capnp` keeps the store at `/data`, where it kept
  `/data/do`. The volume's root holds the store either way.
- A compose file written before this, run with the new image, would mount the
  volume at `/data/do` and leave `/data` to the image. The image makes
  `/data/do` an empty file, and a runtime refuses to mount a directory onto a
  file, so that run fails to start instead.
- Under `CLOISTER_DO_BIND` the retired rule kept the gateway's store in
  `<dir>/cloister-router`, and a tenant's in `<dir>/<bundle>-<tenant>`.
  Compose refuses to start an instance whose old directory exists and whose
  state's does not, naming the `mv` that keeps it.
- A host run keeps its store where it did: `/data/do`, or the directory
  `CLOISTER_DO_PATH` names (ADR-0023).

Held by lint Inv 20 (every disk the gateway's workerd writes lies at or beneath
`/data`, and the bundle whose workerd it is declares state),
`lint/test/image-state.test.mjs` (the Durable Object store is `/data` itself,
the image's `/data` is its user's directory, and `/data/do` an empty file),
and `cli/test/cluster/state.test.mjs`. These replace `lint:paths`, which
matched the text of three files for one path.

## Consequences

- mache declares `workspace = "write"` and `--path /work`, and its listener
  is a `[[bundles.ports]]` entry. Its compose service mounts the workspace,
  which it never had. Its microVM plan is refused by name, naming the
  workspace, instead of launching without one.
- What a microVM placement must still be built to provide, for nothing to be
  lost:
  1. the workspace (cloister-dc4a53, by cloister issuing RunSpec and RunGrant);
  2. a service with no wall-clock ceiling (ley-line-open-e6b1bb);
  3. state that survives a run (ley-line-open#600), declared as `state` (§4);
     a launch plan refuses a bundle that declares it until the pin has
     `guestState`;
  4. outbound access, through the broker (ley-line-open-e2c5ce);
  5. the gateway reaching a microVM bundle, by a host-side join or with the
     gateway itself in a microVM.
- The remaining `process` exemptions are read against this list, not
  re-justified.

## Alternatives considered

- **Exempt the bundle.** Rejected on the owner's direction. An exemption
  records the gap and closes nothing.
- **Keep `fs.allow`, and teach the microVM tier to carry it.** ley-line-open
  never folds a host path into a guest: that would widen what LLO grants
  itself. The guest's files come from its rootfs or from a workspace share.
- **Declare the need per placement.** The need is the bundle's; the mechanism
  is the placement's. Per-placement declarations are how a need gets written
  for one tier and lost in the next.
